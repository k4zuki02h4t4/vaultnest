import type { Logger } from "../log/log";
import { normalizePath } from "./paths";

/**
 * Witnessed local deletions: the paths the user (or another plugin)
 * deleted in THIS vault while Vault Nest was watching, recorded from
 * Obsidian's vault "delete" events.
 *
 * Why it exists: the mass-deletion guard (guard.ts) protects against
 * PHANTOM deletions, the ones nobody made (a scan that undercounts,
 * base drift, a partial remote listing). A deletion the plugin saw
 * happen is not phantom, so it propagates without a prompt. Only
 * deletions with no witness count toward the guard's thresholds.
 *
 * Persistence choice: a store of its own (WitnessPersistence; the app
 * backs it with a separate IndexedDB database, src/app/witness-store.ts)
 * rather than a field in BaseStoreData. The base is rewritten as a whole
 * by the executor and the service from a working copy taken at the start
 * of a run; a delete event arriving mid-run would be lost to that stale
 * write. A separate store has no such writer-vs-writer race, and wiping
 * either store can only make deletions look LESS witnessed (the safe
 * direction). RenameJournal (move.ts) is the in-memory shape reference;
 * this log adds the persistence it lacks.
 *
 * Lifecycle (an entry is removed when ANY of these holds):
 *  (a) a plan consumed it: a sync that applied the deletion, or any op
 *      that settled the path (delete-remote, delete-local, drop-base),
 *      calls consume();
 *  (b) the file reappeared locally: a vault "create" event or a scan
 *      that finds the path calls forget();
 *  (c) it went stale: older than WITNESS_MAX_AGE_MS (30 days, the same
 *      horizon as the version store's retention), or the path is no
 *      longer in the base (nothing left to propagate).
 * Bound: at most WITNESS_MAX_ENTRIES entries; beyond that the OLDEST are
 * evicted. An evicted entry is simply unwitnessed again (confirmation
 * side), never the other way round.
 *
 * Fail-safe direction (everything ambiguous means unwitnessed):
 *  - record() takes `inBase`; a path without a base entry is ignored,
 *    so an event for a file the plugin never synced cannot become a
 *    usable witness;
 *  - a store that cannot be read, or whose content is not the expected
 *    shape, loads as empty; single malformed or future-dated entries
 *    are dropped;
 *  - a failure to PERSIST is retried (WITNESS_SAVE_RETRIES times, each
 *    writing the CURRENT in-memory state, so a forget/consume that missed
 *    the disk catches up and cannot resurrect a stale entry after a
 *    restart). Only when every retry fails does the persisted copy stay
 *    stale until the next successful write; a newer mutation also repairs
 *    it, since each write carries the whole state;
 *  - a store that never answers is cut off after WITNESS_IO_TIMEOUT_MS
 *    and read as empty, so planning is never stalled by it.
 *
 * Ordering: record, forget, consume and snapshot's pruning run one at a
 * time in call order (serial()), so a consume can never be overtaken by
 * the record it should clear. Any residual race resolves to unwitnessed.
 */

export const WITNESS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const WITNESS_MAX_ENTRIES = 5000;
/** Writes within this window of each other share one save. */
const SAVE_DELAY_MS = 250;
/**
 * Entries stamped further in the future than this are clock garbage and
 * resolve to unwitnessed. A few minutes is the clock-skew allowance (a
 * stamp is made by this device's own clock, so real skew is a clock
 * correction or a DST/NTP step); anything larger would stretch the 30-day
 * witness window by that much for a mis-stamped entry.
 */
const FUTURE_SLACK_MS = 5 * 60 * 1000;
/**
 * Upper bound for one persistence read or write. A store that never
 * answers (a blocked IndexedDB open) must not stall planning: the log
 * falls back to the empty set, i.e. unwitnessed.
 */
export const WITNESS_IO_TIMEOUT_MS = 5000;
/** Bounded retries of a failed or timed-out save (SEC-12). */
export const WITNESS_SAVE_RETRIES = 3;
/** Delay before a retry, doubled each attempt. */
const SAVE_RETRY_DELAY_MS = 1000;

/** Timer seam. The app passes window timers (popout-window safe); the
 *  default coalesces within one microtask turn, which needs no timer API. */
export interface WitnessScheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const microtaskScheduler: WitnessScheduler = {
  set(fn) {
    const handle = { cancelled: false };
    queueMicrotask(() => {
      if (!handle.cancelled) fn();
    });
    return handle;
  },
  clear(handle) {
    (handle as { cancelled: boolean }).cancelled = true;
  },
};

export interface WitnessedData {
  formatVersion: 1;
  /** path -> time of the delete event (ms since epoch). */
  entries: Record<string, number>;
}

export interface WitnessPersistence {
  /** May reject, or resolve with anything: the log validates it. */
  load(): Promise<unknown>;
  /**
   * `isCurrent` turns false once this save was superseded by a later one
   * or gave up waiting (timeout). An implementation must check it right
   * before it commits and drop the write when it is false: a save that
   * completes late must not overwrite newer state.
   */
  save(data: WitnessedData, isCurrent?: () => boolean): Promise<void>;
}

/** In-memory persistence for tests and for builds without IndexedDB. */
export class MemoryWitnessPersistence implements WitnessPersistence {
  data: unknown = null;
  async load(): Promise<unknown> {
    return this.data === null ? null : structuredClone(this.data);
  }
  async save(data: WitnessedData, isCurrent?: () => boolean): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    this.data = structuredClone(data);
  }
}

export class DeleteWitnessLog {
  private readonly entries = new Map<string, number>();
  private loaded: Promise<void> | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  /** Generation of the save allowed to commit; bumped by each start and each failure. */
  private saveGeneration = 0;
  private saveTimer: unknown = null;
  /** Consecutive failed saves since the last success. */
  private saveFailures = 0;
  /** Tail of the mutation queue: see serial(). */
  private tail: Promise<unknown> = Promise.resolve();
  /** True when the stored data could not be used (diagnostics/tests). */
  unreadable = false;

  constructor(
    private readonly persistence: WitnessPersistence,
    private readonly now: () => number = () => Date.now(),
    private readonly logger?: Logger,
    private readonly scheduler: WitnessScheduler = microtaskScheduler,
    /**
     * Timer seam for the IO timeout (a real delay, unlike `scheduler`).
     * The engine has no timer API of its own (popout-window safety), so
     * the app passes window timers; without them there is no timeout.
     */
    private readonly timers?: WitnessScheduler,
    private readonly ioTimeoutMs: number = WITNESS_IO_TIMEOUT_MS,
  ) {}

  /**
   * Mutations (record, forget, consume, snapshot's pruning) run one at a
   * time, in call order. Each is synchronous once the log is loaded, so
   * the queue's job is ordering: an event can never overtake an earlier
   * one while the first is still waiting for the load, and a consume
   * lands after the record it is meant to clear. A failing task never
   * poisons the queue.
   */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(async () => {
      await this.ensureLoaded();
      return fn();
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Reject if `work` does not settle within the IO timeout. */
  private withTimeout<T>(work: Promise<T>): Promise<T> {
    const timers = this.timers;
    if (!timers) return work;
    return new Promise<T>((resolve, reject) => {
      const handle = timers.set(() => {
        reject(new Error(`no answer within ${this.ioTimeoutMs}ms`));
      }, this.ioTimeoutMs);
      work.then(
        (value) => {
          timers.clear(handle);
          resolve(value);
        },
        (err: unknown) => {
          timers.clear(handle);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  private ensureLoaded(): Promise<void> {
    this.loaded ??= this.load();
    return this.loaded;
  }

  private async load(): Promise<void> {
    let raw: unknown;
    try {
      raw = await this.withTimeout(this.persistence.load());
    } catch (err) {
      this.unreadable = true;
      this.logger?.warn(`witness store unreadable; treating deletions as unwitnessed: ${String(err)}`);
      return;
    }
    if (raw === null || raw === undefined) return;
    const rec = raw as { formatVersion?: unknown; entries?: unknown };
    if (
      typeof raw !== "object" ||
      rec.formatVersion !== 1 ||
      typeof rec.entries !== "object" ||
      rec.entries === null ||
      Array.isArray(rec.entries)
    ) {
      this.unreadable = true;
      this.logger?.warn("witness store has an unexpected shape; treating deletions as unwitnessed");
      return;
    }
    const now = this.now();
    const valid: [string, number][] = [];
    for (const [path, at] of Object.entries(rec.entries as Record<string, unknown>)) {
      if (typeof at !== "number" || !Number.isFinite(at)) continue;
      if (at > now + FUTURE_SLACK_MS) continue;
      if (now - at > WITNESS_MAX_AGE_MS) continue;
      valid.push([path, at]);
    }
    // Insertion order is age order (oldest first), which enforceCap relies on.
    valid.sort((a, b) => a[1] - b[1]);
    for (const [path, at] of valid) this.entries.set(path, at);
    this.enforceCap();
  }

  /**
   * Record a delete event. `inBase` must say whether the path has an
   * entry in the current base; without one the event is ignored.
   * Returns true when an entry was recorded.
   */
  record(path: string, inBase: boolean): Promise<boolean> {
    return this.serial(() => {
      if (!inBase) return false;
      this.put(normalizePath(path));
      this.enforceCap();
      this.persist();
      this.logger?.debug(`witnessed local delete: ${path}`);
      return true;
    });
  }

  /**
   * Record many deletes in one step (a deleted folder): every path must
   * be in the base already. One save, one summary debug line.
   * Returns the number recorded.
   */
  recordMany(paths: readonly string[]): Promise<number> {
    return this.serial(() => {
      if (paths.length === 0) return 0;
      for (const p of paths) this.put(normalizePath(p));
      this.enforceCap();
      this.persist();
      this.logger?.debug(`witnessed local deletes: ${paths.length} files`);
      return paths.length;
    });
  }

  /** Insert at the newest end (delete first so a re-recorded path moves). */
  private put(key: string): void {
    this.entries.delete(key);
    this.entries.set(key, this.now());
  }

  /** The file exists again: its deletion is no longer pending. */
  forget(path: string): Promise<void> {
    return this.serial(() => {
      if (this.entries.delete(normalizePath(path))) this.persist();
    });
  }

  /** A plan settled these paths: drop their entries. */
  consume(paths: Iterable<string>): Promise<void> {
    const list = [...paths];
    return this.serial(() => {
      let changed = false;
      for (const p of list) {
        if (this.entries.delete(normalizePath(p))) changed = true;
      }
      if (changed) this.persist();
    });
  }

  /**
   * Forget every witness (account switch or disconnect, audit run-4
   * A5): confirmations earned against one account must not carry to the
   * next. Written through at once; fewer witnesses is the safe direction.
   */
  reset(): Promise<void> {
    return this.serial(async () => {
      this.entries.clear();
      this.persist();
      await this.flush();
    });
  }

  /**
   * The usable witnesses for one planning round. Prunes first: stale
   * entries, entries whose file exists locally again (`existsLocally`),
   * and entries whose path left the base (`inBase`).
   *
   * `scanStartedAt` is when the scan behind `existsLocally` began. A
   * delete recorded after that moment cannot have been seen by the scan,
   * so its "still exists" answer proves nothing and the entry is kept;
   * the planner still only explains a delete-remote whose triplet shows
   * the file absent, so keeping it can never excuse a file the scan saw.
   */
  snapshot(options: {
    existsLocally: (path: string) => boolean;
    inBase: (path: string) => boolean;
    scanStartedAt?: number;
  }): Promise<Set<string>> {
    return this.serial(() => {
      const now = this.now();
      const scanStartedAt = options.scanStartedAt ?? Number.POSITIVE_INFINITY;
      let changed = false;
      for (const [path, at] of this.entries) {
        if (
          now - at > WITNESS_MAX_AGE_MS ||
          at > now + FUTURE_SLACK_MS ||
          (at < scanStartedAt && options.existsLocally(path)) ||
          !options.inBase(path)
        ) {
          this.entries.delete(path);
          changed = true;
        }
      }
      if (changed) this.persist();
      return new Set(this.entries.keys());
    });
  }

  /**
   * Oldest-first eviction down to the cap. The map's insertion order is
   * age order: record() re-inserts at the end, load() inserts sorted.
   */
  private enforceCap(): void {
    for (const path of this.entries.keys()) {
      if (this.entries.size <= WITNESS_MAX_ENTRIES) break;
      this.entries.delete(path);
    }
  }

  /**
   * Writes are coalesced: a burst of events (a deleted folder) arms one
   * short timer, and the write that follows snapshots the state when it
   * runs. Writes are serialized, and a failure never throws into the
   * caller. flush() writes immediately.
   */
  private persist(delayMs: number = SAVE_DELAY_MS): void {
    if (this.saveTimer !== null) return;
    this.saveTimer = this.scheduler.set(() => {
      this.saveTimer = null;
      this.writeNow();
    }, delayMs);
  }

  private writeNow(): void {
    const data: WitnessedData = { formatVersion: 1, entries: Object.fromEntries(this.entries) };
    this.saveChain = this.saveChain
      .then(() => {
        const generation = ++this.saveGeneration;
        return this.withTimeout(
          this.persistence.save(data, () => this.saveGeneration === generation),
        ).catch((err: unknown) => {
          // A save that timed out may still complete later: it must not
          // win over whatever is written after it.
          this.saveGeneration++;
          throw err;
        });
      })
      .then(
        () => {
          this.saveFailures = 0;
        },
        (err: unknown) => {
          this.saveFailures++;
          if (this.saveFailures > WITNESS_SAVE_RETRIES) {
            this.saveFailures = 0;
            this.logger?.warn(`witness store not saved; persisted state may be stale: ${String(err)}`);
            return;
          }
          this.logger?.warn(`witness store not saved; retrying: ${String(err)}`);
          // The retry writes the state as it is then, not the failed snapshot.
          this.persist(SAVE_RETRY_DELAY_MS * 2 ** (this.saveFailures - 1));
        },
      );
  }

  /** Resolves when queued writes have settled (tests, shutdown). */
  async flush(): Promise<void> {
    // A failed save arms a retry timer from inside the chain: loop until
    // nothing is pending (bounded by WITNESS_SAVE_RETRIES).
    let chain: Promise<void>;
    do {
      if (this.saveTimer !== null) {
        this.scheduler.clear(this.saveTimer);
        this.saveTimer = null;
        this.writeNow();
      }
      chain = this.saveChain;
      await chain;
    } while (this.saveTimer !== null || this.saveChain !== chain);
  }
}
