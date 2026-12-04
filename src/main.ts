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
  parseYaml,
  type SettingDefinition,
  type SettingDefinitionItem,
} from "obsidian";
import { RenameJournal } from "./engine/move";
import { normalizePath, pathKey } from "./engine/paths";
import type { SharePropsChange, WriteOutcome } from "./share/phase";
import { approvalKey, type ShareAction } from "./share/plan";
import { applySharePropsChange, DEFAULT_TRIGGER_KEY, isValidTriggerKey } from "./share/props";
import { obsidianHttp } from "./app/http-adapter";
import { IndexedDbBaseStore } from "./app/indexeddb-store";
import { ObsidianLocalAdapter } from "./app/obsidian-local";
import { OpenFileTracker } from "./app/open-file-tracker";
import { SecretStorageTokenStore } from "./app/secret-token-store";
import {
  clearSharingDeviceState,
  DEFAULT_SETTINGS,
  sanitizeSettings,
  type VaultNestSettings,
} from "./app/settings";
import { SettingsRefreshGate, computeSettingsSnapshot } from "./app/settings-refresh";
import { makeGuardedAction } from "./app/guarded-action";
import {
  isBoolControlKey,
  readBoolControl,
  visibleRows,
  writeBoolControl,
  type RowContext,
  type RowId,
} from "./app/settings-controls";
import { TokenPresence } from "./app/token-presence";
import {
  SyncService,
  type ShareNotice,
  type SyncServiceDeps,
  type SyncStatus,
} from "./app/sync-service";
import { vaultFolderName } from "./app/vault-folder";
import { FileVersionStore } from "./app/version-store";
import { detectLocale, t, tf, type Locale } from "./i18n";
import { Logger } from "./log/log";
import {
  DROPBOX_APP_KEY,
  DropboxAuth,
  SHARING_SCOPES,
  buildAuthorizeUrl,
  codeChallengeFor,
  generateCodeVerifier,
  hasScopes,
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
  /** Throttles rebuilds of the settings page (see settings-refresh.ts). */
  readonly settingsGate = new SettingsRefreshGate(
    () => this.settingTab?.refresh(),
    () => this.settingsSnapshot(),
    () => this.settingTab?.containerEl.isShown() ?? false,
    undefined,
    undefined,
    () => this.settingTab?.hasTextFocus() ?? false,
  );
  /** Last known "a token is stored"; read by the settings snapshot.
   *  Written only through this object (see token-presence.ts). */
  private readonly tokenPresence = new TokenPresence(
    () => new SecretStorageTokenStore(this.app).load(),
    () => this.settingsGate.request(),
  );
  private statusBarEl: HTMLElement | null = null;
  /** Event-based "open file has unflushed edits" tracker (F-3). */
  private openTracker = new OpenFileTracker();
  /** Why the last flush of a path was refused, keyed by pathKey (0.3.1). */
  private flushBlockReasons = new Map<string, string>();
  /** Deferral notices already shown this session, "pathKey|reason". */
  private deferralNoticeKeys = new Set<string>();
  private debounceTimer: number | null = null;
  private firstEditAt: number | null = null;
  private pendingAuth: {
    verifier: string;
    state: string;
    /** A first connection, or adding the sharing scopes (SHARE-SPEC 9.2). */
    purpose: "connect" | "sharing-scope";
  } | null = null;
  /** Rename events for carrying renames as moves (MOVE-SPEC 3.3). Dropbox folds case. */
  private renameJournal = new RenameJournal(() => true);
  /** Continue the enable flow once the sharing scopes are granted. */
  private enableAfterScope = false;

  override async onload(): Promise<void> {
    // data.json is vault content and therefore untrusted input: every
    // field is validated, with the shipped defaults as the fallback
    // (audit A-3). Unknown keys never enter the settings object.
    this.settings = sanitizeSettings(await this.loadData());
    this.instanceId = this.resolveInstanceId();
    // Settle "a token is stored" before the settings page is first drawn,
    // so the first display() does not trigger a second full rebuild.
    await this.tokenPresence.refresh().catch(() => undefined);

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
        this.enableAfterScope = false;
        new Notice(t(this.locale, "notice.authDenied"));
        return;
      }
      const code = params["code"];
      if (code) {
        if (pending.purpose === "sharing-scope") {
          await this.completeScopeUpgrade(code, pending.verifier);
        } else {
          await this.completeConnection(code, pending.verifier);
        }
      }
    });

    this.settingTab = new VaultNestSettingTab(this);
    this.addSettingTab(this.settingTab);
    await this.rebuildService();
    // Housekeeping only: a rejection must not surface as unhandled.
    void new FileVersionStore(this.app).prune().catch(() => {});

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
        // Carried to Dropbox as a move on the next sync, so the file
        // keeps its identity and shared link (MOVE-SPEC 3.3).
        this.renameJournal.record(oldPath, file.path, !(file instanceof TFile));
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
    this.pendingAuth = { verifier, state, purpose: "connect" };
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
      // A new token carries its own scopes: the sharing stop lifts
      // only when this one has them (SHARE-SPEC 9.2).
      if (this.settings.sharingScopeBlocked && hasScopes(tokens, SHARING_SCOPES)) {
        this.settings.sharingScopeBlocked = false;
        await this.saveSettings();
      }
      new Notice(t(this.locale, "notice.connected"));
      await this.rebuildService();
      this.kickSync("connected");
      // Flip the settings button from Connect to Disconnect right away.
      this.settingsGate.request();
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
    this.tokenPresence.set(false);
    this.setStatus("not-connected");
    new Notice(t(this.locale, "notice.disconnected"));
    if (!revoked) {
      // The local copy is gone, but Dropbox may still list the app as
      // linked; tell the user where to close it for good (audit A-5).
      new Notice(t(this.locale, "notice.revokeFailed"), 10_000);
    }
  }

  async isConnected(): Promise<boolean> {
    return this.tokenPresence.refresh();
  }

  /** Ask the current service (if any) to sync. A separate method so
   *  callers that just rebuilt the service read the fresh field. */
  private kickSync(reason: string): void {
    this.service?.requestSync(reason);
  }

  /** Same indirection as kickSync, for the sharing phase. */
  private kickSharePhase(reason: string): void {
    this.service?.requestSharePhase(reason);
  }

  // ---- note sharing (SHARE-SPEC chapter 12) ----

  /** The vault's trigger key as last read from the marker. */
  currentTriggerKey(): string {
    return this.settings.sharingLastSeen?.triggerKey ?? DEFAULT_TRIGGER_KEY;
  }

  /** Everything the settings page shows that can change behind its back. */
  settingsSnapshot(): string {
    const svc = this.syncService;
    return computeSettingsSnapshot(this.settings, {
      connected: this.tokenPresence.present,
      authBroken: this.authBroken,
      triggerKey: this.currentTriggerKey(),
      hasService: svc !== null,
      hasSharing: svc?.hasSharing() ?? false,
      shareBlockedByEncryption: svc?.shareBlockedByEncryption() ?? false,
      sharingMarkerLost: svc?.sharingMarkerLost ?? false,
      pendingShareBatches: [...(svc?.pendingShareBatches ?? [])].map(
        ([k, v]) => [k, v.length] as const,
      ),
    });
  }

  /** Ask a yes/no question in a modal. */
  ask(title: string, body: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      new ConfirmModal(this.app, title, body, resolve).open();
    });
  }

  /**
   * Write share-url / publish (SHARE-SPEC 4.2) with Obsidian's
   * processFrontMatter. An open view is made to save first — the same
   * "flush, then write" path sync uses — and a view that cannot be
   * saved defers the write to a later run.
   */
  private async writeShareProps(
    path: string,
    change: SharePropsChange,
    flush: (path: string) => Promise<boolean>,
  ): Promise<WriteOutcome> {
    const file = this.app.vault.getFileByPath(path);
    if (!file) return "deferred";
    if (!(await flush(path))) return "deferred";
    await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      applySharePropsChange(fm, change);
    });
    return "done";
  }

  private showShareNotice(notice: ShareNotice): void {
    const key = this.currentTriggerKey();
    const base = (p: string): string => p.split("/").pop() ?? p;
    const names = (paths: string[]): string =>
      paths.length <= 5 ? ` (${paths.map(base).join(", ")})` : "";
    const l = this.locale;
    switch (notice.type) {
      case "created":
      case "revoked":
      case "unpublished":
      case "adopted-published":
      case "unresolved": {
        const msgKey =
          notice.type === "created"
            ? "notice.sharing.created"
            : notice.type === "revoked"
              ? "notice.sharing.revoked"
              : notice.type === "unpublished"
                ? "notice.sharing.unpublished"
                : notice.type === "unresolved"
                  ? "notice.sharing.unresolved"
                  : "notice.sharing.adoptedPublished";
        new Notice(
          tf(l, msgKey, { count: notice.paths.length, names: names(notice.paths), key }),
          notice.type === "unpublished" ||
            notice.type === "adopted-published" ||
            notice.type === "unresolved"
            ? 15_000
            : 8000,
        );
        return;
      }
      case "invalid":
        new Notice(tf(l, "notice.sharing.invalid", { name: base(notice.path), key }), 10_000);
        return;
      case "non-public":
        new Notice(tf(l, "notice.sharing.nonPublic", { name: base(notice.path) }), 10_000);
        return;
      case "failing":
        new Notice(tf(l, "notice.sharing.failing", { name: base(notice.path) }), 10_000);
        return;
      case "pending":
        this.settingsGate.request();
        new Notice(tf(l, "notice.sharing.pending", { count: notice.count }), 10_000);
        return;
      case "missing-scope":
        this.settingsGate.request();
        new Notice(t(l, "notice.sharing.missingScope"), 10_000);
        return;
      case "marker-lost":
        this.settingsGate.request();
        new Notice(t(l, "notice.sharing.markerLost"), 15_000);
        return;
      case "pause-kept":
        this.settingsGate.request();
        new Notice(t(l, "notice.sharing.pauseKept"), 15_000);
        return;
    }
  }

  /** Start the PKCE flow again, asking for the sharing scopes too (9.2). */
  async beginScopeUpgrade(): Promise<void> {
    const verifier = generateCodeVerifier();
    const state = generateCodeVerifier();
    this.pendingAuth = { verifier, state, purpose: "sharing-scope" };
    const url = buildAuthorizeUrl(
      DROPBOX_APP_KEY,
      await codeChallengeFor(verifier),
      state,
      SHARING_SCOPES,
    );
    window.open(url, "_blank");
    new Notice(t(this.locale, "notice.authOpened"));
  }

  /**
   * Finish the scope upgrade: the new token replaces the old one only
   * when it belongs to the same Dropbox account; otherwise the enable
   * flow is cancelled and the connection is left as it was (9.2).
   */
  async completeScopeUpgrade(code: string, verifier: string): Promise<void> {
    const old = this.service;
    this.service = null;
    if (old) {
      old.dispose();
      await old.whenIdle();
    }
    const store = new SecretStorageTokenStore(this.app);
    const previous = await store.load();
    const auth = this.makeAuth();
    const continueEnable = this.enableAfterScope;
    this.enableAfterScope = false;
    try {
      let tokens = await auth.exchangeCode(code.trim(), verifier, { save: false });
      // Same account only (9.2). An account ID missing on either side
      // is confirmed through the account info; if it still cannot be
      // confirmed, the token is not replaced.
      const check: { allowed: boolean; accountId?: string } = previous
        ? await auth.checkUpgradeAccount(tokens)
        : { allowed: false };
      if (!previous || !check.allowed) {
        void auth.revokeWithAccessToken(tokens.accessToken);
        new Notice(t(this.locale, "notice.sharing.accountChanged"), 10_000);
        this.logger.warn("sharing scope upgrade refused: a different or unconfirmed Dropbox account signed in");
        await this.rebuildService();
        this.settingsGate.request();
        return;
      }
      // Store the confirmed account ID with the token, so later checks
      // need no lookup.
      if (check.accountId) tokens = { ...tokens, accountId: check.accountId };
      await auth.storeTokens(tokens);
      if (previous.refreshToken !== tokens.refreshToken) {
        void auth.revokeTokenSet(previous).then((ok) => {
          if (!ok) this.logger.warn("could not revoke the replaced Dropbox token");
        });
      }
      const granted = hasScopes(tokens, SHARING_SCOPES);
      if (granted) {
        this.settings.sharingScopeBlocked = false;
        await this.saveSettings();
      }
      await this.rebuildService();
      if (!granted) {
        // The user signed in but did not allow the sharing scopes (or
        // Dropbox did not grant them): the enable flow cannot go on and
        // a blocked phase stays blocked. Say so instead of ending
        // silently (review Low 10).
        new Notice(t(this.locale, "notice.sharing.scopeNotGranted"), 10_000);
        this.logger.warn("sharing scope upgrade finished without the sharing scopes");
      } else if (continueEnable) {
        await this.finishEnableSharing();
      } else {
        this.kickSharePhase("sharing-scope-granted");
      }
    } catch {
      new Notice(t(this.locale, "notice.authFailed"));
      this.logger.warn("Dropbox sharing scope authorization failed");
      await this.rebuildService();
    }
    this.settingsGate.request();
  }

  /**
   * The enable flow (12.2), entirely in the settings screen: the
   * warnings, the scope check (re-authorization when needed), then
   * the preview of the first run. Any cancellation leaves sharing off.
   * Also the "resume sharing" path while the vault is paused.
   */
  async startEnableSharing(): Promise<void> {
    const svc = this.service;
    if (!svc || !svc.hasSharing()) {
      new Notice(t(this.locale, "notice.sharing.unavailable"));
      return;
    }
    const key = this.currentTriggerKey();
    const ok = await this.ask(
      t(this.locale, "modal.sharing.enable.title"),
      tf(this.locale, "modal.sharing.enable.body", { key }),
    );
    if (!ok) return;
    const tokens = await new SecretStorageTokenStore(this.app).load();
    if (!hasScopes(tokens, SHARING_SCOPES)) {
      const go = await this.ask(
        t(this.locale, "modal.sharing.enable.title"),
        t(this.locale, "modal.sharing.reauth.body"),
      );
      if (!go) return;
      this.enableAfterScope = true;
      await this.beginScopeUpgrade();
      return;
    }
    await this.finishEnableSharing();
  }

  private async finishEnableSharing(): Promise<void> {
    const svc = this.service;
    if (!svc) return;
    let res: Awaited<ReturnType<SyncService["inspectShares"]>> = null;
    try {
      // Preview as it will be after resuming (paused lowered).
      res = await svc.inspectShares({ paused: false });
    } catch {
      new Notice(t(this.locale, "notice.resolutionFailed"), 8000);
      return;
    }
    if (!res) {
      new Notice(t(this.locale, "notice.busy"));
      return;
    }
    const { decisions } = res.inspection;
    const of = (kind: ShareAction["kind"]): string[] =>
      decisions.filter((d) => d.action.kind === kind).map((d) => d.path);
    const create = of("create");
    const unpublish = of("unpublish");
    const lists = (
      [
        ["create", create],
        ["adopt", of("adopt")],
        ["adopt-publish", of("adopt-publish")],
        ["revoke", of("revoke")],
        ["unpublish", unpublish],
        ["remove-url", of("remove-url")],
      ] as const
    )
      .filter(([, paths]) => paths.length > 0)
      .map(([kind, paths]) => `${kind}:\n${paths.slice(0, 50).map((p) => `  ${p}`).join("\n")}${paths.length > 50 ? "\n  …" : ""}`)
      .join("\n");
    const body =
      tf(this.locale, "modal.sharing.preview.body", {
        create: create.length,
        adopt: of("adopt").length,
        adoptPublish: of("adopt-publish").length,
        revoke: of("revoke").length,
        unpublish: unpublish.length,
        remove: of("remove-url").length,
        key: res.marker.triggerKey,
      }) + (lists ? `\n\n${lists}` : "");
    // Never skipped, even for a single candidate (12.2 step 3).
    const ok = await this.ask(t(this.locale, "modal.sharing.preview.title"), body);
    if (!ok) return;
    const s = this.settings;
    const before = {
      sharingEnabled: s.sharingEnabled,
      sharingConfirmed: s.sharingConfirmed,
      sharingFirstRun: s.sharingFirstRun,
      sharingApproved: [...s.sharingApproved],
    };
    s.sharingEnabled = true;
    s.sharingConfirmed = true;
    s.sharingFirstRun = true;
    s.sharingApproved = [
      ...create.map((p) => approvalKey("create", pathKey(p))),
      ...unpublish.map((p) => approvalKey("unpublish", pathKey(p))),
    ];
    await this.saveSettings();
    // res.marker is the state the user confirmed against: the resume
    // lowers only that pause, whether written now or kept pending
    // (offline). Paused again meanwhile ("revoke all" on another
    // device while the dialog was open): the pause stays (12.1).
    const written = await svc.setSharingMarker(
      { paused: false, triggerKey: res.marker.triggerKey },
      res.marker,
    );
    if (written === "busy") {
      // The marker was neither written nor kept pending: the enable
      // did not happen. Put this device back as it was (review Low 1).
      Object.assign(s, before);
      await this.saveSettings();
      new Notice(t(this.locale, "notice.busy"));
      this.settingsGate.request();
      return;
    }
    if (written === "pending") new Notice(t(this.locale, "notice.sharing.markerPending"), 8000);
    // "kept": the service already said that sharing stays paused.
    if (written !== "kept") new Notice(t(this.locale, "notice.sharing.enabled"));
    svc.requestSharePhase("sharing-enabled");
    this.settingsGate.request();
  }

  /** Turning the toggle off: links stay; say where to find them (12.3). */
  async disableSharing(): Promise<void> {
    clearSharingDeviceState(this.settings);
    await this.saveSettings();
    new Notice(t(this.locale, "notice.sharing.disabled"), 10_000);
  }

  /** "Revoke all" (12.3). Returns true when it went through. */
  async revokeAllShares(): Promise<boolean> {
    const svc = this.service;
    if (!svc) {
      new Notice(t(this.locale, "notice.notConnected"));
      return false;
    }
    const r = await svc.revokeAllShares();
    if (r.status === "done") {
      new Notice(tf(this.locale, "notice.sharing.revokeAllDone", { count: r.revoked }), 10_000);
      return true;
    }
    if (r.status === "incomplete") {
      // Not done: the token and this device's share state stay, so the
      // paused vault's later runs retry the remaining revokes (12.3, 13).
      new Notice(tf(this.locale, "notice.sharing.revokeAllIncomplete", { count: r.revoked }), 15_000);
      this.settingsGate.request();
    } else if (r.status === "marker-failed") {
      new Notice(t(this.locale, "notice.sharing.revokeAllFailed"), 10_000);
    } else if (r.status === "busy") {
      new Notice(t(this.locale, "notice.busy"));
    } else {
      new Notice(t(this.locale, "notice.sharing.unavailable"));
    }
    return false;
  }

  /** Change the vault's trigger key after a confirmation with counts (12.1). */
  async changeTriggerKey(newKey: string): Promise<void> {
    const svc = this.service;
    if (!svc) return;
    if (!isValidTriggerKey(newKey)) {
      new Notice(t(this.locale, "notice.sharing.invalidKey"));
      return;
    }
    if (newKey === this.currentTriggerKey()) return;
    const res = await svc.inspectShares({ triggerKey: newKey });
    if (!res) {
      new Notice(t(this.locale, "notice.busy"));
      return;
    }
    const pick = (kinds: ShareAction["kind"][]): string[] =>
      res.inspection.decisions.filter((d) => kinds.includes(d.action.kind)).map((d) => d.path);
    const create = pick(["create"]);
    const revoke = res.inspection.decisions.filter(
      (d) => d.action.kind === "revoke" && d.action.rule === "R5",
    );
    const unpublish = pick(["unpublish"]);
    const ok = await this.ask(
      t(this.locale, "settings.sharing.triggerKey.confirmTitle"),
      tf(this.locale, "settings.sharing.triggerKey.confirmBody", {
        key: newKey,
        create: create.length,
        revoke: revoke.length,
        unpublish: unpublish.length,
      }),
    );
    if (!ok) return;
    const approvedBefore = [...this.settings.sharingApproved];
    const approved = new Set(approvedBefore);
    for (const p of create) approved.add(approvalKey("create", pathKey(p)));
    for (const d of revoke) approved.add(approvalKey("revoke", pathKey(d.path)));
    for (const p of unpublish) approved.add(approvalKey("unpublish", pathKey(p)));
    this.settings.sharingApproved = [...approved];
    await this.saveSettings();
    const written = await svc.setSharingMarker({ triggerKey: newKey });
    if (written === "busy") {
      // The key did not change: drop the approvals given for it, so
      // they cannot exempt anything under the old key (review Low 1).
      this.settings.sharingApproved = approvedBefore;
      await this.saveSettings();
      new Notice(t(this.locale, "notice.busy"));
      this.settingsGate.request();
      return;
    }
    if (written === "pending") new Notice(t(this.locale, "notice.sharing.markerPending"), 8000);
    svc.requestSharePhase("trigger-key-changed");
  }

  /**
   * Disconnect from the settings screen: with sharing on, first offer
   * to revoke every link, which is impossible after the token is gone
   * (12.3).
   */
  async disconnectWithShareOffer(): Promise<void> {
    if (this.settings.sharingEnabled && this.service?.hasSharing()) {
      const choice = await new Promise<"revoke" | "only" | null>((resolve) => {
        new ChoiceModal(
          this.app,
          t(this.locale, "modal.disconnect.title"),
          t(this.locale, "modal.disconnect.body"),
          [
            { label: t(this.locale, "modal.disconnect.only"), value: "only" },
            { label: t(this.locale, "modal.disconnect.revokeFirst"), value: "revoke", cta: true },
          ],
          resolve,
        ).open();
      });
      if (choice === null) return;
      if (choice === "revoke" && !(await this.revokeAllShares())) return;
    }
    await this.disconnect();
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
    let svc: SyncService | null = null;
    const deps: SyncServiceDeps = {
      renameJournal: this.renameJournal,
      share: {
        parseYaml: (yaml) => parseYaml(yaml) as unknown,
        writeProps: (path, change) =>
          this.writeShareProps(path, change, (p) => deps.flushOpenFile(p)),
        notify: (notice) => {
          if (this.service === svc) this.showShareNotice(notice);
        },
        saveSettings: () => this.saveSettings(),
        // Encryption is not implemented yet; the exclusion rule is in
        // place for when it is (SHARE-SPEC 10.3).
        encryptionEnabled: () => false,
      },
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
    };
    svc = new SyncService(deps);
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
      let text = `Vault Nest: ${status}${detail ? ` (${detail})` : ""}`;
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
      this.settingsGate.request();
    } else if (status === "idle" && this.authBroken) {
      this.authBroken = false;
      this.settingsGate.request();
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

/** A modal offering several labeled choices; closing it chooses null. */
class ChoiceModal<V extends string> extends Modal {
  private decided = false;

  constructor(
    app: import("obsidian").App,
    private readonly title: string,
    private readonly body: string,
    private readonly choices: { label: string; value: V; cta?: boolean }[],
    private readonly onChoice: (value: V | null) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("p", { text: this.body });
    const row = new Setting(this.contentEl);
    row.addButton((b) =>
      b.setButtonText(t(appLocale(), "modal.cancel")).onClick(() => this.close()),
    );
    for (const choice of this.choices) {
      row.addButton((b) => {
        b.setButtonText(choice.label).onClick(() => {
          this.decided = true;
          this.onChoice(choice.value);
          this.close();
        });
        if (choice.cta) b.setCta();
      });
    }
  }

  override onClose(): void {
    if (!this.decided) this.onChoice(null);
  }
}

class VaultNestSettingTab extends PluginSettingTab {
  constructor(private readonly plugin: VaultNestPlugin) {
    super(plugin.app, plugin);
  }

  /** State the row visibility depends on, read live. */
  private rowContext(): RowContext {
    const plugin = this.plugin;
    const s = plugin.settings;
    const svc = plugin.syncService;
    return {
      hasSharing: svc?.hasSharing() ?? false,
      sharingOn: s.sharingEnabled && s.sharingConfirmed,
      shareBlockedByEncryption: svc?.shareBlockedByEncryption() ?? false,
      sharingScopeBlocked: s.sharingScopeBlocked,
      sharingMarkerLost: svc?.sharingMarkerLost ?? false,
      sharingPaused: s.sharingLastSeen?.paused ?? false,
      hasPendingBatches: (svc?.pendingShareBatches?.size ?? 0) > 0,
    };
  }

  override getControlValue(key: string): unknown {
    if (isBoolControlKey(key)) return readBoolControl(this.plugin.settings, key);
    return super.getControlValue(key);
  }

  override setControlValue(key: string, value: unknown): void | Promise<void> {
    if (isBoolControlKey(key)) {
      return writeBoolControl(this.plugin.settings, key, value === true, () =>
        this.plugin.saveSettings(),
      );
    }
    return super.setControlValue(key, value);
  }

  /**
   * The page as declarative definitions: the same rows, in the same
   * order and under the same conditions as display(). Built from the
   * current locale and state on every call. Booleans are plain `control`
   * toggles; rows that run flows are `render` rows that call the same
   * plugin methods as the classic page.
   */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    const plugin = this.plugin;
    const locale = appLocale();
    const s = (): VaultNestSettings => plugin.settings;
    const on = (): boolean => s().sharingEnabled && s().sharingConfirmed;
    const shown = (id: RowId): (() => boolean) => () => visibleRows(this.rowContext()).includes(id);
    // Later refresh requests compare against the state built here.
    plugin.settingsGate.noteDrawn();

    const guarded = makeGuardedAction({
      getService: () => plugin.syncService,
      notify: (key, timeoutMs) => {
        if (timeoutMs === undefined) new Notice(t(locale, key));
        else new Notice(t(locale, key), timeoutMs);
      },
      force: () => plugin.settingsGate.force(),
    });

    const connection: SettingDefinition = {
      name: t(locale, "settings.connection"),
      render: (setting) => {
        const renderButton = (connected: boolean): void => {
          if (connected) {
            setting.addButton((b) =>
              b.setButtonText(t(locale, "settings.disconnect")).onClick(async () => {
                b.setDisabled(true);
                await plugin.disconnectWithShareOffer();
                b.setDisabled(false);
                plugin.settingsGate.force();
              }),
            );
          } else {
            setting.addButton((b) =>
              b.setButtonText(t(locale, "settings.connect")).onClick(async () => {
                await plugin.beginConnection();
              }),
            );
          }
        };
        // The state resolves asynchronously; if the token store cannot be
        // read, fall back to Connect so the row is never left without a button.
        void plugin
          .showsDisconnectAction()
          .then(renderButton)
          .catch(() => renderButton(false));
      },
    };

    const resetLink: SettingDefinition = {
      name: t(locale, "settings.resetLink"),
      desc: t(locale, "settings.resetLink.desc"),
      render: (setting) => {
        setting.addButton((b) =>
          b.setButtonText(t(locale, "settings.resetLink.button")).onClick(async () => {
            if (!plugin.syncService) {
              new Notice(t(locale, "notice.notConnected"));
              return;
            }
            if (plugin.syncService.isResolving()) {
              new Notice(t(locale, "notice.busy"));
              return;
            }
            try {
              const ok = await plugin.syncService.resetLink();
              new Notice(t(locale, ok ? "notice.linkReset" : "notice.resolutionRefused"), 8000);
            } catch {
              new Notice(t(locale, "notice.resolutionFailed"), 8000);
            }
          }),
        );
      },
    };

    const trustLocal: SettingDefinition = {
      name: t(locale, "settings.trustLocal"),
      desc: t(locale, "settings.trustLocal.desc"),
      render: (setting) => {
        setting.addButton((b) =>
          b.setButtonText(t(locale, "settings.trustLocal.button")).onClick(() => {
            if (!plugin.syncService) {
              new Notice(t(locale, "notice.notConnected"));
              return;
            }
            if (plugin.syncService.isResolving()) {
              new Notice(t(locale, "notice.busy"));
              return;
            }
            new ConfirmModal(
              plugin.app,
              t(locale, "settings.trustLocal"),
              t(locale, "settings.trustLocal.confirm"),
              (ok) => {
                if (!ok) return;
                void (async () => {
                  try {
                    const done = await plugin.syncService?.trustLocalState();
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
    };

    const repairMarker: SettingDefinition = {
      name: t(locale, "settings.repairMarker"),
      desc: t(locale, "settings.repairMarker.desc"),
      render: (setting) => {
        setting.addButton((b) =>
          b.setButtonText(t(locale, "settings.repairMarker.button")).onClick(async () => {
            if (!plugin.syncService) {
              new Notice(t(locale, "notice.notConnected"));
              return;
            }
            if (plugin.syncService.isResolving()) {
              new Notice(t(locale, "notice.busy"));
              return;
            }
            try {
              const ok = await plugin.syncService.repairMarker();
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
    };

    const sharing: SettingDefinition[] = [
      {
        // Encryption excludes sharing; say why (SHARE-SPEC 10.3).
        name: t(locale, "settings.sharing.encryption"),
        visible: shown("sharing.encryption"),
      },
      {
        name: t(locale, "settings.sharing.enable"),
        desc: tf(locale, "settings.sharing.enable.desc", { key: plugin.currentTriggerKey() }),
        render: (setting) => {
          setting.addToggle((toggle) => {
            toggle.setValue(on());
            if (plugin.syncService?.shareBlockedByEncryption()) toggle.setDisabled(true);
            toggle.onChange((value) => {
              void guarded(async () => {
                if (value) await plugin.startEnableSharing();
                else await plugin.disableSharing();
              });
            });
          });
        },
        visible: shown("sharing.enable"),
      },
      {
        name: t(locale, "settings.sharing.scopeMissing"),
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText(t(locale, "settings.sharing.reauth")).setCta().onClick(() => {
              void plugin.beginScopeUpgrade();
            }),
          );
        },
        visible: shown("sharing.scopeMissing"),
      },
      {
        name: t(locale, "settings.sharing.markerLost"),
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText(t(locale, "settings.sharing.markerRestore")).onClick(() => {
              void guarded(async () => {
                const r = await plugin.syncService?.restoreSharingMarker();
                if (r === "written") new Notice(t(locale, "notice.sharing.markerRestored"));
                else if (r === "pending") new Notice(t(locale, "notice.sharing.markerPending"));
                plugin.syncService?.requestSharePhase("sharing-marker-restored");
              });
            }),
          );
        },
        visible: shown("sharing.markerLost"),
      },
      {
        name: t(locale, "settings.sharing.paused"),
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText(t(locale, "settings.sharing.resume")).onClick(() => {
              void guarded(() => plugin.startEnableSharing());
            }),
          );
        },
        visible: shown("sharing.paused"),
      },
      {
        name: t(locale, "settings.sharing.triggerKey"),
        desc: t(locale, "settings.sharing.triggerKey.desc"),
        render: (setting) => {
          // The draft survives re-renders; the gate defers them while the
          // field has focus; hide() discards the draft. Seed the draft only
          // when the row is actually in use: render hooks may also run for
          // rows that stay hidden, and seeding then would pin a stale key.
          if (shown("sharing.triggerKey")()) this.triggerDraft ??= plugin.currentTriggerKey();
          setting
            .addText((text) => {
              text.setValue(this.triggerDraft ?? "").onChange((v) => {
                this.triggerDraft = v.trim();
              });
              text.inputEl.addEventListener("blur", () => plugin.settingsGate.flushDeferred());
            })
            .addButton((b) =>
              b.setButtonText(t(locale, "settings.sharing.triggerKey.apply")).onClick(() => {
                void guarded(async () => {
                  await plugin.changeTriggerKey(this.triggerDraft ?? "");
                  if (this.triggerDraft === plugin.currentTriggerKey()) this.triggerDraft = null;
                });
              }),
            );
        },
        visible: shown("sharing.triggerKey"),
      },
      {
        name: t(locale, "settings.sharing.pending.approve"),
        render: (setting) => {
          const batches = plugin.syncService?.pendingShareBatches;
          if (!batches) return;
          const lines: string[] = [];
          for (const [kind, items] of batches) {
            lines.push(
              tf(
                locale,
                kind === "create"
                  ? "settings.sharing.pending.create"
                  : "settings.sharing.pending.destructive",
                { count: items.length },
              ),
            );
            setting.addButton((b) =>
              b
                .setButtonText(
                  `${t(locale, "settings.sharing.pending.approve")} (${kind === "create" ? "+" : "−"}${items.length})`,
                )
                .onClick(() => {
                  void guarded(async () => {
                    await plugin.syncService?.approveShareBatch(kind);
                  });
                }),
            );
          }
          setting.setDesc(lines.join("\n"));
        },
        visible: shown("sharing.pending"),
      },
      {
        name: t(locale, "settings.sharing.list"),
        desc: t(locale, "settings.sharing.list.desc"),
        render: (setting) => {
          const listEl = setting.descEl.createDiv();
          setting.addButton((b) =>
            b.setButtonText(t(locale, "settings.sharing.list.load")).onClick(async () => {
              const svc = plugin.syncService;
              if (!svc) return;
              b.setDisabled(true);
              try {
                const res = await svc.inspectShares();
                listEl.empty();
                if (!res) {
                  new Notice(t(locale, "notice.busy"));
                  return;
                }
                const managedKeys = new Set([...res.inspection.managed].map((p) => pathKey(p)));
                const managed = res.inspection.links.filter((l) => managedKeys.has(pathKey(l.path)));
                const unmanaged = res.inspection.links.filter(
                  (l) => !managedKeys.has(pathKey(l.path)),
                );
                const section = (title: string, links: typeof managed): void => {
                  listEl.createEl("strong", { text: title });
                  const ul = listEl.createEl("ul");
                  if (links.length === 0) {
                    ul.createEl("li", { text: t(locale, "settings.sharing.list.empty") });
                  }
                  for (const link of links) {
                    const li = ul.createEl("li");
                    li.createEl("a", { text: link.path, href: link.url });
                  }
                };
                section(t(locale, "settings.sharing.list.managed"), managed);
                section(t(locale, "settings.sharing.list.unmanaged"), unmanaged);
              } catch {
                new Notice(t(locale, "notice.resolutionFailed"), 8000);
              } finally {
                b.setDisabled(false);
              }
            }),
          );
        },
        visible: shown("sharing.list"),
      },
      {
        name: t(locale, "settings.sharing.revokeAll"),
        desc: t(locale, "settings.sharing.revokeAll.desc"),
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText(t(locale, "settings.sharing.revokeAll.button")).onClick(async () => {
              const ok = await plugin.ask(
                t(locale, "settings.sharing.revokeAll"),
                t(locale, "settings.sharing.revokeAll.confirm"),
              );
              if (!ok) return;
              await guarded(async () => {
                await plugin.revokeAllShares();
              });
            }),
          );
        },
        visible: shown("sharing.revokeAll"),
      },
    ];

    return [
      connection,
      {
        name: t(locale, "settings.autoSync"),
        control: { type: "toggle", key: "autoSync" },
      },
      {
        name: t(locale, "settings.paused"),
        desc: t(locale, "settings.paused.desc"),
        control: { type: "toggle", key: "pausedOnThisDevice" },
      },
      resetLink,
      trustLocal,
      repairMarker,
      {
        type: "group",
        heading: t(locale, "settings.sharing.heading"),
        visible: shown("sharing.heading"),
        items: sharing,
      },
      {
        type: "group",
        heading: t(locale, "settings.support.heading"),
        items: [
          {
            name: t(locale, "settings.debugLog"),
            desc: t(locale, "settings.debugLog.desc"),
            control: { type: "toggle", key: "debugLog" },
          },
        ],
      },
    ];
  }

  /** Unapplied text of the property-name field; survives redraws. */
  private triggerDraft: string | null = null;

  /** A text field on this page has focus (redraws are deferred then). */
  hasTextFocus(): boolean {
    const a = activeDocument.activeElement;
    return (
      (a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement) &&
      this.containerEl.contains(a)
    );
  }

  override hide(): void {
    this.triggerDraft = null;
    super.hide();
  }

  /**
   * Rebuild target of the refresh gate: re-render from fresh definitions,
   * keeping the scroll position. A closed page is left alone; it is drawn
   * from fresh definitions when it opens.
   */
  refresh(): void {
    if (!this.containerEl.isShown()) return;
    const top = this.containerEl.scrollTop;
    this.update();
    this.containerEl.scrollTop = top;
  }

  /** Fallback rebuild path (classic page): redraw, keeping the scroll position. */
  redraw(): void {
    const top = this.containerEl.scrollTop;
    this.display();
    this.containerEl.scrollTop = top;
  }

  override display(): void {
    const { containerEl } = this;
    const plugin = this.plugin;
    const locale = appLocale();
    containerEl.empty();
    plugin.settingsGate.noteDrawn();

    const heading = (text: string): void => {
      new Setting(containerEl).setName(text).setHeading();
    };
    const bool = (
      name: string,
      desc: string | undefined,
      get: () => boolean,
      set: (v: boolean) => void,
    ): void => {
      const setting = new Setting(containerEl).setName(name);
      if (desc !== undefined) setting.setDesc(desc);
      setting.addToggle((toggle) =>
        toggle.setValue(get()).onChange(async (value) => {
          set(value);
          await plugin.saveSettings();
        }),
      );
    };

    // One button for the connection, showing the action for the current
    // state (token stored, and authorization not known to be broken). The
    // state resolves asynchronously, so the button is filled in after.
    const connection = new Setting(containerEl).setName(t(locale, "settings.connection"));
    const renderConnectionButton = (connected: boolean): void => {
      if (connected) {
        connection.addButton((b) =>
          b.setButtonText(t(locale, "settings.disconnect")).onClick(async () => {
            b.setDisabled(true);
            await plugin.disconnectWithShareOffer();
            b.setDisabled(false);
            plugin.settingsGate.force();
          }),
        );
      } else {
        connection.addButton((b) =>
          b.setButtonText(t(locale, "settings.connect")).onClick(async () => {
            await plugin.beginConnection();
          }),
        );
      }
    };
    // If the token store cannot be read, fall back to Connect so the row
    // is never left without a button.
    void plugin
      .showsDisconnectAction()
      .then(renderConnectionButton)
      .catch(() => renderConnectionButton(false));

    bool(
      t(locale, "settings.autoSync"),
      undefined,
      () => plugin.settings.autoSync,
      (v) => (plugin.settings.autoSync = v),
    );
    bool(
      t(locale, "settings.paused"),
      t(locale, "settings.paused.desc"),
      () => plugin.settings.pausedOnThisDevice,
      (v) => (plugin.settings.pausedOnThisDevice = v),
    );

    new Setting(containerEl)
      .setName(t(locale, "settings.resetLink"))
      .setDesc(t(locale, "settings.resetLink.desc"))
      .addButton((b) =>
        b.setButtonText(t(locale, "settings.resetLink.button")).onClick(async () => {
          if (!plugin.syncService) {
            new Notice(t(locale, "notice.notConnected"));
            return;
          }
          if (plugin.syncService.isResolving()) {
            new Notice(t(locale, "notice.busy"));
            return;
          }
          try {
            const ok = await plugin.syncService.resetLink();
            new Notice(t(locale, ok ? "notice.linkReset" : "notice.resolutionRefused"), 8000);
          } catch {
            new Notice(t(locale, "notice.resolutionFailed"), 8000);
          }
        }),
      );

    new Setting(containerEl)
      .setName(t(locale, "settings.trustLocal"))
      .setDesc(t(locale, "settings.trustLocal.desc"))
      .addButton((b) =>
        b.setButtonText(t(locale, "settings.trustLocal.button")).onClick(() => {
          if (!plugin.syncService) {
            new Notice(t(locale, "notice.notConnected"));
            return;
          }
          if (plugin.syncService.isResolving()) {
            new Notice(t(locale, "notice.busy"));
            return;
          }
          new ConfirmModal(
            plugin.app,
            t(locale, "settings.trustLocal"),
            t(locale, "settings.trustLocal.confirm"),
            (ok) => {
              if (!ok) return;
              void (async () => {
                try {
                  const done = await plugin.syncService?.trustLocalState();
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
          if (!plugin.syncService) {
            new Notice(t(locale, "notice.notConnected"));
            return;
          }
          if (plugin.syncService.isResolving()) {
            new Notice(t(locale, "notice.busy"));
            return;
          }
          try {
            const ok = await plugin.syncService.repairMarker();
            new Notice(t(locale, ok ? "notice.markerRepaired" : "notice.resolutionRefused"), 8000);
          } catch {
            new Notice(t(locale, "notice.resolutionFailed"), 8000);
          }
        }),
      );

    // The sharing section exists only when the provider supports sharing.
    if (plugin.syncService?.hasSharing() ?? false) {
      heading(t(locale, "settings.sharing.heading"));
      this.drawSharing(containerEl, locale);
    }

    heading(t(locale, "settings.support.heading"));
    bool(
      t(locale, "settings.debugLog"),
      t(locale, "settings.debugLog.desc"),
      () => plugin.settings.debugLog,
      (v) => (plugin.settings.debugLog = v),
    );
  }

  /**
   * Note sharing settings (SHARE-SPEC 12.1-12.3). Each row is drawn only
   * when its own visibility condition holds; the caller has already
   * checked that the provider supports sharing.
   */
  private drawSharing(containerEl: HTMLElement, locale: Locale): void {
    const plugin = this.plugin;
    const s = (): VaultNestSettings => plugin.settings;
    const on = (): boolean => s().sharingEnabled && s().sharingConfirmed;
    const guarded = makeGuardedAction({
      getService: () => plugin.syncService,
      notify: (key, timeoutMs) => {
        if (timeoutMs === undefined) new Notice(t(locale, key));
        else new Notice(t(locale, key), timeoutMs);
      },
      force: () => plugin.settingsGate.force(),
    });

    // Encryption excludes sharing; say why (SHARE-SPEC 10.3).
    if (plugin.syncService?.shareBlockedByEncryption() ?? false) {
      new Setting(containerEl).setName(t(locale, "settings.sharing.encryption"));
    }

    new Setting(containerEl)
      .setName(t(locale, "settings.sharing.enable"))
      .setDesc(tf(locale, "settings.sharing.enable.desc", { key: plugin.currentTriggerKey() }))
      .addToggle((toggle) => {
        toggle.setValue(on());
        if (plugin.syncService?.shareBlockedByEncryption()) toggle.setDisabled(true);
        toggle.onChange((value) => {
          void guarded(async () => {
            if (value) await plugin.startEnableSharing();
            else await plugin.disableSharing();
          });
        });
      });

    if (s().sharingScopeBlocked) {
      new Setting(containerEl)
        .setName(t(locale, "settings.sharing.scopeMissing"))
        .addButton((b) =>
          b.setButtonText(t(locale, "settings.sharing.reauth")).setCta().onClick(() => {
            void plugin.beginScopeUpgrade();
          }),
        );
    }

    if (on() && (plugin.syncService?.sharingMarkerLost ?? false)) {
      new Setting(containerEl)
        .setName(t(locale, "settings.sharing.markerLost"))
        .addButton((b) =>
          b.setButtonText(t(locale, "settings.sharing.markerRestore")).onClick(() => {
            void guarded(async () => {
              const r = await plugin.syncService?.restoreSharingMarker();
              if (r === "written") new Notice(t(locale, "notice.sharing.markerRestored"));
              else if (r === "pending") new Notice(t(locale, "notice.sharing.markerPending"));
              plugin.syncService?.requestSharePhase("sharing-marker-restored");
            });
          }),
        );
    }

    if (on() && (s().sharingLastSeen?.paused ?? false)) {
      new Setting(containerEl)
        .setName(t(locale, "settings.sharing.paused"))
        .addButton((b) =>
          b.setButtonText(t(locale, "settings.sharing.resume")).onClick(() => {
            void guarded(() => plugin.startEnableSharing());
          }),
        );
    }

    if (on()) {
      this.triggerDraft ??= plugin.currentTriggerKey();
      new Setting(containerEl)
        .setName(t(locale, "settings.sharing.triggerKey"))
        .setDesc(t(locale, "settings.sharing.triggerKey.desc"))
        .addText((text) =>
          {
            text.setValue(this.triggerDraft ?? "").onChange((v) => {
              this.triggerDraft = v.trim();
            });
            text.inputEl.addEventListener("blur", () => plugin.settingsGate.flushDeferred());
          },
        )
        .addButton((b) =>
          b.setButtonText(t(locale, "settings.sharing.triggerKey.apply")).onClick(() => {
            void guarded(async () => {
              await plugin.changeTriggerKey(this.triggerDraft ?? "");
              if (this.triggerDraft === plugin.currentTriggerKey()) this.triggerDraft = null;
            });
          }),
        );
    }

    const batches = plugin.syncService?.pendingShareBatches;
    if (on() && batches && batches.size > 0) {
      const setting = new Setting(containerEl).setName(
        t(locale, "settings.sharing.pending.approve"),
      );
      const lines: string[] = [];
      for (const [kind, items] of batches) {
        lines.push(
          tf(
            locale,
            kind === "create"
              ? "settings.sharing.pending.create"
              : "settings.sharing.pending.destructive",
            { count: items.length },
          ),
        );
        setting.addButton((b) =>
          b
            .setButtonText(
              `${t(locale, "settings.sharing.pending.approve")} (${kind === "create" ? "+" : "−"}${items.length})`,
            )
            .onClick(() => {
              void guarded(async () => {
                await plugin.syncService?.approveShareBatch(kind);
              });
            }),
        );
      }
      setting.setDesc(lines.join("\n"));
    }

    if (on()) {
      const list = new Setting(containerEl)
        .setName(t(locale, "settings.sharing.list"))
        .setDesc(t(locale, "settings.sharing.list.desc"));
      const listEl = list.descEl.createDiv();
      list.addButton((b) =>
        b.setButtonText(t(locale, "settings.sharing.list.load")).onClick(async () => {
          const svc = plugin.syncService;
          if (!svc) return;
          b.setDisabled(true);
          try {
            const res = await svc.inspectShares();
            listEl.empty();
            if (!res) {
              new Notice(t(locale, "notice.busy"));
              return;
            }
            const managedKeys = new Set([...res.inspection.managed].map((p) => pathKey(p)));
            const managed = res.inspection.links.filter((l) => managedKeys.has(pathKey(l.path)));
            const unmanaged = res.inspection.links.filter((l) => !managedKeys.has(pathKey(l.path)));
            const section = (title: string, links: typeof managed): void => {
              listEl.createEl("strong", { text: title });
              const ul = listEl.createEl("ul");
              if (links.length === 0) {
                ul.createEl("li", { text: t(locale, "settings.sharing.list.empty") });
              }
              for (const link of links) {
                const li = ul.createEl("li");
                li.createEl("a", { text: link.path, href: link.url });
              }
            };
            section(t(locale, "settings.sharing.list.managed"), managed);
            section(t(locale, "settings.sharing.list.unmanaged"), unmanaged);
          } catch {
            new Notice(t(locale, "notice.resolutionFailed"), 8000);
          } finally {
            b.setDisabled(false);
          }
        }),
      );
    }

    if (on()) {
      new Setting(containerEl)
        .setName(t(locale, "settings.sharing.revokeAll"))
        .setDesc(t(locale, "settings.sharing.revokeAll.desc"))
        .addButton((b) =>
          b.setButtonText(t(locale, "settings.sharing.revokeAll.button")).onClick(async () => {
            const ok = await plugin.ask(
              t(locale, "settings.sharing.revokeAll"),
              t(locale, "settings.sharing.revokeAll.confirm"),
            );
            if (!ok) return;
            await guarded(async () => {
              await plugin.revokeAllShares();
            });
          }),
        );
    }
  }
}
