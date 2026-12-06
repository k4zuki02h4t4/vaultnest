import {
  executePlan,
  type ExecutionReport,
  type LocalAdapter,
  type VersionSink,
} from "../engine/executor";
import {
  assessSituation,
  INVALID_MARKER_ID,
  UNSUPPORTED_MARKER_ID,
  type Situation,
} from "../engine/guard";
import { sha256Hex } from "../engine/hash";
import { normalizePath, pathKey } from "../engine/paths";
import { planWithGuards, type PlanSafety } from "../engine/pipeline";
import { buildTriplets } from "../engine/session";
import type { Operation, PlanMode } from "../engine/types";
import type { Logger } from "../log/log";
import { mergeMarkdown } from "../merge/merge3";
import {
  clampRetryMs,
  ProviderError,
  type ChangeBatch,
  type LayoutOutcome,
  type ProviderCapabilities,
  type RemoteEntry,
  type ShareLinks,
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
import type { RenameJournal } from "../engine/move";
import type { DeleteWitnessLog } from "../engine/witness";
import type { PresentFile } from "../engine/types";
import {
  isShareTarget,
  SharePhase,
  type ShareInspection,
  type SharePhaseResult,
  type SharePropsChange,
  type WriteOutcome,
} from "../share/phase";
import { approvalKey, type ShareDecision } from "../share/plan";
import type { YamlParser } from "../share/props";
import {
  DEFAULT_SHARING_MARKER,
  newMarker,
  pauseGeneration,
  readMarker,
  updateMarkerSharing,
  writeMarker,
  type PendingSharingMarker,
  type SharingMarker,
} from "./marker";
import type { ObsidianLocalAdapter } from "./obsidian-local";
import { clearSharingDeviceState, MAX_NOTIFIED, type VaultNestSettings } from "./settings";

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

/** One file currently open in a workspace leaf. dirty is true when
 *  the view may hold edits autosave has not flushed yet (the
 *  tracker's event-based verdict, or a view whose state cannot be
 *  inspected). flushable is true when sync can make the view save
 *  on demand — text views can; a canvas cannot. Only a dirty AND
 *  unflushable file is deferred at plan time; a dirty but flushable
 *  one is saved by the executor and then merged like any other
 *  local edit (field fix F-3, discussion round 1). */
export interface OpenFileState {
  path: string;
  dirty: boolean;
  flushable: boolean;
  /** The view's type ("markdown", "canvas", ...), for explaining
   *  a deferral to the user (0.3.1). */
  viewType?: string;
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
  /** Wall clock in ms for the self-delete marks' expiry; tests inject it. */
  nowMs?: () => number;
  /**
   * Timer seam for the bound on the base-keys read (the app passes window
   * timers). Required: the bound must not depend on the caller remembering it.
   */
  timers: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  /**
   * Plugin-level arrival-order queue for witness-log events, shared across
   * service rebuilds and with the plugin's own create handler (SEC-11).
   * Defaults to a queue private to this service.
   */
  witnessQueue?: (task: () => Promise<void>) => Promise<void>;
  settings: () => VaultNestSettings;
  events: SyncServiceEvents;
  logger: Logger;
  deviceName: string;
  /** Files open in any editor leaf (PLAN.md 8.3). One entry per leaf:
   *  the same path may appear more than once. */
  openFiles: () => OpenFileState[];
  /**
   * Prune the open-file tracker's state against the current leaf
   * set. Called once per fresh run (never on replan rounds), so
   * the tracker's absence grace is counted in runs, not in
   * snapshots (review SEN-17, SEN-28).
   */
  pruneOpenFiles?: () => void;
  /**
   * Flush the open views of a path: ask each text view to save, so
   * its edits land on disk and join the merge as local content.
   * Returns false when an unflushable view (canvas) holds the file.
   */
  flushOpenFile: (path: string) => Promise<boolean>;
  /**
   * The reason the last flush of a path was refused, when the
   * production flushOpenFile recorded one: "view:<type>",
   * "save-failed", or "leafless-editor" (0.3.1).
   */
  flushBlockReason?: (path: string) => string | undefined;
  /**
   * Tell the user why a file's sync is waiting (0.3.1). The status
   * bar only counts deferrals; without a reason, a stuck file is
   * undiagnosable from outside. Implementations dedupe.
   */
  noteDeferral?: (path: string, reason: string) => void;
  /**
   * Obsidian rename events, for carrying renames to the remote as
   * moves (review/MOVE-SPEC.md 3.3). Owned by the plugin so it
   * survives service rebuilds. Optional: hash pairing still works.
   */
  renameJournal?: RenameJournal;
  /**
   * Persistent log of deletions the plugin saw happen in this vault
   * (witness.ts). Owned by the plugin so it survives service rebuilds.
   * Absent: every deletion is unwitnessed (the guard's fail-safe
   * default).
   */
  witness?: DeleteWitnessLog;
  /** The app side of note sharing (SHARE-SPEC). Absent: no share phase. */
  share?: ShareHost;
}

/** Aggregated share notices (SHARE-SPEC 12.3). Never carries URLs. */
export type ShareNotice =
  | { type: "created" | "revoked" | "unpublished" | "adopted-published"; paths: string[] }
  | { type: "unresolved"; paths: string[] }
  | { type: "invalid"; path: string; reason: string }
  | { type: "non-public"; path: string }
  | { type: "failing"; path: string }
  | { type: "pending"; kind: "create" | "destructive"; count: number }
  | { type: "missing-scope" }
  | { type: "marker-lost" }
  /**
   * A pending "resume" was not applied: the vault's current pause is not
   * the one the user resumed (paused again since, or not recorded).
   */
  | { type: "pause-kept" };

/**
 * Outcome of "revoke all" (12.3). "incomplete": the pause is written but
 * not every receipt link was revoked (listing failed, missing scope,
 * auth, rate limit, stop, or per-link failures). The device keeps its
 * share state so later runs retry; the caller must not treat it as
 * done (e.g. must not drop the token). `remaining` is null when the
 * count is unknown.
 */
export type RevokeAllResult =
  | { status: "done"; revoked: number; deferred: number }
  | { status: "incomplete"; revoked: number; remaining: number | null; reason: string }
  | { status: "marker-failed" | "busy" | "unavailable" };

export interface ShareHost {
  /** Obsidian's YAML parser (parseYaml) in the app. */
  parseYaml: YamlParser;
  /** Write sharelink / publish through processFrontMatter (SHARE-SPEC 4.2). */
  writeProps(path: string, change: SharePropsChange): Promise<WriteOutcome>;
  notify(notice: ShareNotice): void;
  /** Persist the (mutated) settings object. */
  saveSettings(): Promise<void>;
  /** Encryption excludes sharing (SHARE-SPEC 10.3). */
  encryptionEnabled?(): boolean;
}

/** What one finished run leaves for the share phase. */
interface RunState {
  remote: RemoteEntry[];
  scanFiles: ReadonlyMap<string, PresentFile>;
  applied: Operation[];
  markerSharing: SharingMarker | null;
}

export type ShareBatchKind = "create" | "destructive";

/** A log-safe error label: the provider code or the error's class, never a body or URL. */
function errName(err: unknown): string {
  if (err instanceof ProviderError) return err.code;
  return err instanceof Error ? err.name : "error";
}

/** Periodic inventory interval for the share phase (SHARE-SPEC 6.1). */
const SHARE_INVENTORY_MS = 10 * 60 * 1000;
/** Consecutive failures before a "keeps failing" notice (12.3). */
const SHARE_FAILING_AFTER = 3;

const MAX_REPLAN_ROUNDS = 3;
/** How long a trash the executor announced may wait for its delete event. */
const SELF_DELETE_TTL_MS = 60 * 1000;
/** Expired marks are swept at most this often (a mass trash marks N paths). */
const SELF_DELETE_SWEEP_MS = 10 * 1000;
/** Bound on the base-keys read a witness event waits for. */
const BASE_KEYS_TIMEOUT_MS = 5000;
const MERGE_BASE_CACHE_LIMIT = 1024 * 1024;
const RUN_CACHE_FILE_LIMIT = 10 * 1024 * 1024;
const RUN_CACHE_TOTAL_LIMIT = 50 * 1024 * 1024;

/**
 * Per-run download cache: files downloaded once to be hashed during
 * triplet building are the same files the executor then downloads for
 * download/merge operations (review N23). Uploads and deletes invalidate
 * their entry. Bounded so a large vault cannot exhaust mobile memory.
 */
export class RunCacheProvider implements SyncProvider {
  private cache = new Map<string, { rev?: string; bytes: Uint8Array }>();
  private totalBytes = 0;

  constructor(private readonly inner: SyncProvider) {}

  get id(): string {
    return this.inner.id;
  }
  get capabilities(): ProviderCapabilities {
    return this.inner.capabilities;
  }
  prepareLayout(
    expectedVaultId: string | null,
    shouldStop?: () => boolean,
  ): Promise<LayoutOutcome> {
    // Layout work must reach the real provider; a provider without it
    // is trivially ready.
    if (this.inner.prepareLayout) return this.inner.prepareLayout(expectedVaultId, shouldStop);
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
  get move(): ((from: string, to: string) => Promise<{ rev?: string }>) | undefined {
    const inner = this.inner;
    if (!inner.move) return undefined;
    return async (from, to) => {
      const result = await inner.move!(from, to);
      this.evict(from);
      this.evict(to);
      return result;
    };
  }
  /** Share links pass straight through (SHARE-SPEC 8). */
  get sharing(): ShareLinks | undefined {
    return this.inner.sharing;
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

  // ---- move / share bookkeeping ----
  /** Set at the end of a clean round; null when the run did not finish. */
  private runState: RunState | null = null;
  /** Ops planned across the rounds of the current run. */
  private runPlanned: Operation[] = [];
  /**
   * Some round of the current run hit an auth error, including one the
   * executor recorded as a failed op without stopping the run. Such a
   * run skips the share phase (SHARE-SPEC 6.1).
   */
  private runAuthFailed = false;
  private sharePhase: SharePhase | null = null;
  private lastSharePhaseAt = 0;
  private shareCarryOver = false;
  private forceSharePhase = false;
  private shareRetryTimer: number | null = null;
  /** The marker's "sharing" object vanished (an older device rewrote it). */
  sharingMarkerLost = false;
  /** Guard-stopped batches awaiting approval (SHARE-SPEC 6.5). */
  readonly pendingShareBatches = new Map<ShareBatchKind, ShareDecision[]>();
  private notifiedBatchSignatures = new Map<ShareBatchKind, string>();
  /** Dedupe of "same state, no repeat" notices (12.3). */
  private shareNoticeKeys = new Set<string>();
  private shareFailureCounts = new Map<string, number>();

  /**
   * The latest base this service loaded (the executor's working copy,
   * mutated as ops settle). Delete events are matched against it, so
   * "known to the plugin" means "present in the base". Null until the
   * first run.
   */
  private knownBase: BaseStoreData | null = null;
  /**
   * Entry paths read from the stored base while knownBase is still null
   * (startup, after a rebuild); undefined = not read yet, null = there
   * is no base. Read once, through the keys-only path so the shared
   * store's diff snapshot is untouched.
   */
  private storedKeys: ReadonlySet<string> | null | undefined = undefined;
  private storedKeysLoad: Promise<ReadonlySet<string> | null> | null = null;
  /** The pending keys read already timed out once: later events skip waiting on it. */
  private storedKeysStalled = false;
  /**
   * Witness-log events in arrival order (SEC-1): a delete waits on the
   * base read, and a create or a post-run consume that arrives meanwhile
   * must not overtake it.
   */
  private witnessEvents: Promise<void> = Promise.resolve();
  /**
   * Paths the executor is trashing itself, with an expiry. The vault
   * "delete" event such a trash causes is the sync's own doing, not a
   * user deletion, and must not become a witness (PER-3). Marked before
   * the trash call and consumed by the event, whenever it arrives; an
   * event that never comes expires.
   */
  private readonly selfDeletes = new Map<string, number>();
  private lastSelfDeleteSweep = 0;
  /**
   * Signature of the guard-confirmed plan whose delete-local ops failed
   * (typically: the safety copy cannot be saved). The same plan is not
   * confirmed again every round; the deletions still need their copy.
   */
  private approvedFailingSignature: string | null = null;

  constructor(private readonly deps: SyncServiceDeps) {}

  private enqueueWitness(task: () => Promise<void>): Promise<void> {
    if (this.deps.witnessQueue) return this.deps.witnessQueue(task);
    const run = this.witnessEvents.then(task);
    this.witnessEvents = run.catch(() => undefined);
    return run;
  }

  private clockMs(): number {
    return (this.deps.nowMs ?? Date.now)();
  }

  private markSelfDelete(path: string): void {
    const now = this.clockMs();
    // Throttled: a sweep per mark made a mass trash O(n^2). takeSelfDelete
    // checks the expiry itself, so a lingering expired mark is harmless.
    if (now - this.lastSelfDeleteSweep >= SELF_DELETE_SWEEP_MS) {
      this.lastSelfDeleteSweep = now;
      for (const [key, expires] of this.selfDeletes) {
        if (expires <= now) this.selfDeletes.delete(key);
      }
    }
    this.selfDeletes.set(normalizePath(path), now + SELF_DELETE_TTL_MS);
  }

  /** True (and the mark is spent) when this delete event is our own trash. */
  private takeSelfDelete(path: string): boolean {
    const key = normalizePath(path);
    const expires = this.selfDeletes.get(key);
    if (expires === undefined) return false;
    this.selfDeletes.delete(key);
    return expires > this.clockMs();
  }

  /** Executor-facing adapter: announces each trash so its echo is not witnessed. */
  private selfAwareLocal(): LocalAdapter {
    const local = this.deps.local;
    return {
      read: (p) => local.read(p),
      write: (p, bytes) => local.write(p, bytes),
      exists: (p) => local.exists(p),
      trash: async (p) => {
        this.markSelfDelete(p);
        try {
          await local.trash(p);
        } catch (err) {
          this.selfDeletes.delete(normalizePath(p));
          throw err;
        }
      },
    };
  }

  private loadStoredKeys(): Promise<ReadonlySet<string> | null> {
    this.storedKeysLoad ??= (async () => {
      const store = this.deps.baseStore;
      let keys: ReadonlySet<string> | null;
      if (store.loadKeys) keys = await store.loadKeys();
      else {
        const stored = await store.load();
        keys = stored ? new Set(Object.keys(stored.entries)) : null;
      }
      // Once knownBase has taken over the cached set would only pin memory.
      if (!this.knownBase) this.storedKeys = keys;
      return keys;
    })().finally(() => {
      this.storedKeysLoad = null;
      this.storedKeysStalled = false;
    });
    return this.storedKeysLoad;
  }

  /** The keys read, or undefined when it did not answer in time. */
  private boundedKeysLoad(): Promise<ReadonlySet<string> | null | undefined> {
    const load = this.loadStoredKeys();
    const timers = this.deps.timers;
    return new Promise((resolve, reject) => {
      const timer = timers.set(() => {
        this.storedKeysStalled = true;
        this.deps.logger.warn("base keys read did not answer in time; delete treated as unwitnessed");
        resolve(undefined);
      }, BASE_KEYS_TIMEOUT_MS);
      load.then(
        (v) => {
          timers.clear(timer);
          resolve(v);
        },
        (err: unknown) => {
          timers.clear(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  /** Which paths the plugin knows from the base; null when unknown. */
  private async baseView(): Promise<{ has: (p: string) => boolean; keys: () => Iterable<string> } | null> {
    if (this.knownBase) {
      const entries = this.knownBase.entries;
      return { has: (p) => Object.hasOwn(entries, p), keys: () => Object.keys(entries) };
    }
    let keys: ReadonlySet<string> | null | undefined = this.storedKeys;
    if (keys === undefined) {
      // The keys read has no timeout of its own, and the witness queue
      // sits in front of a sync run's consume: a stuck read must make the
      // event "unwitnessed", not stall the run.
      if (this.storedKeysStalled) return null;
      keys = await this.boundedKeysLoad();
      if (keys === undefined) return null;
    }
    return keys ? { has: (p) => keys.has(p), keys: () => keys } : null;
  }

  /**
   * An Obsidian "delete" event. Recorded as a witnessed deletion only
   * for files with a base entry; an unknown path, or an unreadable
   * base, records nothing (unwitnessed: the confirmation side). A
   * deleted folder is witnessed for every base file under it, in one
   * pass and one record. The sync's own trashes are not recorded.
   */
  noteLocalDelete(path: string, isFolder: boolean): Promise<void> {
    const witness = this.deps.witness;
    if (!witness || this.disposed) return Promise.resolve();
    if (!isFolder && this.takeSelfDelete(path)) return Promise.resolve();
    return this.enqueueWitness(async () => {
      try {
        if (this.disposed) return;
        const view = await this.baseView();
        if (!view) return;
        if (!isFolder) {
          await witness.record(path, view.has(path));
          return;
        }
        const prefix = `${path}/`;
        const hits: string[] = [];
        for (const known of view.keys()) {
          if (known.startsWith(prefix)) hits.push(known);
        }
        await witness.recordMany(hits);
      } catch (err) {
        this.deps.logger.warn(`delete event not recorded: ${String(err)}`);
      }
    });
  }

  /** An Obsidian "create" event: the file is back, so a pending witnessed deletion is moot. */
  noteLocalCreate(path: string): Promise<void> {
    const witness = this.deps.witness;
    if (!witness) return Promise.resolve();
    return this.enqueueWitness(async () => {
      try {
        await witness.forget(path);
      } catch (err) {
        this.deps.logger.warn(`create event not applied to the witness log: ${String(err)}`);
      }
    });
  }

  /** Stop this service for good (rebuild/disconnect): no new runs start,
   *  and the current loop drains without iterating again (review R5-M1). */
  dispose(): void {
    this.disposed = true;
    this.signalDisposed();
    if (this.shareRetryTimer !== null) {
      window.clearTimeout(this.shareRetryTimer);
      this.shareRetryTimer = null;
    }
  }

  /** Resolves when no sync loop and no halt resolution is in flight. */
  async whenIdle(): Promise<void> {
    await this.waitForIdle();
    if (this.resolutionPromise) await this.resolutionPromise;
    await this.waitForIdle();
  }

  /**
   * Resolves when the run loop has exited and no halt resolution is in
   * progress, or when this service is disposed. Unlike whenIdle() it
   * follows a run that a resolution starts when it ends, so a caller that
   * asked for a run is told when everything that run set off is over.
   */
  async whenRunSettled(): Promise<void> {
    // Every wait races the dispose signal, so a run stuck on a provider
    // call that never returns cannot hold the caller past a disconnect or
    // rebuild. A rejected run is not this method's concern: it never throws.
    try {
      while (!this.disposed) {
        if (this.running && this.loopPromise) {
          await Promise.race([this.loopPromise, this.disposedSignal]);
        } else if (this.resolving && this.resolutionPromise) {
          await Promise.race([this.resolutionPromise, this.disposedSignal]);
        } else {
          return;
        }
      }
    } catch {
      // Settled is settled, however the run ended.
    }
  }

  /** Resolves when dispose() is called. Never rejects. */
  private signalDisposed!: () => void;
  private readonly disposedSignal = new Promise<void>((resolve) => {
    this.signalDisposed = resolve;
  });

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
   * The executor's preparation before reading, overwriting or
   * trashing a file (field-fix review M-1): have any open view of
   * the path save, unconditionally. The dirty verdict must not gate
   * this — views that never fire editor-change (Kanban and other
   * TextFileView subclasses) look permanently clean to the tracker,
   * and a no-op save emits no event to clear a stuck verdict
   * (review SEN-13, SEN-14). Whether the flush changed anything is
   * judged afterwards by the executor's disk comparison, which is
   * the real gate.
   */
  private async prepareOpenFile(path: string): Promise<boolean> {
    return this.deps.flushOpenFile(path);
  }

  private async runLoop(reason: string): Promise<void> {
    this.running = true;
    try {
      do {
        this.pending = false;
        const mark = this.deps.renameJournal?.mark() ?? 0;
        this.runPlanned = [];
        this.runAuthFailed = false;
        await this.runOnce(reason);
        const state = this.runState;
        if (state && !this.disposed && !this.runAuthFailed) {
          this.deps.renameJournal?.prune(mark, this.runPlanned);
          // The share phase runs inside the single flight, after the
          // executor, only for runs that finished cleanly (no halt,
          // auth error, or stop: SHARE-SPEC 6.1). Its failures never
          // change the sync's outcome.
          try {
            await this.maybeRunSharePhase(state);
          } catch (err) {
            this.deps.logger.warn(
              `share phase failed: ${err instanceof ProviderError ? err.code : err instanceof Error ? err.name : "error"}`,
            );
          }
        }
        // While a halt resolution is in progress (or this service is
        // disposed), do not iterate again: triggers coalesce into the
        // run the resolution itself requests when it finishes, so a
        // stream of edits cannot starve the resolution (review R4-M1).
      } while (this.pending && !this.resolving && !this.disposed);
    } finally {
      this.running = false;
    }
  }

  // ---- note sharing (SHARE-SPEC chapter 6) ----

  private keyOfPath(p: string): string {
    return this.deps.provider.capabilities.caseInsensitivePaths ? pathKey(p) : normalizePath(p);
  }

  private shareLinks(): ShareLinks | null {
    return this.deps.share ? (this.deps.provider.sharing ?? null) : null;
  }

  private getSharePhase(sharing: ShareLinks): SharePhase {
    if (!this.sharePhase) {
      const host = this.deps.share!;
      this.sharePhase = new SharePhase({
        sharing,
        caseInsensitive: this.deps.provider.capabilities.caseInsensitivePaths,
        readLocal: (p) => this.deps.local.read(p),
        fileExists: async (p) => (await this.freshRev(p)) !== undefined,
        writeProps: (p, change) => host.writeProps(p, change),
        flushNote: (p) => this.deps.flushOpenFile(p),
        parseYaml: host.parseYaml,
        logger: this.deps.logger,
        now: () => new Date(),
      });
    }
    return this.sharePhase;
  }

  private async freshRev(path: string): Promise<string | undefined> {
    const provider = this.deps.provider;
    if (provider.getRev) return provider.getRev(path);
    try {
      return (await provider.download(path)).rev ?? "";
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") return undefined;
      throw err;
    }
  }

  /** The provider offers share links and the app wired sharing in. */
  hasSharing(): boolean {
    return this.shareLinks() !== null;
  }

  /** Encryption excludes sharing; the settings screen says why (10.3). */
  shareBlockedByEncryption(): boolean {
    return this.deps.share?.encryptionEnabled?.() ?? false;
  }

  /** Whether this device may run the share phase at all (6.1). */
  shareGateOpen(): boolean {
    const s = this.deps.settings();
    return (
      this.shareLinks() !== null &&
      s.sharingEnabled &&
      s.sharingConfirmed &&
      !s.sharingScopeBlocked &&
      !this.deps.share?.encryptionEnabled?.()
    );
  }

  /** Local notes and remote existence after the run (6.2 steps 2-3). */
  private shareInputsFrom(state: RunState): {
    notes: { path: string; hash?: string }[];
    remoteKeys: Set<string>;
  } {
    const touched = new Set<string>();
    const local = new Map<string, string | undefined>();
    for (const [p, f] of state.scanFiles) local.set(p, f.hash);
    const remoteKeys = new Set(state.remote.map((e) => this.keyOfPath(e.path)));
    for (const op of state.applied) {
      touched.add(op.path);
      switch (op.type) {
        case "download":
          local.set(op.path, undefined);
          remoteKeys.add(this.keyOfPath(op.path));
          break;
        case "delete-local":
          local.delete(op.path);
          remoteKeys.delete(this.keyOfPath(op.path));
          break;
        case "delete-remote":
          remoteKeys.delete(this.keyOfPath(op.path));
          break;
        case "move-remote":
          remoteKeys.delete(this.keyOfPath(op.from));
          remoteKeys.add(this.keyOfPath(op.path));
          break;
        case "upload-new":
        case "upload-update":
        case "merge":
        case "conflict":
          remoteKeys.add(this.keyOfPath(op.path));
          break;
        default:
          break;
      }
    }
    const notes: { path: string; hash?: string }[] = [];
    for (const [p, hash] of local) {
      if (!isShareTarget(p)) continue;
      notes.push(touched.has(p) || hash === undefined ? { path: p } : { path: p, hash });
    }
    return { notes, remoteKeys };
  }

  private async maybeRunSharePhase(state: RunState): Promise<void> {
    const host = this.deps.share;
    const sharing = this.shareLinks();
    if (!host || !sharing || !this.shareGateOpen()) return;
    const s = this.deps.settings();

    // A marker change saved while offline goes first, against the
    // latest marker; while it is pending the phase does not run (12.1).
    if (s.sharingPendingMarker) {
      try {
        const pending = s.sharingPendingMarker;
        // Applied as a stale change: a pending resume lowers only the
        // pause it was made for (same generation); a pause raised since
        // ("revoke all" on any device) is kept (12.1, 12.3).
        const written = await updateMarkerSharing(this.deps.provider, {}, pending);
        s.sharingPendingMarker = null;
        s.sharingLastSeen = written;
        state.markerSharing = written;
        await host.saveSettings();
        if (pending.paused === false && written.paused) host.notify({ type: "pause-kept" });
      } catch (err) {
        this.deps.logger.debug(`pending sharing marker change not applied yet (${errName(err)})`);
        return;
      }
    }

    // A sharing object that was there before and is gone now means an
    // older device rewrote the marker: stop and say so (12.1).
    if (s.sharingLastSeen && !state.markerSharing) {
      this.sharingMarkerLost = true;
      this.noticeOnce("marker-lost", { type: "marker-lost" });
      return;
    }
    this.sharingMarkerLost = false;
    this.shareNoticeKeys.delete("marker-lost");
    if (
      state.markerSharing &&
      (s.sharingLastSeen?.triggerKey !== state.markerSharing.triggerKey ||
        !s.sharingLastSeen ||
        pauseGeneration(s.sharingLastSeen) !== pauseGeneration(state.markerSharing))
    ) {
      s.sharingLastSeen = { ...state.markerSharing };
      await host.saveSettings();
    }
    const marker = state.markerSharing ?? DEFAULT_SHARING_MARKER;

    const mdTouched = this.runPlanned.some(
      (op) =>
        op.type !== "converge" &&
        op.type !== "drop-base" &&
        (isShareTarget(op.path) || (op.type === "move-remote" && isShareTarget(op.from))),
    );
    const due =
      mdTouched ||
      this.shareCarryOver ||
      s.sharingFirstRun ||
      this.forceSharePhase ||
      Date.now() - this.lastSharePhaseAt >= SHARE_INVENTORY_MS;
    if (!due) return;

    const { notes, remoteKeys } = this.shareInputsFrom(state);
    const result = await this.getSharePhase(sharing).run({
      notes,
      remoteKeys,
      triggerKey: marker.triggerKey,
      paused: marker.paused,
      approved: new Set(s.sharingApproved),
      firstRun: s.sharingFirstRun,
      shouldStop: () => this.disposed,
    });
    await this.absorbShareResult(result);
  }

  private async absorbShareResult(result: SharePhaseResult): Promise<void> {
    const host = this.deps.share!;
    const s = this.deps.settings();
    this.lastSharePhaseAt = Date.now();
    this.forceSharePhase = false;

    // R8 adoptions (6.7): one notice for the notes whose write succeeded
    // in this run, sent before any early return below so a run that
    // stops half-way still reports what it did. No sharingNotified
    // record: a deferred write is not counted until a later run writes
    // it, so each adoption is reported exactly once.
    if (result.adoptedPublished.length > 0) {
      this.deps.share?.notify({ type: "adopted-published", paths: result.adoptedPublished });
    }
    // Fresh receipts (creations, R8 adoptions) go out at once (6.2 step
    // 7, L3). Set here, before the early returns below, so a run that
    // stops on auth / missing scope still pushes what it wrote.
    if (
      (result.created.length > 0 || result.adoptedPublished.length > 0) &&
      this.deps.settings().autoSync
    ) {
      this.pending = true;
    }

    if (result.stoppedBy === "missing-scope") {
      // Stop until a token with the scopes is stored; the settings
      // screen keeps the reconnect guidance up (9.2).
      s.sharingScopeBlocked = true;
      await host.saveSettings();
      host.notify({ type: "missing-scope" });
      return;
    }
    if (result.stoppedBy === "list-failed" || result.stoppedBy === "auth") {
      this.shareCarryOver = result.carryOver;
      this.scheduleShareRetry(result);
      return;
    }

    let dirty = false;
    if (s.sharingFirstRun) {
      s.sharingFirstRun = false;
      dirty = true;
    }
    const approved = result.approvedRemaining;
    if (approved.length !== s.sharingApproved.length || approved.some((k, i) => k !== s.sharingApproved[i])) {
      s.sharingApproved = approved;
      dirty = true;
    }

    // Aggregated notices, one per kind per run (12.3).
    if (result.created.length > 0) host.notify({ type: "created", paths: result.created });
    if (result.revoked.length > 0) host.notify({ type: "revoked", paths: result.revoked });
    if (result.unpublished.length > 0) host.notify({ type: "unpublished", paths: result.unpublished });

    // "Same state, no repeat" notices (12.3), remembered in the device
    // settings so a restart does not repeat them either.
    const invalidNow = new Set<string>();
    for (const inv of result.invalid) {
      const key = `invalid|${this.keyOfPath(inv.path)}|${inv.reason}`;
      invalidNow.add(key);
      dirty =
        this.persistentNoticeOnce(key, { type: "invalid", path: inv.path, reason: inv.reason }) || dirty;
    }
    for (const np of result.nonPublic) {
      // Per link, for good: "only when first found" (9.1).
      dirty = this.persistentNoticeOnce(`nonpublic|${np.key}`, { type: "non-public", path: np.path }) || dirty;
    }
    const unresolvedNow = new Set<string>();
    const newlyUnresolved: string[] = [];
    for (const path of result.unresolved) {
      const key = `unresolved|${this.keyOfPath(path)}`;
      unresolvedNow.add(key);
      if (!s.sharingNotified.includes(key)) {
        s.sharingNotified = [...s.sharingNotified, key].slice(-MAX_NOTIFIED);
        newlyUnresolved.push(path);
      }
    }
    if (newlyUnresolved.length > 0) {
      // One aggregated notice for the notes first found this run (12.3).
      this.deps.share?.notify({ type: "unresolved", paths: newlyUnresolved });
      dirty = true;
    }
    const failedNow = new Set(result.failed.map((f) => this.keyOfPath(f.path)));
    for (const k of [...this.shareFailureCounts.keys()]) {
      if (!failedNow.has(k)) this.shareFailureCounts.delete(k);
    }
    for (const f of result.failed) {
      const k = this.keyOfPath(f.path);
      const n = (this.shareFailureCounts.get(k) ?? 0) + 1;
      this.shareFailureCounts.set(k, n);
      if (n >= SHARE_FAILING_AFTER) {
        dirty = this.persistentNoticeOnce(`failing|${k}`, { type: "failing", path: f.path }) || dirty;
      }
    }
    // A state that ended is forgotten, so its return is reported again.
    // The invalid list is complete whenever the phase got this far (it
    // comes from the planning step); the failing list only when no
    // note was skipped by a halt or the per-run cap.
    const complete = !result.stoppedBy && !result.carryOver;
    const kept = s.sharingNotified.filter((k) => {
      if (k.startsWith("invalid|")) return invalidNow.has(k);
      if (k.startsWith("unresolved|")) return unresolvedNow.has(k);
      if (k.startsWith("failing|") && complete) return failedNow.has(k.slice("failing|".length));
      return true;
    });
    if (kept.length !== s.sharingNotified.length) {
      s.sharingNotified = kept;
      dirty = true;
    }
    if (dirty) await host.saveSettings();

    // Guard-stopped batches: listed in settings, notified once per set.
    this.recordBatch("create", result.pendingCreate);
    this.recordBatch("destructive", result.pendingDestructive);

    this.shareCarryOver = result.carryOver;
    this.scheduleShareRetry(result);
  }

  private scheduleShareRetry(result: SharePhaseResult): void {
    if (!result.carryOver || !this.deps.settings().autoSync || this.disposed) return;
    if (result.retryAfterMs !== undefined) {
      if (this.shareRetryTimer !== null) return;
      this.shareRetryTimer = window.setTimeout(() => {
        this.shareRetryTimer = null;
        this.requestSync("share-retry");
      }, clampRetryMs(result.retryAfterMs));
    } else {
      // Cap overflow: the next run can proceed right away (6.5).
      this.pending = true;
    }
  }

  private recordBatch(kind: ShareBatchKind, items: ShareDecision[]): void {
    if (items.length === 0) {
      this.pendingShareBatches.delete(kind);
      this.notifiedBatchSignatures.delete(kind);
      return;
    }
    this.pendingShareBatches.set(kind, items);
    const signature = items
      .map((d) => approvalKey(d.action.kind, this.keyOfPath(d.path)))
      .sort()
      .join("|");
    if (this.notifiedBatchSignatures.get(kind) === signature) return;
    this.notifiedBatchSignatures.set(kind, signature);
    this.deps.share?.notify({ type: "pending", kind, count: items.length });
  }

  /**
   * Notify once per state, remembered in the device settings (12.3).
   * Returns true when the settings changed (the caller saves them).
   */
  private persistentNoticeOnce(key: string, notice: ShareNotice): boolean {
    const s = this.deps.settings();
    if (s.sharingNotified.includes(key)) return false;
    s.sharingNotified = [...s.sharingNotified, key].slice(-MAX_NOTIFIED);
    this.deps.share?.notify(notice);
    return true;
  }

  private noticeOnce(key: string, notice: ShareNotice): void {
    if (this.shareNoticeKeys.has(key)) return;
    this.shareNoticeKeys.add(key);
    this.deps.share?.notify(notice);
  }

  /**
   * Run a settings-screen operation inside the single flight, never
   * alongside a sync or the share phase (SHARE-SPEC 6.6). Returns
   * null when another exclusive operation is in progress.
   */
  private async exclusive<T>(fn: () => Promise<T>, kick = false): Promise<{ value: T } | null> {
    if (!this.beginResolution()) return null;
    let acted = false;
    try {
      await this.waitForIdle();
      const value = await fn();
      acted = kick;
      return { value };
    } finally {
      this.endResolution(acted, "share-settings");
    }
  }

  /** Every local note and the remote's files, for an out-of-run inspection. */
  private async freshShareInputs(): Promise<{
    notes: { path: string; hash?: string }[];
    remoteKeys: Set<string>;
  }> {
    const settings = this.deps.settings();
    const stored = await this.deps.baseStore.load();
    const scan = await this.deps.local.scan(stored ?? emptyBase(), settings.maxFileSizeMb * 1024 * 1024);
    const remote = (await this.deps.provider.listAll()).filter(
      (e) => !this.deps.local.isExcludedPath(e.path),
    );
    return this.shareInputsFrom({ remote, scanFiles: scan.files, applied: [], markerSharing: null });
  }

  /** The marker's current sharing object (defaults when absent). */
  private async currentSharingMarker(): Promise<{ sharing: SharingMarker; present: boolean }> {
    const read = await readMarker(this.deps.provider);
    return { sharing: read?.sharing ?? DEFAULT_SHARING_MARKER, present: !!read?.sharing };
  }

  /**
   * Evaluate the rules now, without acting: the enable confirmation
   * (12.2 step 3), the trigger-key change confirmation (12.1) and the
   * settings list (12.3). `opts.paused` overrides the marker's flag
   * (the enable flow previews the state after resuming).
   */
  async inspectShares(opts: { triggerKey?: string; paused?: boolean } = {}): Promise<
    | { inspection: ShareInspection; marker: SharingMarker }
    | null
  > {
    const sharing = this.shareLinks();
    if (!sharing) return null;
    const r = await this.exclusive(async () => {
      const { sharing: marker } = await this.currentSharingMarker();
      const { notes, remoteKeys } = await this.freshShareInputs();
      const inspection = await this.getSharePhase(sharing).inspect(
        notes,
        remoteKeys,
        opts.triggerKey ?? marker.triggerKey,
        opts.paused ?? marker.paused,
      );
      return { inspection, marker };
    });
    return r?.value ?? null;
  }

  /**
   * Write a change to the marker's sharing object, or keep it pending
   * on this device when the write fails (12.1). Exclusive.
   */
  /**
   * `seen` is the marker state the user acted on (the resume flow's
   * fresh read). A `paused: false` lowers only the pause of that same
   * generation, both when written now and when kept pending (12.1):
   * when the marker was paused again since (by any device), the pause
   * stays, "pause-kept" is notified and the result is "kept". Without
   * `seen`, an online write is not checked, and a pending one records
   * the last-seen state.
   */
  async setSharingMarker(
    patch: Partial<SharingMarker>,
    seen?: SharingMarker,
  ): Promise<"written" | "kept" | "pending" | "busy"> {
    const r = await this.exclusive(async () => this.writeSharingMarkerNow(patch, seen), true);
    return r?.value ?? "busy";
  }

  private async writeSharingMarkerNow(
    patch: Partial<SharingMarker>,
    seen?: SharingMarker,
  ): Promise<"written" | "kept" | "pending"> {
    const s = this.deps.settings();
    try {
      const pending = s.sharingPendingMarker;
      const resumes = patch.paused === false && seen ? pauseGeneration(seen) : undefined;
      const written = await updateMarkerSharing(this.deps.provider, patch, pending, resumes);
      s.sharingPendingMarker = null;
      const kept = patch.paused === false && written.paused;
      if (written.paused && (kept || (pending?.paused === false && patch.paused === undefined))) {
        this.deps.share?.notify({ type: "pause-kept" });
      }
      s.sharingLastSeen = written;
      this.sharingMarkerLost = false;
      this.shareNoticeKeys.delete("marker-lost");
      await this.deps.share?.saveSettings();
      return kept ? "kept" : "written";
    } catch (err) {
      this.deps.logger.info(`sharing marker change kept pending (${errName(err)})`);
      const next: PendingSharingMarker = { ...(s.sharingPendingMarker ?? {}) };
      if (patch.triggerKey !== undefined) next.triggerKey = patch.triggerKey;
      if (patch.paused === true) {
        next.paused = true;
        delete next.resumes;
      } else if (patch.paused === false) {
        next.paused = false;
        const base = seen ?? s.sharingLastSeen;
        if (base) next.resumes = pauseGeneration(base);
        else delete next.resumes;
      }
      s.sharingPendingMarker = Object.keys(next).length > 0 ? next : null;
      await this.deps.share?.saveSettings();
      return "pending";
    }
  }

  /** Restore a lost sharing object from the values last seen (12.1). */
  async restoreSharingMarker(): Promise<"written" | "kept" | "pending" | "busy" | "nothing"> {
    const last = this.deps.settings().sharingLastSeen;
    if (!last) return "nothing";
    return this.setSharingMarker({ ...last });
  }

  /**
   * "Revoke all" (12.3): raise the vault-wide pause flag FIRST — if it
   * cannot be written, nothing is revoked (another device would just
   * recreate the links) — then revoke every managed note's receipt
   * link (rule R4) and turn sharing off on this device.
   */
  async revokeAllShares(): Promise<RevokeAllResult> {
    const sharing = this.shareLinks();
    if (!sharing) return { status: "unavailable" };
    const r = await this.exclusive(async (): Promise<RevokeAllResult> => {
      const s = this.deps.settings();
      try {
        const written = await updateMarkerSharing(this.deps.provider, { paused: true });
        s.sharingLastSeen = written;
        // A pending "resume" from before must not lower the pause later.
        if (s.sharingPendingMarker && "paused" in s.sharingPendingMarker) {
          const rest = { ...s.sharingPendingMarker };
          delete rest.paused;
          delete rest.resumes;
          s.sharingPendingMarker = Object.keys(rest).length > 0 ? rest : null;
        }
        await this.deps.share?.saveSettings();
      } catch (err) {
        this.deps.logger.warn(`revoke-all aborted: pause flag not written (${errName(err)})`);
        return { status: "marker-failed" };
      }
      // From here a failure must not be reported as done: the device
      // keeps its share state (and the caller keeps the token), so the
      // paused vault's share phase retries the R4 revokes (6.2, 12.3).
      let result: SharePhaseResult;
      try {
        const { sharing: marker } = await this.currentSharingMarker();
        const { notes, remoteKeys } = await this.freshShareInputs();
        result = await this.getSharePhase(sharing).run({
          notes,
          remoteKeys,
          triggerKey: marker.triggerKey,
          paused: true,
          approved: new Set(),
          firstRun: false,
          shouldStop: () => this.disposed,
        });
      } catch (err) {
        this.deps.logger.warn(`revoke-all incomplete: inputs not read (${errName(err)})`);
        this.shareCarryOver = true;
        return { status: "incomplete", revoked: 0, remaining: null, reason: errName(err) };
      }
      if (result.revoked.length > 0) {
        this.deps.share?.notify({ type: "revoked", paths: result.revoked });
      }
      if (result.unresolved.length > 0) {
        this.deps.share?.notify({ type: "unresolved", paths: result.unresolved });
        // Record the once-per-state keys too: the paused phase's later
        // runs report the same notes through absorbShareResult, and the
        // state must not be notified twice (12.3).
        for (const p of result.unresolved) {
          const key = `unresolved|${this.keyOfPath(p)}`;
          if (!s.sharingNotified.includes(key)) {
            s.sharingNotified = [...s.sharingNotified, key].slice(-MAX_NOTIFIED);
          }
        }
      }
      const revokeFailures = result.failed.filter((f) => f.kind === "revoke").length;
      if (result.stoppedBy || result.carryOver || revokeFailures > 0 || result.unresolved.length > 0) {
        const reason =
          result.stoppedBy ??
          (result.carryOver ? "rate-limited" : revokeFailures > 0 ? "failed" : "unresolved-receipt");
        this.deps.logger.warn(`revoke-all incomplete (${reason})`);
        if (result.stoppedBy === "missing-scope") s.sharingScopeBlocked = true;
        // Leftover work: the next run's (paused) phase continues it (6.5).
        this.shareCarryOver = true;
        await this.deps.share?.saveSettings();
        return {
          status: "incomplete",
          revoked: result.revoked.length,
          // Unknown when the phase halted before reaching every note.
          remaining:
            result.stoppedBy || result.carryOver
              ? null
              : revokeFailures + result.unresolved.length,
          reason,
        };
      }
      clearSharingDeviceState(s);
      this.pendingShareBatches.clear();
      await this.deps.share?.saveSettings();
      return {
        status: "done",
        revoked: result.revoked.length,
        deferred: result.deferredWrites.length,
      };
    }, true);
    return r?.value ?? { status: "busy" };
  }

  /**
   * Approve a guard-stopped batch (6.5): its candidates join the
   * approved set and the phase runs again, re-evaluating each note —
   * only notes whose action is still the approved one are executed.
   */
  async approveShareBatch(kind: ShareBatchKind): Promise<boolean> {
    const items = this.pendingShareBatches.get(kind);
    if (!items || items.length === 0) return false;
    const s = this.deps.settings();
    const keys = new Set(s.sharingApproved);
    for (const d of items) keys.add(approvalKey(d.action.kind, this.keyOfPath(d.path)));
    s.sharingApproved = [...keys];
    this.pendingShareBatches.delete(kind);
    await this.deps.share?.saveSettings();
    this.forceSharePhase = true;
    this.requestSync("share-approval");
    return true;
  }

  /** Run the share phase on the next run even without changes. */
  requestSharePhase(reason: string): void {
    this.forceSharePhase = true;
    this.requestSync(reason);
  }

  private async runOnce(reason: string, replanRound = 0): Promise<void> {
    // Only a round that reaches its end leaves a state for the share
    // phase: a halt, error or stop in any round leaves none.
    this.runState = null;
    // The no-re-ask memory spans only an uninterrupted retry sequence: it
    // is read here and cleared, and only the end of an executed round
    // stores it again. A decline, halt, error or stop in between (every
    // early return) therefore forgets it.
    const approvedFailing = this.approvedFailingSignature;
    this.approvedFailingSignature = null;
    if (this.disposed) return;
    // Reset the deferred record at the door of a fresh run, so a
    // halt or error later cannot leave a stale count on the status
    // display (review SEN-26). Replan rounds accumulate instead.
    if (replanRound === 0) {
      this.lastDeferred = [];
      this.deps.pruneOpenFiles?.();
    }
    const { logger, events } = this.deps;
    const settings = this.deps.settings();
    if (settings.pausedOnThisDevice) {
      events.onStatus("paused");
      return;
    }
    events.onStatus("syncing");
    logger.debug(`sync started (${reason})`);
    if (replanRound === 0) {
      // Version-store retention at the start of a sync session (audit
      // run-3 C-4). Fire-and-forget: the store throttles itself, and
      // housekeeping must neither delay nor fail the sync.
      void this.deps.versions.prune?.().catch(() => {});
    }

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
      this.knownBase = base;
      this.storedKeys = undefined; // knownBase answers from here on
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
        const layout = await provider.prepareLayout(base.vaultId, () => this.disposed);
        // Disposal during layout preparation abandons the run before
        // anything else is read or written: a disposed service must
        // not surface halts or continue into the scan (audit run-2).
        if (this.disposed || layout.status === "stopped") return;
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
      // Phase timings, so "sync feels slow" can be attributed to a
      // phase (local scan vs. remote listing vs. transfers) from the
      // debug log instead of guessed (discussion round 1).
      const tScan = Date.now();
      const scan = await this.deps.local.scan(base, maxBytes);
      const scanMs = Date.now() - tScan;
      if (this.disposed) return;
      this.lastOversized = scan.oversized;
      this.lastBlocked = [...scan.collided];
      if (scan.collided.length > 0) {
        logger.warn(
          `blocked by name collisions (rename one of each pair): ${scan.collided.join(", ")}`,
        );
      }

      const markerRead = await readMarker(provider);
      const tRemote = Date.now();
      const remoteAll = await provider.listAll();
      const remoteMs = Date.now() - tRemote;
      if (this.disposed) return;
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
        // The marker upload is a remote mutation: never perform it
        // for a service disposed while the reads above were in
        // flight (audit run-2).
        if (this.disposed) return;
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
        shouldStop: () => this.disposed,
      });
      // A stopped build is partial: planning with it could mistake
      // unbuilt triplets for deletions. The disposed service simply
      // abandons the run (audit run-2).
      if (this.disposed) return;
      if (hashFailures.length > 0) {
        const seen = new Set(this.lastBlocked.map((p) => keyOfPath(p)));
        for (const p of hashFailures) {
          if (seen.has(keyOfPath(p))) continue;
          seen.add(keyOfPath(p));
          this.lastBlocked.push(p);
        }
      }

      // Witnessed deletions for this plan: prune what no longer applies
      // (file back on disk, path left the base, stale) and take a
      // snapshot. An unreadable log yields an empty set: unwitnessed.
      let witnessed = new Set<string>();
      if (this.deps.witness) {
        try {
          witnessed = await this.deps.witness.snapshot({
            existsLocally: (p) => scan.files.has(p),
            inBase: (p) => Object.hasOwn(base.entries, p),
            // A delete recorded after the scan began was not seen by it.
            scanStartedAt: tScan,
          });
        } catch (err) {
          logger.warn(`witness log unavailable; deletions treated as unwitnessed: ${String(err)}`);
        }
      }

      const planned = planWithGuards(
        triplets,
        mode,
        { localTotal: scan.files.size, remoteTotal: remote.length },
        { count: settings.massDeletionCount, ratio: settings.massDeletionRatio },
        // Renames become moves whenever the provider can move
        // (MOVE-SPEC; D7: regardless of sharing).
        provider.move
          ? {
              caseInsensitive: provider.capabilities.caseInsensitivePaths,
              hints: this.deps.renameJournal,
            }
          : undefined,
        witnessed,
      );
      let ops = planned.ops;
      this.runPlanned.push(...ops);

      // A pull-type op on a file that is open in a view which can
      // neither be inspected nor flushed (a canvas) is deferred to
      // a later sync (PLAN.md 8.3). Everything else proceeds: the
      // executor has the open view save first, so its edits join
      // the merge as local content instead of being waited out.
      // Deferring every dirty open file made pulls stall forever on
      // mobile, where the note being read is always open (field
      // report, 2026-12-02; field fix F-3, discussion round 1).
      const caseInsensitive = provider.capabilities.caseInsensitivePaths;
      const keyOfOpen = (p: string): string =>
        caseInsensitive ? pathKey(p) : normalizePath(p);
      const blockedOpenKeys = new Set<string>();
      const blockedOpenReasons = new Map<string, string>();
      for (const open of this.deps.openFiles()) {
        if (open.dirty && !open.flushable) {
          blockedOpenKeys.add(keyOfOpen(open.path));
          blockedOpenReasons.set(
            keyOfOpen(open.path),
            `view:${open.viewType ?? "unknown"}`,
          );
        }
      }
      // Deferrals accumulate across replan rounds (the reset lives
      // at the top of runOnce): resetting per round would erase the
      // first round's deferrals from the status display
      // (review SEN-18).
      if (blockedOpenKeys.size > 0) {
        const deferredTypes = new Set(["download", "merge", "conflict", "delete-local"]);
        ops = ops.filter((op) => {
          if (blockedOpenKeys.has(keyOfOpen(op.path)) && deferredTypes.has(op.type)) {
            if (!this.lastDeferred.includes(op.path)) this.lastDeferred.push(op.path);
            this.deps.noteDeferral?.(
              op.path,
              blockedOpenReasons.get(keyOfOpen(op.path)) ?? "view:unknown",
            );
            return false;
          }
          return true;
        });
      }

      // A disposed service (rebuilt/disconnected mid-run) must not
      // prompt or execute: the new service owns the vault now (R6-M1).
      if (this.disposed) return;

      // The plan this run's confirmation (if any) was for.
      let confirmedSignature: string | null = null;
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
        if (signature === approvedFailing) {
          // The user confirmed exactly this plan and its deletions
          // failed (no safety copy, say). Asking again every round
          // would not change that; the executor still refuses to
          // delete without the copy, so retrying unasked is safe.
          logger.info("guard prompt skipped: identical plan already confirmed, retrying its failed deletions");
        } else {
          const approved = await events.onMassDeletionConfirm(planned.safety, ops);
          if (!approved) {
            this.declinedSignature = signature;
            logger.info("sync cancelled at a safety guard");
            events.onStatus("idle", "cancelled");
            return;
          }
        }
        this.declinedSignature = null;
        confirmedSignature = signature;
      }

      if (this.disposed) return;

      const tExec = Date.now();
      const report: ExecutionReport = await executePlan(ops, triplets, {
        provider,
        local: this.selfAwareLocal(),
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
        prepareOpenFile: (path) => this.prepareOpenFile(path),
        versions: this.deps.versions,
        mergeText: mergeMarkdown,
        deviceName: this.deps.deviceName,
        now: () => new Date(),
        logger,
        mergeBaseCacheLimit: MERGE_BASE_CACHE_LIMIT,
        localStat: async (path) => this.deps.local.statOf(path),
      });

      // Ops that settled a path consume its witnessed deletion (also
      // the sync's own trash, whose delete event must not linger).
      if (this.deps.witness && report.applied.length > 0) {
        const settled = report.applied
          .filter((o) => o.type === "delete-remote" || o.type === "delete-local" || o.type === "drop-base")
          .map((o) => o.path);
        const witness = this.deps.witness;
        await this.enqueueWitness(async () => {
          try {
            await witness.consume(settled);
          } catch (err) {
            logger.warn(`witness log not updated: ${String(err)}`);
          }
        });
      }

      // A confirmed plan whose delete-local ops failed is remembered so
      // the next round does not ask again for the same set; anything
      // else (all applied, or a different plan) forgets it.
      this.approvedFailingSignature =
        confirmedSignature !== null && report.failed.some((f) => f.op.type === "delete-local")
          ? confirmedSignature
          : null;

      // When disposed mid-execution, leave the final save to the new
      // service: this run's store snapshot may be stale (review R6-M1).
      if (!this.disposed) {
        await this.deps.baseStore.save(base);
        this.lastSyncAt = new Date();
      }
      // Ops the executor stopped because an open view could not be
      // flushed count as deferred for the status display, like the
      // plan-level deferrals (review SEN-24). A path that a later
      // replan round applied is not deferred anymore, even if an
      // earlier round deferred or blocked it (review SEN-29).
      for (const op of report.blocked) {
        if (!this.lastDeferred.includes(op.path)) this.lastDeferred.push(op.path);
        this.deps.noteDeferral?.(
          op.path,
          this.deps.flushBlockReason?.(op.path) ?? "save-failed",
        );
      }
      // The executor keeps going past a failed op, so an expired or
      // revoked token can end a run "cleanly" with auth failures inside.
      // The share phase must not run on such a run (SHARE-SPEC 6.1).
      if (report.failed.some((f) => f.error instanceof ProviderError && f.error.code === "auth")) {
        this.runAuthFailed = true;
      }
      if (report.applied.length > 0) {
        const appliedKeys = new Set(report.applied.map((o) => pathKey(o.path)));
        this.lastDeferred = this.lastDeferred.filter(
          (p) => !appliedKeys.has(pathKey(p)),
        );
      }
      logger.debug(
        `timing: scan=${scanMs}ms list=${remoteMs}ms exec=${Date.now() - tExec}ms`,
      );
      logger.info(
        `sync done: ${report.applied.length} applied, ${report.failed.length} failed, ${this.lastDeferred.length} deferred`,
      );
      // Failed ops are visible here, not only in the log: a deletion
      // that cannot get its safety copy (store full, path too long)
      // fails on every round, and this is the line the user can see.
      const detail = [
        this.lastBlocked.length > 0 ? `${this.lastBlocked.length} blocked` : null,
        report.failed.length > 0 ? `${report.failed.length} failed` : null,
      ].filter((x): x is string => x !== null);
      events.onStatus("idle", detail.length > 0 ? detail.join(", ") : undefined);

      if (!this.disposed) {
        this.runState = {
          remote,
          scanFiles: scan.files,
          applied: report.applied,
          markerSharing: markerRead?.sharing ?? null,
        };
      }

      if (report.needsReplan && replanRound < MAX_REPLAN_ROUNDS && !this.resolving && !this.disposed) {
        logger.debug(`replanning (round ${replanRound + 1})`);
        await this.runOnce("replan", replanRound + 1);
      }
    } catch (err) {
      if (err instanceof ProviderError && err.code === "auth") {
        this.runAuthFailed = true;
        events.onStatus("auth-required");
        logger.warn("sync stopped: authentication required");
        return;
      }
      events.onStatus("error", err instanceof Error ? err.message : String(err));
      logger.error(`sync failed: ${String(err)}`);
    }
  }
}
