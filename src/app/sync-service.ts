import { executePlan, type ExecutionReport, type VersionSink } from "../engine/executor";
import {
  assessSituation,
  INVALID_MARKER_ID,
  UNSUPPORTED_MARKER_ID,
  type Situation,
} from "../engine/guard";
import { fromUtf8, normalizeEditorText, sha256Hex } from "../engine/hash";
import { normalizePath, pathKey } from "../engine/paths";
import { planWithGuards, type PlanSafety } from "../engine/pipeline";
import { buildTriplets } from "../engine/session";
import type { Operation, PlanMode } from "../engine/types";
import type { Logger } from "../log/log";
import { mergeMarkdown } from "../merge/merge3";
import {
  ProviderError,
  type ChangeBatch,
  type LayoutOutcome,
  type ProviderCapabilities,
  type RemoteEntry,
  type SyncProvider,
  type UploadExpectation,
} from "../providers/provider";
import {
  emptyBase,
  prototypeFreeEntries,
  type BaseStore,
  type BaseStoreData,
} from "../state/store";
import { passthroughTransform } from "../transform/transform";
import { newMarker, readMarker, writeMarker } from "./marker";
import type { ObsidianLocalAdapter } from "./obsidian-local";
import type { VaultNestSettings } from "./settings";

export type SyncStatus =
  | "not-connected"
  | "idle"
  | "syncing"
  | "paused"
  | "halted"
  | "auth-required"
  | "error";

export interface SyncServiceEvents {
  onStatus: (status: SyncStatus, detail?: string) => void;
  /** A safety guard fired; resolving false cancels the sync. */
  onMassDeletionConfirm: (report: PlanSafety, ops: Operation[]) => Promise<boolean>;
  onHalt: (situation: Situation) => void;
  /** The provider moved legacy root-level content into the vault's
   *  folder at the start of this run (0.2.0 folder layout). */
  onLayoutMigrated?: () => void;
}

/** One file currently open in a workspace leaf. editorText is the
 *  view's live buffer when the view exposes one (text views); it is
 *  undefined for views whose buffer cannot be inspected (canvas, PDF,
 *  ...), which the open-file deferral treats as possibly edited. */
export interface OpenFileState {
  path: string;
  editorText?: string;
}

export interface SyncServiceDeps {
  provider: SyncProvider;
  local: ObsidianLocalAdapter;
  baseStore: BaseStore;
  /**
   * Account identity of the current connection, when the provider has
   * one. Stamped into the base so a later rebuild can detect an
   * account switch (audit A-4).
   */
  accountId?: string;
  versions: VersionSink;
  settings: () => VaultNestSettings;
  events: SyncServiceEvents;
  logger: Logger;
  deviceName: string;
  /** Files open in any editor leaf (PLAN.md 8.3). One entry per leaf:
   *  the same path may appear more than once. */
  openFiles: () => OpenFileState[];
}

const MAX_REPLAN_ROUNDS = 3;
const MERGE_BASE_CACHE_LIMIT = 1024 * 1024;
const RUN_CACHE_FILE_LIMIT = 10 * 1024 * 1024;
const RUN_CACHE_TOTAL_LIMIT = 50 * 1024 * 1024;

/**
 * Per-run download cache: files downloaded once to be hashed during
 * triplet building are the same files the executor then downloads for
 * download/merge operations (review N23). Uploads and deletes invalidate
 * their entry. Bounded so a large vault cannot exhaust mobile memory.
 */
export class RunCacheProvider implements SyncProvider {  private cache = new Map<string, { rev?: string; bytes: Uint8Array }>();
  private totalBytes = 0;

  constructor(private readonly inner: SyncProvider) {}

  get id(): string {
    return this.inner.id;
  }
  get capabilities(): ProviderCapabilities {
    return this.inner.capabilities;
  }
  prepareLayout(expectedVaultId: string | null): Promise<LayoutOutcome> {
    // Layout work must reach the real provider; a provider without it
    // is trivially ready.
    if (this.inner.prepareLayout) return this.inner.prepareLayout(expectedVaultId);
    return Promise.resolve({ status: "ready" });
  }
  listAll(): Promise<RemoteEntry[]> {
    return this.inner.listAll();
  }
  listChanges(cursor: string | null): Promise<ChangeBatch> {
    return this.inner.listChanges(cursor);
  }
  async download(path: string): Promise<{ bytes: Uint8Array; rev?: string }> {
    const hit = this.cache.get(path);
    if (hit) return { bytes: hit.bytes, rev: hit.rev };
    const got = await this.inner.download(path);
    if (
      got.bytes.byteLength <= RUN_CACHE_FILE_LIMIT &&
      this.totalBytes + got.bytes.byteLength <= RUN_CACHE_TOTAL_LIMIT
    ) {
      this.cache.set(path, { rev: got.rev, bytes: got.bytes });
      this.totalBytes += got.bytes.byteLength;
    }
    return got;
  }
  async getRev(path: string): Promise<string | undefined> {
    // Never served from the cache: this exists to check the CURRENT
    // rev, and a cached rev is exactly the stale value the caller is
    // guarding against (audit A-1).
    if (this.inner.getRev) return this.inner.getRev(path);
    try {
      const got = await this.inner.download(path);
      return got.rev;
    } catch (err) {
      // The interface contract is "undefined when absent"; a raw
      // download throws instead (review round 2, N5).
      if (err instanceof ProviderError && err.code === "not-found") return undefined;
      throw err;
    }
  }
  async upload(
    path: string,
    bytes: Uint8Array,
    expect: UploadExpectation,
  ): Promise<{ rev?: string }> {
    const result = await this.inner.upload(path, bytes, expect);
    this.evict(path);
    return result;
  }
  async delete(path: string, expectRev?: string): Promise<void> {
    await this.inner.delete(path, expectRev);
    this.evict(path);
  }
  private evict(path: string): void {
    const hit = this.cache.get(path);
    if (hit) {
      this.totalBytes -= hit.bytes.byteLength;
      this.cache.delete(path);
    }
  }
}

/**
 * Orchestrates one sync: scan -> situation check -> plan -> guard ->
 * execute, with single-flight execution (PLAN.md 8.1). Every trigger only
 * ever calls requestSync.
 */
export class SyncService {
  private running = false;
  private pending = false;
  private resolving = false;
  private disposed = false;
  private loopPromise: Promise<void> | null = null;
  private declinedSignature: string | null = null;
  lastSyncAt: Date | null = null;
  lastOversized: string[] = [];
  lastDeferred: string[] = [];
  /** Paths blocked by name collisions in the last run (round 8). */
  lastBlocked: string[] = [];
  lastHaltKind: Situation["kind"] | null = null;

  constructor(private readonly deps: SyncServiceDeps) {}

  /** Stop this service for good (rebuild/disconnect): no new runs start,
   *  and the current loop drains without iterating again (review R5-M1). */
  dispose(): void {
    this.disposed = true;
  }

  /** Resolves when no sync loop and no halt resolution is in flight. */
  async whenIdle(): Promise<void> {
    await this.waitForIdle();
    if (this.resolutionPromise) await this.resolutionPromise;
    await this.waitForIdle();
  }

  private resolutionPromise: Promise<void> | null = null;
  private resolutionDone: (() => void) | null = null;

  private beginResolution(): boolean {
    if (this.resolving) return false;
    this.resolving = true;
    this.resolutionPromise = new Promise<void>((resolve) => {
      this.resolutionDone = resolve;
    });
    return true;
  }

  isResolving(): boolean {
    return this.resolving;
  }

  requestSync(reason: string): void {
    if (this.disposed) return;
    if (this.running || this.resolving) {
      this.pending = true;
      this.deps.logger.debug(`sync requested while busy (${reason}); coalesced`);
      return;
    }
    this.loopPromise = this.runLoop(reason);
    void this.loopPromise;
  }

  private async waitForIdle(): Promise<void> {
    if (this.loopPromise) await this.loopPromise;
  }

  private endResolution(acted: boolean, reason: string): void {
    this.resolving = false;
    this.resolutionDone?.();
    this.resolutionDone = null;
    this.resolutionPromise = null;
    if (acted) {
      this.requestSync(reason);
      return;
    }
    // A refused resolution starts no sync of its own: the halt notice
    // from the original halt is still the latest word (review R5-L2).
    // But triggers coalesced during the resolution must not be dropped
    // when the service is otherwise healthy (review R6-L1).
    if (this.pending && !this.lastHaltKind && !this.disposed) {
      this.requestSync(reason);
    }
  }

  /**
   * Live-state gate for the halt resolutions: refuse when the stored
   * vault id and the remote marker's id both exist and differ, or the
   * marker is unreadable. Checked against freshly read state — never
   * against a remembered halt — so a restart or a late halt cannot
   * bypass it (review R4-H1).
   */
  private async checkResolutionAllowed(): Promise<{
    allowed: boolean;
    stored: BaseStoreData | null;
    markerVaultId: string | null;
  }> {
    const stored = await this.deps.baseStore.load();
    const markerRead = await readMarker(this.deps.provider);
    const markerVaultId = markerRead?.marker.vaultId ?? null;
    if (markerVaultId === INVALID_MARKER_ID || markerVaultId === UNSUPPORTED_MARKER_ID) {
      return { allowed: false, stored, markerVaultId };
    }
    if (stored?.vaultId && markerVaultId && stored.vaultId !== markerVaultId) {
      return { allowed: false, stored, markerVaultId };
    }
    return { allowed: true, stored, markerVaultId };
  }

  /**
   * Layout halts (0.2.0 folder layout) must not be bypassed by the
   * halt resolutions: resetting the link while the vault's marker
   * sits under a different folder would clear this device's vault id
   * and start a second, divergent folder on the next sync (review
   * round 1, M3). The live layout is probed on every resolution,
   * never gated on the remembered halt — the flag is lost on
   * restart and never set while paused, and this class's own rule
   * (R4-H1) is that gates read live state (round 2, M-a). The
   * remembered halt is left untouched here; only a resolution that
   * actually acts clears it (L-c). Returns true when the resolution
   * must be refused.
   */
  private async layoutResolutionRefused(): Promise<boolean> {
    const provider = this.deps.provider;
    if (!provider.prepareLayout) return false;
    const stored = await this.deps.baseStore.load();
    const layout = await provider.prepareLayout(stored?.vaultId ?? null);
    if (layout.status === "halt") return true;
    if (layout.status === "migrated") {
      this.deps.logger.info("remote layout migrated into the vault's folder");
      this.deps.events.onLayoutMigrated?.();
    }
    return false;
  }

  /**
   * Halt resolution: forget the link state and start over safely. The
   * next sync runs as an initial integration, which never deletes.
   * Refused for a vault mismatch: resetting there would adopt a foreign
   * vault's folder and cross-contaminate both vaults (review NH2).
   */
  async resetLink(): Promise<boolean> {
    if (!this.beginResolution()) return false;
    let acted = false;
    try {
      await this.waitForIdle();
      if (await this.layoutResolutionRefused()) return false;
      const gate = await this.checkResolutionAllowed();
      if (!gate.allowed) return false;
      await this.deps.baseStore.clear();
      this.declinedSignature = null;
      this.lastHaltKind = null;
      acted = true;
      return true;
    } finally {
      this.endResolution(acted, "reset-link");
    }
  }

  /**
   * Halt resolution for a marker file that exists but is unreadable or
   * foreign: rewrite it as this vault's marker. Only available in exactly
   * that situation (review NL2).
   */
  async repairMarker(): Promise<boolean> {
    if (!this.beginResolution()) return false;
    let acted = false;
    try {
      await this.waitForIdle();
      const markerRead = await readMarker(this.deps.provider);
      if (!markerRead || markerRead.marker.vaultId !== INVALID_MARKER_ID) return false;
      const stored = await this.deps.baseStore.load();
      const vaultId = stored?.vaultId ?? crypto.randomUUID();
      await writeMarker(this.deps.provider, newMarker(vaultId), markerRead.rev);
      this.lastHaltKind = null;
      acted = true;
      return true;
    } finally {
      this.endResolution(acted, "repair-marker");
    }
  }

  /**
   * Halt resolution: "this device's current state is the truth." Rebuilds
   * the base from the current remote listing, so files missing locally
   * become planned deletions — which still have to pass the mass-deletion
   * guard before anything is executed. Files whose content differs get
   * NO base entry, so they resolve as conflicts (both versions kept),
   * never as silent overwrites of the other side's edits (review NH3).
   * Refused for a vault mismatch, like resetLink.
   */
  async trustLocalState(): Promise<boolean> {
    if (!this.beginResolution()) return false;
    let acted = false;
    try {
      await this.waitForIdle();
      if (await this.layoutResolutionRefused()) return false;
      const gate = await this.checkResolutionAllowed();
      if (!gate.allowed) return false;
      const provider = this.deps.provider;
      const base: BaseStoreData = gate.stored ?? emptyBase();
      if (this.deps.accountId) base.accountId = this.deps.accountId;
      if (gate.markerVaultId) {
        base.vaultId = gate.markerVaultId;
      } else {
        base.vaultId = base.vaultId ?? crypto.randomUUID();
        await writeMarker(provider, newMarker(base.vaultId));
      }
      const settings = this.deps.settings();
      const maxBytes = settings.maxFileSizeMb * 1024 * 1024;
      const remote = (await provider.listAll()).filter(
        (e) => !this.deps.local.isExcludedPath(e.path),
      );
      const scan = await this.deps.local.scan(emptyBase(), maxBytes);
      // Local lookup by the same key the triplet builder used: an exact
      // path match would miss case variants on Dropbox (review R4-M2).
      const caseInsensitive = provider.capabilities.caseInsensitivePaths;
      const keyOf = (p: string): string => (caseInsensitive ? pathKey(p) : normalizePath(p));
      const localByKey = new Map([...scan.files].map(([p, f]) => [keyOf(p), f]));
      const triplets = await buildTriplets({
        base: emptyBase(),
        local: new Map(),
        remote,
        blockedRemotePaths: new Set([
          ...remote.filter((e) => e.size > maxBytes).map((e) => e.path),
          // Under collided folders the entries are skipped below anyway;
          // blocking them here avoids downloading them for nothing.
          ...remote
            .filter((e) =>
              scan.collidedFolders.some((f) => {
                const fk = keyOf(f);
                const ek = keyOf(e.path);
                return ek === fk || ek.startsWith(`${fk}/`);
              }),
            )
            .map((e) => e.path),
        ]),
        caseInsensitive: provider.capabilities.caseInsensitivePaths,
        onHashError: (path, err) => {
          this.deps.logger.warn(
            `trust-local: remote file skipped (download failed): ${path}: ${String(err)}`,
          );
        },
        hashRemote: async (entry) => {
          const got = await provider.download(entry.path);
          return sha256Hex(await passthroughTransform.decode(got.bytes));
        },
      });
      // Paths blocked on the local side (oversized, collided) are absent
      // from scan.files; blessing them with the remote hash would break
      // the NH3 promise when they later start participating (round 8).
      const blockedLocalKeys = new Set(
        [...scan.oversized, ...scan.collided].map((p) => keyOf(p)),
      );
      const underCollidedFolder = (p: string): boolean =>
        scan.collidedFolders.some((f) => {
          const fk = keyOf(f);
          const pk = keyOf(p);
          return pk === fk || pk.startsWith(`${fk}/`);
        });
      base.entries = prototypeFreeEntries({});
      for (const t of triplets) {
        if (!t.remote || t.remote.size > maxBytes) continue;
        // A triplet blocked for this run (name collision, oversized,
        // or a failed hash download) must not be blessed with a base
        // entry: its recorded hash would be a placeholder nobody
        // computed (audit A-10).
        if (t.localBlocked) continue;
        if (blockedLocalKeys.has(keyOf(t.path)) || underCollidedFolder(t.path)) continue;
        const localFile = localByKey.get(keyOf(t.path));
        if (localFile && localFile.hash !== t.remote.hash) continue;
        base.entries[t.path] = { hash: t.remote.hash, rev: t.remote.rev, size: t.remote.size };
      }
      await this.deps.baseStore.save(base);
      this.declinedSignature = null;
      this.lastHaltKind = null;
      acted = true;
      return true;
    } finally {
      this.endResolution(acted, "trust-local");
    }
  }

  /**
   * The merged live buffer for one path across every leaf showing
   * it: the shared text when all leaves agree, undefined when any
   * leaf cannot expose a buffer or they disagree, null when the
   * file is not open at all. The executor consults this immediately
   * before overwriting or trashing a file (field-fix review M-1).
   */
  private mergedOpenBuffer(path: string): string | null | undefined {
    const caseInsensitive = this.deps.provider.capabilities.caseInsensitivePaths;
    const keyOf = (p: string): string =>
      caseInsensitive ? pathKey(p) : normalizePath(p);
    const target = keyOf(path);
    let seen = false;
    let result: string | undefined;
    for (const open of this.deps.openFiles()) {
      if (keyOf(open.path) !== target) continue;
      if (!seen) {
        seen = true;
        result = open.editorText;
      } else if (result === undefined || result !== open.editorText) {
        result = undefined;
      }
    }
    return seen ? result : null;
  }

  private async runLoop(reason: string): Promise<void> {
    this.running = true;
    try {
      do {
        this.pending = false;
        await this.runOnce(reason);
        // While a halt resolution is in progress (or this service is
        // disposed), do not iterate again: triggers coalesce into the
        // run the resolution itself requests when it finishes, so a
        // stream of edits cannot starve the resolution (review R4-M1).
      } while (this.pending && !this.resolving && !this.disposed);
    } finally {
      this.running = false;
    }
  }

  private async runOnce(reason: string, replanRound = 0): Promise<void> {
    if (this.disposed) return;
    const { logger, events } = this.deps;
    const settings = this.deps.settings();
    if (settings.pausedOnThisDevice) {
      events.onStatus("paused");
      return;
    }
    events.onStatus("syncing");
    logger.debug(`sync started (${reason})`);

    if (!this.deps.provider.capabilities.conditionalWrite) {
      // Without rev-checked writes the engine cannot honor I2; refuse
      // rather than silently degrading to last-writer-wins (PLAN 5.3).
      logger.error("sync refused: provider does not support conditional writes");
      events.onStatus("halted", "provider-no-conditional-write");
      return;
    }

    const provider = new RunCacheProvider(this.deps.provider);

    try {
      const stored = await this.deps.baseStore.load();
      const base: BaseStoreData = stored ?? emptyBase();
      // "Has state" means a sync against the CURRENT account has
      // happened. A base left by an account switch
      // (baseForAccountSwitch) keeps only the vault id — for the
      // mismatch check above, which runs regardless — and must take
      // an initial-* path, not halt as "remote missing" when the new
      // account's folder has no marker yet (review round 3).
      const hasState =
        stored !== null &&
        (Object.keys(stored.entries).length > 0 ||
          stored.cursor !== null ||
          stored.accountId != null);
      // Stamp the account this base is planned against (audit A-4).
      // A mismatch with a stored id cannot reach here: the rebuild
      // path clears a foreign base before the service is constructed.
      if (this.deps.accountId) base.accountId = this.deps.accountId;

      // Remote layout (0.2.0 folder layout): a provider that scopes
      // this vault into a folder of a shared storage root settles the
      // layout first — migrating the pre-folder layout when it is
      // provably this vault's, and halting rather than touching
      // another vault's content.
      if (provider.prepareLayout) {
        const layout = await provider.prepareLayout(base.vaultId);
        if (layout.status === "halt") {
          const situation: Situation =
            layout.reason === "renamed"
              ? {
                  kind: "halt-layout-renamed",
                  foundFolder: layout.foundFolder ?? "",
                }
              : layout.reason === "blocked"
                ? { kind: "halt-layout-blocked" }
                : { kind: "halt-layout-foreign-root" };
          this.lastHaltKind = situation.kind;
          events.onStatus("halted", situation.kind);
          events.onHalt(situation);
          return;
        }
        if (layout.status === "migrated") {
          logger.info("remote layout migrated into the vault's folder");
          events.onLayoutMigrated?.();
        }
      }

      const maxBytes = settings.maxFileSizeMb * 1024 * 1024;
      const scan = await this.deps.local.scan(base, maxBytes);
      this.lastOversized = scan.oversized;
      this.lastBlocked = [...scan.collided];
      if (scan.collided.length > 0) {
        logger.warn(
          `blocked by name collisions (rename one of each pair): ${scan.collided.join(", ")}`,
        );
      }

      const markerRead = await readMarker(provider);
      const remoteAll = await provider.listAll();
      // The same exclusions as the local scan apply to the remote side:
      // config files and OS junk in the remote folder are not vault
      // content and must never be downloaded or deleted (review N1).
      const remote = remoteAll.filter((e) => !this.deps.local.isExcludedPath(e.path));

      const situation = assessSituation({
        hasState,
        stateFileCount: Object.keys(base.entries).length,
        localCount: scan.files.size,
        remoteCount: remote.length,
        markerVaultId: markerRead?.marker.vaultId ?? null,
        expectedVaultId: base.vaultId,
      });
      logger.debug(`situation: ${situation.kind}`);

      if (situation.kind.startsWith("halt")) {
        this.lastHaltKind = situation.kind;
        events.onStatus("halted", situation.kind);
        events.onHalt(situation);
        return;
      }
      this.lastHaltKind = null;

      // Settle the vault identity in every non-halt situation: adopt the
      // marker's id when a marker exists, otherwise create the marker.
      // Without this, a first run that saves a base but no marker makes
      // every later sync halt as "remote missing" (review N2/N13).
      let mode: PlanMode = "normal";
      if (situation.kind === "initial-integration") mode = "initial-integration";
      if (markerRead) {
        base.vaultId = markerRead.marker.vaultId;
      } else {
        base.vaultId = base.vaultId ?? crypto.randomUUID();
        await writeMarker(provider, newMarker(base.vaultId));
      }

      // Remote-only files under a collided folder are blocked too:
      // downloading one would drop it into an arbitrary twin folder
      // (review R7-L1). Compared with the same key the triplet builder
      // uses, so casing cannot slip past on Dropbox.
      const keyOfPath = (p: string): string =>
        provider.capabilities.caseInsensitivePaths ? pathKey(p) : normalizePath(p);
      const remoteBlockedByCollision = remote
        .filter((e) =>
          scan.collidedFolders.some((f) => {
            const eKey = keyOfPath(e.path);
            const fKey = keyOfPath(f);
            return eKey === fKey || eKey.startsWith(`${fKey}/`);
          }),
        )
        .map((e) => e.path);
      this.lastBlocked = [];
      {
        const seen = new Set<string>();
        for (const p of [...scan.collided, ...remoteBlockedByCollision]) {
          const key = keyOfPath(p);
          if (seen.has(key)) continue;
          seen.add(key);
          this.lastBlocked.push(p);
        }
      }

      const hashFailures: string[] = [];
      const triplets = await buildTriplets({
        base,
        local: scan.files,
        remote,
        blockedLocalPaths: new Set([...scan.oversized, ...scan.collided]),
        blockedRemotePaths: new Set([
          ...remote.filter((e) => e.size > maxBytes).map((e) => e.path),
          ...remoteBlockedByCollision,
        ]),
        caseInsensitive: provider.capabilities.caseInsensitivePaths,
        hashRemote: async (entry) => {
          const got = await provider.download(entry.path);
          return sha256Hex(await passthroughTransform.decode(got.bytes));
        },
        onHashError: (path, err) => {
          // One undownloadable file blocks only itself (audit A-10);
          // surface it with the other blocked paths.
          hashFailures.push(path);
          logger.warn(`remote file blocked for this run (download failed): ${path}: ${String(err)}`);
        },
      });
      if (hashFailures.length > 0) {
        const seen = new Set(this.lastBlocked.map((p) => keyOfPath(p)));
        for (const p of hashFailures) {
          if (seen.has(keyOfPath(p))) continue;
          seen.add(keyOfPath(p));
          this.lastBlocked.push(p);
        }
      }

      const planned = planWithGuards(
        triplets,
        mode,
        { localTotal: scan.files.size, remoteTotal: remote.length },
        { count: settings.massDeletionCount, ratio: settings.massDeletionRatio },
      );
      let ops = planned.ops;

      // Never write into a file whose editor holds unsaved changes
      // (PLAN.md 8.3); those ops are deferred to a later sync. An open
      // file whose buffer still matches the disk content the planner
      // saw is safe to write: the view reloads it, exactly as it does
      // for an edit made outside the app. Deferring every open file
      // would defer pulls forever on mobile, where the note being
      // read is always open (field report, 2026-12-02).
      const caseInsensitive = provider.capabilities.caseInsensitivePaths;
      const keyOfOpen = (p: string): string =>
        caseInsensitive ? pathKey(p) : normalizePath(p);
      // One verdict per path: a path counts as untouched only when
      // every leaf showing it exposes the same buffer text. A leaf
      // without a readable buffer (canvas, PDF, ...) keeps the path
      // deferred, as before.
      const openByKey = new Map<string, string | undefined>();
      for (const open of this.deps.openFiles()) {
        const key = keyOfOpen(open.path);
        if (!openByKey.has(key)) {
          openByKey.set(key, open.editorText);
        } else {
          const prev = openByKey.get(key);
          if (prev === undefined || prev !== open.editorText) {
            openByKey.set(key, undefined);
          }
        }
      }
      this.lastDeferred = [];
      if (openByKey.size > 0) {
        const deferredTypes = new Set(["download", "merge", "conflict", "delete-local"]);
        // Only paths a pull-type op would actually write need a
        // verdict. For those, compare the buffer with the disk as
        // text (BOM and line endings folded): a CRLF or BOM file
        // whose buffer is untouched is clean, not edited (review
        // L-1). The executor re-checks the live buffer immediately
        // before writing (review M-1); this verdict only keeps an
        // op out of the plan when the answer is already known.
        const candidateKeys = new Set(
          ops
            .filter((op) => deferredTypes.has(op.type))
            .map((op) => keyOfOpen(op.path)),
        );
        const cleanOpenKeys = new Set<string>();
        for (const [key, text] of openByKey) {
          if (text === undefined || !candidateKeys.has(key)) continue;
          const triplet = triplets.find((t) => keyOfOpen(t.path) === key);
          if (!triplet?.local) continue;
          const disk = await this.deps.local.read(triplet.path);
          if (disk === null) continue;
          if (normalizeEditorText(text) === normalizeEditorText(fromUtf8(disk))) {
            cleanOpenKeys.add(key);
          }
        }
        ops = ops.filter((op) => {
          const key = keyOfOpen(op.path);
          if (openByKey.has(key) && !cleanOpenKeys.has(key) && deferredTypes.has(op.type)) {
            this.lastDeferred.push(op.path);
            return false;
          }
          return true;
        });
      }

      // A disposed service (rebuilt/disconnected mid-run) must not
      // prompt or execute: the new service owns the vault now (R6-M1).
      if (this.disposed) return;

      if (planned.safety.requiresConfirmation) {
        // Declining once must not re-prompt on every trigger for the
        // identical plan (review N24).
        const signature =
          ops.map((o) => `${o.type}:${o.path}`).join("|") +
          `#${scan.files.size}/${remote.length}`;
        if (signature === this.declinedSignature) {
          logger.debug("guard prompt suppressed: identical declined plan");
          events.onStatus("idle", "cancelled");
          return;
        }
        const approved = await events.onMassDeletionConfirm(planned.safety, ops);
        if (!approved) {
          this.declinedSignature = signature;
          logger.info("sync cancelled at a safety guard");
          events.onStatus("idle", "cancelled");
          return;
        }
        this.declinedSignature = null;
      }

      if (this.disposed) return;

      const report: ExecutionReport = await executePlan(ops, triplets, {
        provider,
        local: this.deps.local,
        transform: passthroughTransform,
        base,
        commitBase: async (b) => {
          // A disposed service must not keep writing the base: the
          // new service owns the store now (audit A-6). The op itself
          // is durable remotely; the next plan converges from the
          // older base safely.
          if (!this.disposed) await this.deps.baseStore.save(b);
        },
        shouldStop: () => this.disposed,
        readOpenBuffer: (path) => this.mergedOpenBuffer(path),
        versions: this.deps.versions,
        mergeText: mergeMarkdown,
        deviceName: this.deps.deviceName,
        now: () => new Date(),
        logger,
        mergeBaseCacheLimit: MERGE_BASE_CACHE_LIMIT,
        localStat: async (path) => this.deps.local.statOf(path),
      });

      // When disposed mid-execution, leave the final save to the new
      // service: this run's store snapshot may be stale (review R6-M1).
      if (!this.disposed) {
        await this.deps.baseStore.save(base);
        this.lastSyncAt = new Date();
      }
      logger.info(
        `sync done: ${report.applied.length} applied, ${report.failed.length} failed, ${this.lastDeferred.length} deferred`,
      );
      events.onStatus(
        "idle",
        this.lastBlocked.length > 0
          ? `${this.lastBlocked.length} blocked`
          : undefined,
      );

      if (report.needsReplan && replanRound < MAX_REPLAN_ROUNDS && !this.resolving && !this.disposed) {
        logger.debug(`replanning (round ${replanRound + 1})`);
        await this.runOnce("replan", replanRound + 1);
      }
    } catch (err) {
      if (err instanceof ProviderError && err.code === "auth") {
        events.onStatus("auth-required");
        logger.warn("sync stopped: authentication required");
        return;
      }
      events.onStatus("error", err instanceof Error ? err.message : String(err));
      logger.error(`sync failed: ${String(err)}`);
    }
  }
}
