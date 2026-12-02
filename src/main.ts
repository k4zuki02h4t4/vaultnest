import {
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TextFileView,
  type TFile,
} from "obsidian";
import { obsidianHttp } from "./app/http-adapter";
import { IndexedDbBaseStore } from "./app/indexeddb-store";
import { ObsidianLocalAdapter } from "./app/obsidian-local";
import { SecretStorageTokenStore } from "./app/secret-token-store";
import { DEFAULT_SETTINGS, sanitizeSettings, type VaultNestSettings } from "./app/settings";
import { SyncService, type SyncStatus } from "./app/sync-service";
import { vaultFolderName } from "./app/vault-folder";
import { FileVersionStore } from "./app/version-store";
import { detectLocale, t, type Locale } from "./i18n";
import { Logger } from "./log/log";
import {
  DROPBOX_APP_KEY,
  DropboxAuth,
  buildAuthorizeUrl,
  codeChallengeFor,
  generateCodeVerifier,
} from "./providers/dropbox/auth";
import { DropboxProvider } from "./providers/dropbox/dropbox";
import { baseForAccountSwitch, baseNeedsAccountReset } from "./state/store";

export default class VaultNestPlugin extends Plugin {
  settings: VaultNestSettings = { ...DEFAULT_SETTINGS };
  logger = new Logger(() => this.settings.debugLog);
  private instanceId = "";
  private locale: Locale = detectLocale();
  private service: SyncService | null = null;
  /**
   * Sticky auth state for the settings toggle: set when a sync reports
   * auth-required, cleared when a sync succeeds again, on disconnect,
   * and on a fresh connection. Deliberately separate from the transient
   * sync status, which cycles through syncing/paused/error and would
   * flip the button back and forth.
   */
  private authBroken = false;
  private settingTab: VaultNestSettingTab | null = null;
  private statusBarEl: HTMLElement | null = null;
  private debounceTimer: number | null = null;
  private firstEditAt: number | null = null;
  private pendingAuth: { verifier: string; state: string } | null = null;

  override async onload(): Promise<void> {
    // data.json is vault content and therefore untrusted input: every
    // field is validated, with the shipped defaults as the fallback
    // (audit A-3). Unknown keys never enter the settings object.
    this.settings = sanitizeSettings(await this.loadData());
    this.instanceId = this.resolveInstanceId();

    this.statusBarEl = this.addStatusBarItem();
    this.setStatus("not-connected");

    this.addRibbonIcon("refresh-cw", t(this.locale, "command.syncNow"), () => {
      this.service?.requestSync("manual");
    });

    this.addCommand({
      id: "sync-now",
      name: t(this.locale, "command.syncNow"),
      callback: () => this.service?.requestSync("manual"),
    });

    // The authorize URL sends redirect_uri=obsidian://vaultnest-auth, so
    // after authorizing, the browser returns here with the code.
    this.registerObsidianProtocolHandler("vaultnest-auth", async (params) => {
      const pending = this.pendingAuth;
      // Only responses to a request this window started, proven by the
      // state value. A link arriving with no flow pending (the app was
      // restarted in the browser) gets an explanation; a link that does
      // not match a pending flow is a stray and is ignored silently.
      if (!pending) {
        if (params["code"] || params["error"]) {
          new Notice(t(this.locale, "notice.authLinkStale"));
        }
        return;
      }
      if (params["state"] !== pending.state) return;
      // Single use: claim the pending flow before the async exchange so
      // a second delivery (or a paste racing it) cannot reuse the code.
      this.pendingAuth = null;
      if (params["error"]) {
        new Notice(t(this.locale, "notice.authDenied"));
        return;
      }
      const code = params["code"];
      if (code) {
        await this.completeConnection(code, pending.verifier);
      }
    });

    this.settingTab = new VaultNestSettingTab(this);
    this.addSettingTab(this.settingTab);
    await this.rebuildService();
    void new FileVersionStore(this.app).prune();

    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSync) this.service?.requestSync("startup");
    });

    // Edit感知: vault modify events are already debounced once by Obsidian
    // itself (it saves ~2s after typing stops). We add the plan's window:
    // sync 5s after the last modify, at least once every 60s while typing.
    this.registerEvent(
      this.app.vault.on("modify", () => {
        if (!this.settings.autoSync || !this.service) return;
        const now = Date.now();
        if (this.firstEditAt === null) this.firstEditAt = now;
        if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
        const elapsed = now - this.firstEditAt;
        const wait =
          elapsed >= 60_000 ? 0 : Math.max(0, this.settings.debounceSeconds * 1000);
        this.debounceTimer = window.setTimeout(() => {
          this.debounceTimer = null;
          this.firstEditAt = null;
          this.service?.requestSync("edit");
        }, wait);
      }),
    );

    // While the app sits open, no event fires when the remote side
    // changes: without a periodic trigger a pull would wait for the
    // next edit or app switch (field report, 2026-12-02). Thirty
    // seconds (the owner's call: as close to instant as a polling
    // trigger gets) keeps an idle foreground app current; the
    // hidden trigger already covers the trip to the background.
    this.registerInterval(
      window.setInterval(() => {
        if (!this.settings.autoSync) return;
        if (document.visibilityState !== "visible") return;
        // While a halt is unresolved, an idle tick would only repeat
        // the same halt notice every 30 seconds (field-fix review
        // L-2). Event triggers still re-probe, and resolving the
        // halt clears the flag.
        if (this.service?.lastHaltKind) return;
        this.service?.requestSync("interval");
      }, 30 * 1000),
    );

    this.registerDomEvent(window, "blur", () => {
      if (this.settings.autoSync) this.service?.requestSync("blur");
    });
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!this.settings.autoSync) return;
      if (document.visibilityState === "hidden") this.service?.requestSync("hidden");
      if (document.visibilityState === "visible") this.service?.requestSync("visible");
    });

    this.logger.info("Vault nest loaded");
  }

  override onunload(): void {
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    // The third lifecycle exit must stop the service like disconnect
    // and rebuild do: a disabled plugin must not keep mutating the
    // vault, and a reload must not leave the old service running
    // alongside the new one (audit A-6). onunload is synchronous, so
    // this disposes without draining; dispose() stops new runs and
    // in-flight runs halt at their next disposed checkpoint.
    const old = this.service;
    this.service = null;
    old?.dispose();
    this.pendingAuth = null;
    this.logger.info("Vault nest unloaded");
  }

  /**
   * Per-device, per-vault instance id. Kept in Obsidian's vault-specific
   * local storage, NOT in plugin data: plugin data lives inside the
   * vault, so a copied vault would carry the id with it and two copies
   * on one device would share a base store (review NM3/R4-H2). Keys the
   * IndexedDB base store and makes the device name unique for conflict
   * copies.
   */
  private resolveInstanceId(): string {
    const key = "vaultnest-instance-id";
    try {
      // Obsidian's own vault-specific storage: keyed per vault by
      // Obsidian itself, so even a same-name copy of the vault gets a
      // different id (review R4-H2).
      let id = this.app.loadLocalStorage(key) as string | null;
      if (!id) {
        id = crypto.randomUUID();
        this.app.saveLocalStorage(key, id);
      }
      return id;
    } catch {
      // Storage unavailable: a per-session id. The base then does not
      // survive restarts, which degrades safely to initial integration.
      return crypto.randomUUID();
    }
  }

  // ---- connection ----

  private makeAuth(): DropboxAuth {
    return new DropboxAuth(
      DROPBOX_APP_KEY,
      obsidianHttp,
      new SecretStorageTokenStore(this.app),
    );
  }

  async beginConnection(): Promise<void> {
    const verifier = generateCodeVerifier();
    const state = generateCodeVerifier();
    this.pendingAuth = { verifier, state };
    const url = buildAuthorizeUrl(
      DROPBOX_APP_KEY,
      await codeChallengeFor(verifier),
      state,
    );
    window.open(url, "_blank");
    new Notice(t(this.locale, "notice.authOpened"));
  }

  async completeConnection(code: string, verifier: string): Promise<void> {
    // Stop the current service BEFORE the token is replaced: the old
    // service's provider reads the token store on every call, so a run
    // in flight during the swap would talk to the new account while
    // planning from the old account's base (audit A-4).
    const old = this.service;
    this.service = null;
    if (old) {
      old.dispose();
      await old.whenIdle();
    }
    const store = new SecretStorageTokenStore(this.app);
    const previous = await store.load();
    const auth = this.makeAuth();
    try {
      const tokens = await auth.exchangeCode(code.trim(), verifier);
      if (
        previous?.accountId &&
        tokens.accountId &&
        previous.accountId !== tokens.accountId
      ) {
        // The remote changed identity: the stored base describes
        // another account's folder. Drop its entries so the first
        // sync re-integrates (deletion-suppressed) instead of
        // planning deletions against a foreign snapshot — but keep
        // the vault id, which is the vault-mismatch halt's identity,
        // not snapshot data (audit A-4; review round 2, N2). The
        // rebuild-time check covers the case where no previous token
        // survived to compare.
        const baseStore = new IndexedDbBaseStore(`vaultnest-${this.instanceId}`);
        const storedBase = await baseStore.load();
        if (storedBase) await baseStore.save(baseForAccountSwitch(storedBase));
      }
      if (previous && previous.refreshToken !== tokens.refreshToken) {
        // The replaced token stays valid at Dropbox until revoked;
        // close it now that the new one is stored (audit A-5). The
        // stored access token is usually expired by reconnect time,
        // so this mints a fresh one from the old refresh token first
        // (review round 2, N3).
        void auth.revokeTokenSet(previous).then((ok) => {
          if (!ok) {
            this.logger.warn(
              "could not revoke the replaced Dropbox token; it stays valid until removed in Dropbox settings",
            );
          }
        });
      }
      this.authBroken = false;
      new Notice(t(this.locale, "notice.connected"));
      await this.rebuildService();
      this.kickSync("connected");
      // Flip the settings button from Connect to Disconnect right away.
      this.settingTab?.display();
    } catch {
      new Notice(t(this.locale, "notice.authFailed"));
      this.logger.warn("Dropbox authorization failed");
      // The stored token is unchanged (the exchange failed before
      // saving): restart the previous connection's service.
      await this.rebuildService();
    }
  }

  async disconnect(): Promise<void> {
    // Detach the service before clearing the token, so a sync running
    // right now cannot report an auth failure mid-disconnect.
    const old = this.service;
    this.service = null;
    if (old) {
      old.dispose();
      await old.whenIdle();
    }
    const auth = this.makeAuth();
    const revoked = await auth.disconnect();
    this.authBroken = false;
    this.setStatus("not-connected");
    new Notice(t(this.locale, "notice.disconnected"));
    if (!revoked) {
      // The local copy is gone, but Dropbox may still list the app as
      // linked; tell the user where to close it for good (audit A-5).
      new Notice(t(this.locale, "notice.revokeFailed"), 10_000);
    }
  }

  async isConnected(): Promise<boolean> {
    const store = new SecretStorageTokenStore(this.app);
    return (await store.load()) !== null;
  }

  /** Ask the current service (if any) to sync. A separate method so
   *  callers that just rebuilt the service read the fresh field. */
  private kickSync(reason: string): void {
    this.service?.requestSync(reason);
  }

  // ---- service assembly ----

  private async rebuildService(): Promise<void> {
    // Never run two services against one vault: dispose the old one and
    // wait for its loop to drain before the new one starts (review R6-M1).
    const old = this.service;
    this.service = null;
    if (old) {
      old.dispose();
      await old.whenIdle();
    }
    const auth = this.makeAuth();
    if (!(await this.isConnected())) {
      this.setStatus("not-connected");
      return;
    }
    // Account binding (audit A-4): the persisted base records the
    // account it was built against. If the current token belongs to a
    // different account — e.g. a reconnect after disconnect, where no
    // previous token survived for completeConnection to compare —
    // forget the base so the first sync re-integrates instead of
    // planning from a foreign snapshot.
    const tokenStore = new SecretStorageTokenStore(this.app);
    const accountId = (await tokenStore.load())?.accountId ?? undefined;
    // The remote layout scopes this vault into a Dropbox folder named
    // after it (0.2.0). A name that cannot be a folder name stops the
    // service here rather than syncing into a mangled or shared folder.
    const folderName = vaultFolderName(this.app.vault.getName());
    if (folderName === null) {
      this.setStatus("halted", "invalid-vault-name");
      new Notice(t(this.locale, "notice.invalidVaultName"), 10_000);
      return;
    }
    const baseStore = new IndexedDbBaseStore(`vaultnest-${this.instanceId}`);
    const storedBase = await baseStore.load();
    if (baseNeedsAccountReset(storedBase, accountId)) {
      // Drop the foreign snapshot but keep the vault id, so the
      // vault-mismatch halt still guards the new account's folder
      // (review round 2, N2).
      await baseStore.save(baseForAccountSwitch(storedBase!));
    }
    const provider = new DropboxProvider(auth, obsidianHttp, folderName);
    const local = new ObsidianLocalAdapter(this.app);
    local.caseInsensitiveFolders = provider.capabilities.caseInsensitivePaths;
    let svc: SyncService;
    svc = new SyncService({
      provider,
      local,
      baseStore,
      accountId,
      versions: new FileVersionStore(this.app),
      settings: () => this.settings,
      events: {
        // Only the current service may drive the status bar.
        onStatus: (status, detail) => {
          if (this.service === svc) this.setStatus(status, detail);
        },
        onMassDeletionConfirm: async (report) => {
          return await new Promise<boolean>((resolve) => {
            new ConfirmModal(
              this.app,
              t(this.locale, "modal.massDeletion.title"),
              report.reasons.join("\n"),
              (ok) => resolve(ok),
            ).open();
          });
        },
        onHalt: (situation) => {
          if (this.service !== svc) return;
          if (situation.kind === "halt-marker-unsupported") {
            new Notice(t(this.locale, "notice.markerUnsupported"), 10_000);
            return;
          }
          if (situation.kind === "halt-layout-foreign-root") {
            new Notice(t(this.locale, "notice.layoutForeignRoot"), 10_000);
            return;
          }
          if (situation.kind === "halt-layout-renamed") {
            new Notice(
              `${t(this.locale, "notice.layoutRenamed")}: ${situation.foundFolder}`,
              10_000,
            );
            return;
          }
          if (situation.kind === "halt-layout-blocked") {
            new Notice(t(this.locale, "notice.layoutBlocked"), 10_000);
            return;
          }
          new Notice(
            `${t(this.locale, "notice.halted")}: ${situation.kind}`,
            10_000,
          );
        },
        onLayoutMigrated: () => {
          if (this.service !== svc) return;
          new Notice(t(this.locale, "notice.layoutMigrated"), 8000);
        },
      },
      logger: this.logger,
      deviceName: `${Platform.isMobile ? "mobile" : "desktop"}-${this.instanceId.slice(0, 4)}`,
      openFiles: () => {
        const open: { path: string; editorText?: string }[] = [];
        this.app.workspace.iterateAllLeaves((leaf) => {
          // Any view that holds a file (markdown, canvas, ...), not just
          // the focused pane (review NL4). Text views hand over their
          // live buffer so the service can tell an untouched buffer
          // (safe to pull into) from unsaved edits (deferred).
          const file = (leaf.view as { file?: TFile }).file;
          if (!file) return;
          const editorText =
            leaf.view instanceof TextFileView ? leaf.view.getViewData() : undefined;
          open.push({ path: file.path, editorText });
        });
        return open;
      },
    });
    this.service = svc;
    this.setStatus("idle");
  }

  private setStatus(status: SyncStatus, detail?: string): void {
    if (this.statusBarEl) {
      this.statusBarEl.setText(`Vault nest: ${status}${detail ? ` (${detail})` : ""}`);
    }
    // Flip the settings button only on auth-state transitions, not on
    // every failed attempt, so an open tab is not rebuilt repeatedly.
    if (status === "auth-required" && !this.authBroken) {
      this.authBroken = true;
      this.settingTab?.display();
    } else if (status === "idle" && this.authBroken) {
      this.authBroken = false;
      this.settingTab?.display();
    }
  }

  /**
   * Whether the settings row should offer Disconnect: a token exists and
   * authorization is not known to be broken. With a dead token the row
   * offers Connect instead; completing that flow overwrites the token,
   * so no disconnect step is needed first.
   */
  async showsDisconnectAction(): Promise<boolean> {
    if (this.authBroken) return false;
    return this.isConnected();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  get syncService(): SyncService | null {
    return this.service;
  }
}

class ConfirmModal extends Modal {
  private decided = false;

  constructor(
    app: import("obsidian").App,
    private readonly title: string,
    private readonly body: string,
    private readonly onDecision: (ok: boolean) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("p", { text: this.body });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText(t(detectLocale(), "modal.cancel")).onClick(() => {
          this.decided = true;
          this.onDecision(false);
          this.close();
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(t(detectLocale(), "modal.continue"))
          .setWarning()
          .onClick(() => {
            this.decided = true;
            this.onDecision(true);
            this.close();
          }),
      );
  }

  override onClose(): void {
    if (!this.decided) this.onDecision(false);
  }
}

class VaultNestSettingTab extends PluginSettingTab {
  constructor(private readonly plugin: VaultNestPlugin) {
    super(plugin.app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const locale = detectLocale();
    const s = this.plugin.settings;

    // One button for the connection, showing the action for the current
    // state (token stored, and authorization not known to be broken).
    // The state resolves asynchronously, so the row is filled in after.
    const connectionSetting = new Setting(containerEl).setName(
      t(locale, "settings.connection"),
    );
    const renderConnectionButton = (connected: boolean): void => {
      if (connected) {
        connectionSetting.addButton((b) =>
          b.setButtonText(t(locale, "settings.disconnect")).onClick(async () => {
            b.setDisabled(true);
            await this.plugin.disconnect();
            this.display();
          }),
        );
      } else {
        connectionSetting.addButton((b) =>
          b.setButtonText(t(locale, "settings.connect")).onClick(async () => {
            await this.plugin.beginConnection();
          }),
        );
      }
    };
    // If the token store cannot be read, fall back to Connect so the
    // row is never left without a button.
    void this.plugin
      .showsDisconnectAction()
      .then(renderConnectionButton)
      .catch(() => renderConnectionButton(false));

    new Setting(containerEl)
      .setName(t(locale, "settings.autoSync"))
      .addToggle((toggle) =>
        toggle.setValue(s.autoSync).onChange(async (value) => {
          this.plugin.settings.autoSync = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t(locale, "settings.paused"))
      .setDesc(t(locale, "settings.paused.desc"))
      .addToggle((toggle) =>
        toggle.setValue(s.pausedOnThisDevice).onChange(async (value) => {
          this.plugin.settings.pausedOnThisDevice = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t(locale, "settings.debugLog"))
      .setDesc(t(locale, "settings.debugLog.desc"))
      .addToggle((toggle) =>
        toggle.setValue(s.debugLog).onChange(async (value) => {
          this.plugin.settings.debugLog = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t(locale, "settings.resetLink"))
      .setDesc(t(locale, "settings.resetLink.desc"))
      .addButton((b) =>
        b.setButtonText(t(locale, "settings.resetLink.button")).onClick(async () => {
          if (!this.plugin.syncService) {
            new Notice(t(locale, "notice.notConnected"));
            return;
          }
          if (this.plugin.syncService.isResolving()) {
            new Notice(t(locale, "notice.busy"));
            return;
          }
          try {
            const ok = await this.plugin.syncService.resetLink();
            new Notice(
              t(locale, ok ? "notice.linkReset" : "notice.resolutionRefused"),
              8000,
            );
          } catch {
            new Notice(t(locale, "notice.resolutionFailed"), 8000);
          }
        }),
      );

    new Setting(containerEl)
      .setName(t(locale, "settings.trustLocal"))
      .setDesc(t(locale, "settings.trustLocal.desc"))
      .addButton((b) =>
        b
          .setButtonText(t(locale, "settings.trustLocal.button"))
          .onClick(() => {
            if (!this.plugin.syncService) {
              new Notice(t(locale, "notice.notConnected"));
              return;
            }
            if (this.plugin.syncService.isResolving()) {
              new Notice(t(locale, "notice.busy"));
              return;
            }
            new ConfirmModal(
              this.plugin.app,
              t(locale, "settings.trustLocal"),
              t(locale, "settings.trustLocal.confirm"),
              (ok) => {
                if (!ok) return;
                void (async () => {
                  try {
                    const done = await this.plugin.syncService?.trustLocalState();
                    if (done === false) {
                      new Notice(t(locale, "notice.resolutionRefused"), 8000);
                    }
                  } catch {
                    new Notice(t(locale, "notice.resolutionFailed"), 8000);
                  }
                })();
              },
            ).open();
          }),
      );

    new Setting(containerEl)
      .setName(t(locale, "settings.repairMarker"))
      .setDesc(t(locale, "settings.repairMarker.desc"))
      .addButton((b) =>
        b.setButtonText(t(locale, "settings.repairMarker.button")).onClick(async () => {
          if (!this.plugin.syncService) {
            new Notice(t(locale, "notice.notConnected"));
            return;
          }
          if (this.plugin.syncService.isResolving()) {
            new Notice(t(locale, "notice.busy"));
            return;
          }
          try {
            const ok = await this.plugin.syncService.repairMarker();
            new Notice(
              t(locale, ok ? "notice.markerRepaired" : "notice.resolutionRefused"),
              8000,
            );
          } catch {
            new Notice(t(locale, "notice.resolutionFailed"), 8000);
          }
        }),
      );
  }
}
