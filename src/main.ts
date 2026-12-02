import {
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TextFileView,
  TFile,
  WorkspaceLeaf,
  getLanguage,
  type SettingDefinitionItem,
} from "obsidian";
import { normalizePath, pathKey } from "./engine/paths";
import { obsidianHttp } from "./app/http-adapter";
import { IndexedDbBaseStore } from "./app/indexeddb-store";
import { ObsidianLocalAdapter } from "./app/obsidian-local";
import { OpenFileTracker } from "./app/open-file-tracker";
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

/**
 * View types that only ever display a file and hold no editable
 * state. The allowlist direction matters: an unknown view type is
 * treated as editable-and-unflushable, never as a viewer
 * (discussion round 2).
 */
const READONLY_VIEW_TYPES = new Set([
  "image",
  "pdf",
  "audio",
  "video",
  // Follow-along panels: they display the active file but hold no
  // unflushed edits (property edits commit immediately), so a pull
  // must not wait for them. Without these, a note open with the
  // backlinks or outline panel visible deferred forever on desktop
  // (0.3.1, review SEN-1).
  "backlink",
  "outgoing-link",
  "outline",
  "properties",
]);

/** The plugin's current UI locale, from Obsidian's configured language. */
function appLocale(): Locale {
  return detectLocale(getLanguage());
}

export default class VaultNestPlugin extends Plugin {
  settings: VaultNestSettings = { ...DEFAULT_SETTINGS };
  logger = new Logger(() => this.settings.debugLog);
  private instanceId = "";
  private locale: Locale = appLocale();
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
  /** Event-based "open file has unflushed edits" tracker (F-3). */
  private openTracker = new OpenFileTracker();
  /** Why the last flush of a path was refused, keyed by pathKey (0.3.1). */
  private flushBlockReasons = new Map<string, string>();
  /** Deferral notices already shown this session, "pathKey|reason". */
  private deferralNoticeKeys = new Set<string>();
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
      // Files already open at load need no tracker seeding: a
      // restored view's content comes from the disk, and keystrokes
      // not yet flushed do not survive the restart that loaded the
      // plugin. Seeding by comparing buffer and disk text was tried
      // and dropped — that comparison is what misfired on mobile in
      // the first place (field fix F-3, review SEN-1).
      if (this.settings.autoSync) this.service?.requestSync("startup");
    });

    // Open-file dirty tracking (field fix F-3): an editor-change with
    // no flush since means unsaved edits. A vault modify is a flush —
    // autosave, or a write that went through the vault (including
    // sync's own writes, whose view reload echoes as editor-change
    // before the modify event lands).
    this.registerEvent(
      this.app.workspace.on("editor-change", (_editor, info) => {
        const file = (info as { file?: TFile }).file;
        if (file) this.openTracker.noteEditorChange(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.openTracker.forget(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        // The state belongs to the file, not its name: an editor
        // with unflushed edits stays dirty under the new path
        // (discussion round 1).
        this.openTracker.rename(oldPath, file.path);
      }),
    );

    // Edit感知: vault modify events are already debounced once by Obsidian
    // itself (it saves ~2s after typing stops). We add the plan's window:
    // sync 5s after the last modify, at least once every 60s while typing.
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) this.openTracker.noteFlushed(file.path);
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
      this.settingTab?.update();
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
    const local = new ObsidianLocalAdapter(this.app, this.logger);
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
        const open: {
          path: string;
          dirty: boolean;
          flushable: boolean;
          viewType: string;
        }[] = [];
        for (const leaf of this.collectLeaves()) {
          // Any view that holds a file (markdown, canvas, ...), not just
          // the focused pane (review NL4). Text views can be flushed
          // on demand (their dirty flag is the tracker's, for the
          // record). Known read-only viewers (image, PDF, audio,
          // video) hold no unsaved state. Anything else — a view
          // type sync does not know — is treated as dirty and
          // unflushable: the allowlist direction, so an editable
          // third-party view is never mistaken for a viewer
          // (field fix F-3, review SEN-10, discussion round 2).
          const file = (leaf.view as { file?: TFile }).file;
          if (!file) continue;
          if (leaf.view instanceof TextFileView) {
            open.push({
              path: file.path,
              dirty: this.openTracker.isDirty(file.path),
              flushable: true,
              viewType: leaf.view.getViewType(),
            });
          } else if (READONLY_VIEW_TYPES.has(leaf.view.getViewType())) {
            open.push({
              path: file.path,
              dirty: false,
              flushable: true,
              viewType: leaf.view.getViewType(),
            });
          } else {
            open.push({
              path: file.path,
              dirty: true,
              flushable: false,
              viewType: leaf.view.getViewType(),
            });
          }
        }
        return open;
      },
      pruneOpenFiles: () => {
        // Drop tracker state for files no view shows anymore, so a
        // state that got stuck cannot outlive its view (review
        // SEN-9). The service calls this once per fresh run, never
        // per snapshot, so the tracker's absence grace is counted
        // in runs (review SEN-28).
        const openPaths = new Set<string>();
        for (const leaf of this.collectLeaves()) {
          const file = (leaf.view as { file?: TFile }).file;
          if (file) openPaths.add(file.path);
        }
        this.openTracker.pruneExcept(openPaths);
      },
      flushOpenFile: async (path) => {
        // Ask every text view showing the file to save, so its edits
        // land on disk and join the merge as local content. The
        // view's own save is ground truth for its state — including
        // text views that never fire editor-change (discussion
        // round 1). A view type sync does not know (and cannot
        // flush) blocks the write, as in the openFiles snapshot.
        // Path keys follow the provider's case sensitivity, the
        // same rule the planner uses (review SEN-15).
        const keyOf = provider.capabilities.caseInsensitivePaths
          ? pathKey
          : normalizePath;
        const target = keyOf(path);
        // Every refusal records its reason, so a deferral can be
        // explained to the user instead of only counted (0.3.1:
        // a desktop-only deferral could not be diagnosed from the
        // count alone).
        const refuse = (reason: string): boolean => {
          this.flushBlockReasons.set(pathKey(path), reason);
          return false;
        };
        let blockedViewType: string | null = null;
        let sawTextView = false;
        const saves: Promise<void>[] = [];
        for (const leaf of this.collectLeaves()) {
          const file = (leaf.view as { file?: TFile }).file;
          if (!file || keyOf(file.path) !== target) continue;
          if (leaf.view instanceof TextFileView) {
            sawTextView = true;
            // A save() that throws synchronously must behave like a
            // rejected one (counted below), not escape and strand
            // the saves already started (review round 4).
            try {
              saves.push(leaf.view.save());
            } catch (err) {
              saves.push(
                Promise.reject(
                  err instanceof Error ? err : new Error(String(err)),
                ),
              );
            }
          } else if (!READONLY_VIEW_TYPES.has(leaf.view.getViewType())) {
            blockedViewType = leaf.view.getViewType();
          }
        }
        if (blockedViewType !== null) {
          // Drain the saves already started before refusing, so a
          // rejected save is observed here instead of surfacing as an
          // unhandled rejection.
          await Promise.allSettled(saves);
          return refuse(`view:${blockedViewType}`);
        }
        // Wait for every save even when one fails, and treat any
        // failure as "not flushed" (review SEN-16).
        const results = await Promise.allSettled(saves);
        if (results.some((r) => r.status === "rejected")) return refuse("save-failed");
        // An editor outside the leaf tree (a hover popover, a
        // canvas-embedded editor) can hold this path dirty with no
        // leaf to flush it through: defer rather than overwrite
        // (discussion round 2). Tracker pruning has a one-snapshot
        // grace, so a state recorded before this run survives long
        // enough for this guard to see it (review SEN-23).
        if (!sawTextView && this.openTracker.isDirty(path)) {
          return refuse("leafless-editor");
        }
        this.flushBlockReasons.delete(pathKey(path));
        // A later recurrence of the same deferral should explain
        // itself again, not stay silent behind this session's
        // dedupe (review SEN-3).
        for (const key of [...this.deferralNoticeKeys]) {
          if (key.startsWith(`${pathKey(path)}|`)) {
            this.deferralNoticeKeys.delete(key);
          }
        }
        return true;
      },
      flushBlockReason: (path) => this.flushBlockReasons.get(pathKey(path)),
      noteDeferral: (path, reason) => {
        // The status bar counts deferrals; this says why, once per
        // file and reason per session, so a stuck file explains
        // itself instead of silently waiting (0.3.1). The log line
        // is inside the same dedupe, or a stuck file would add an
        // entry every 30 seconds (review SEN-2).
        const dedupeKey = `${pathKey(path)}|${reason}`;
        if (this.deferralNoticeKeys.has(dedupeKey)) return;
        this.deferralNoticeKeys.add(dedupeKey);
        this.logger.info(`deferred: ${path} (${reason})`);
        const name = path.split("/").pop() ?? path;
        const key =
          reason === "leafless-editor"
            ? "notice.deferredEditor"
            : reason === "save-failed"
              ? "notice.deferredSaveFailed"
              : "notice.deferredView";
        new Notice(t(this.locale, key).replace("{name}", name), 10_000);
      },
    });
    this.service = svc;
    this.setStatus("idle");
  }

  /**
   * Every leaf that can show a file, including popout windows.
   * iterateAllLeaves does not visit the floating split on every
   * Obsidian version, and a note open in its own window is still an
   * open file sync must flush (0.3.1: a desktop-only deferral
   * pointed here). Duplicates are dropped by identity.
   */
  private collectLeaves(): WorkspaceLeaf[] {
    const seen = new Set<WorkspaceLeaf>();
    const out: WorkspaceLeaf[] = [];
    const add = (leaf: WorkspaceLeaf): void => {
      if (!seen.has(leaf)) {
        seen.add(leaf);
        out.push(leaf);
      }
    };
    this.app.workspace.iterateAllLeaves(add);
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (node instanceof WorkspaceLeaf) {
        add(node);
        return;
      }
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) {
        for (const child of children) walk(child);
      }
    };
    walk((this.app.workspace as { floatingSplit?: unknown }).floatingSplit);
    return out;
  }

  private setStatus(status: SyncStatus, detail?: string): void {
    if (this.statusBarEl) {
      let text = `Vault nest: ${status}${detail ? ` (${detail})` : ""}`;
      // "idle" alone cannot tell "never ran", "ran, nothing to do"
      // and "ran, but deferred" apart (discussion round 1). Show
      // when the last run finished and how much it deferred.
      if (status === "idle") {
        const parts: string[] = [];
        const lastSyncAt = this.service?.lastSyncAt ?? null;
        if (lastSyncAt) {
          const hh = String(lastSyncAt.getHours()).padStart(2, "0");
          const mm = String(lastSyncAt.getMinutes()).padStart(2, "0");
          parts.push(`last ${hh}:${mm}`);
        }
        const deferred = this.service?.lastDeferred.length ?? 0;
        if (deferred > 0) parts.push(`deferred ${deferred}`);
        if (parts.length > 0) text += ` · ${parts.join(" · ")}`;
      }
      this.statusBarEl.setText(text);
    }
    // Flip the settings button only on auth-state transitions, not on
    // every failed attempt, so an open tab is not rebuilt repeatedly.
    if (status === "auth-required" && !this.authBroken) {
      this.authBroken = true;
      this.settingTab?.update();
    } else if (status === "idle" && this.authBroken) {
      this.authBroken = false;
      this.settingTab?.update();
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
        b.setButtonText(t(appLocale(), "modal.cancel")).onClick(() => {
          this.decided = true;
          this.onDecision(false);
          this.close();
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(t(appLocale(), "modal.continue"))
          .setDestructive()
          .setCta()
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

  // The toggle definitions below bind to these keys. Reads and writes
  // go through the plugin's settings object and its save path, exactly
  // as the hand-built toggles did before the declarative API.
  override getControlValue(key: string): unknown {
    const s = this.plugin.settings;
    switch (key) {
      case "autoSync":
        return s.autoSync;
      case "pausedOnThisDevice":
        return s.pausedOnThisDevice;
      case "debugLog":
        return s.debugLog;
      default:
        return undefined;
    }
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    if (typeof value !== "boolean") return;
    const s = this.plugin.settings;
    if (key === "autoSync") s.autoSync = value;
    else if (key === "pausedOnThisDevice") s.pausedOnThisDevice = value;
    else if (key === "debugLog") s.debugLog = value;
    else return;
    await this.plugin.saveSettings();
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const locale = appLocale();
    return [
      {
        name: t(locale, "settings.connection"),
        render: (setting) => {
          // One button for the connection, showing the action for the
          // current state (token stored, and authorization not known
          // to be broken). The state resolves asynchronously, so the
          // button is filled in after.
          const renderConnectionButton = (connected: boolean): void => {
            if (connected) {
              setting.addButton((b) =>
                b
                  .setButtonText(t(locale, "settings.disconnect"))
                  .onClick(async () => {
                    b.setDisabled(true);
                    await this.plugin.disconnect();
                    this.update();
                  }),
              );
            } else {
              setting.addButton((b) =>
                b.setButtonText(t(locale, "settings.connect")).onClick(async () => {
                  await this.plugin.beginConnection();
                }),
              );
            }
          };
          // If the token store cannot be read, fall back to Connect so
          // the row is never left without a button.
          void this.plugin
            .showsDisconnectAction()
            .then(renderConnectionButton)
            .catch(() => renderConnectionButton(false));
        },
      },
      {
        name: t(locale, "settings.autoSync"),
        control: { type: "toggle", key: "autoSync" },
      },
      {
        name: t(locale, "settings.paused"),
        desc: t(locale, "settings.paused.desc"),
        control: { type: "toggle", key: "pausedOnThisDevice" },
      },
      {
        name: t(locale, "settings.debugLog"),
        desc: t(locale, "settings.debugLog.desc"),
        control: { type: "toggle", key: "debugLog" },
      },
      {
        name: t(locale, "settings.resetLink"),
        desc: t(locale, "settings.resetLink.desc"),
        render: (setting) => {
          setting.addButton((b) =>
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
        },
      },
      {
        name: t(locale, "settings.trustLocal"),
        desc: t(locale, "settings.trustLocal.desc"),
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText(t(locale, "settings.trustLocal.button")).onClick(() => {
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
        },
      },
      {
        name: t(locale, "settings.repairMarker"),
        desc: t(locale, "settings.repairMarker.desc"),
        render: (setting) => {
          setting.addButton((b) =>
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
        },
      },
    ];
  }
}
