import type { App, DataAdapter } from "obsidian";
import type { VersionSink } from "../engine/executor";
import { sha256Hex } from "../engine/hash";
import { localDayString, normalizePath } from "../engine/paths";
import type { Logger } from "../log/log";
import { ensureParentDir } from "./obsidian-local";

const RETENTION_DAYS = 30;
/** Per (path, side): keep only the newest this many copies. */
const MAX_COPIES_PER_PATH = 20;
/** Aggregate cap across the whole store. */
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
/** Prune runs at most this often ... */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** ... unless this many saves happened since the last run. */
const PRUNE_SAVE_THRESHOLD = 100;
/**
 * After a failed prune pass (a copy or day folder could not be removed, or
 * the pass threw) the next attempt waits this long: prompt next to the
 * hourly cadence, but a permanently undeletable entry no longer re-runs the
 * whole pass (list, re-seat, re-evict) on every save. The save-count
 * threshold still applies on top.
 */
const PRUNE_RETRY_MS = 5 * 60 * 1000;
/**
 * A copy younger than this is "fresh": it is never evicted by retention
 * housekeeping (count or size), and it is the only kind of existing copy a
 * new save may be skipped in favour of (identical bytes).
 *
 * Why one bound for both: save() promises that once it returns, a copy of
 * those bytes exists whose retention clock is (nearly) fresh. Skipping
 * onto an older identical copy would hand back a copy that may expire
 * minutes later, and evicting a just-saved copy to make room would
 * un-protect a file the caller is about to trash. One hour covers a
 * merge's two back-to-back saves (review N1) and any realistic mass
 * delete batch; it is short enough that the byte cap stays meaningful.
 * If the cap cannot be met without evicting fresh copies, save() fails
 * instead (the caller's op fails and nothing is trashed).
 */
const FRESH_MS = 60 * 60 * 1000;
/**
 * Eviction hysteresis: once the cap forces an eviction, free this share of
 * the cap beyond the immediate need, so the next saves fit without another
 * sort of the whole inventory (PER-N1).
 */
const EVICTION_MARGIN_RATIO = 0.1;
/** Same-second collisions get a "-NNN" suffix on the time folder, up to this many. */
const MAX_SAME_SECOND_COPIES = 999;

interface Copy {
  fullPath: string;
  day: string;
  time: string;
  side: string;
  relPath: string;
  size: number;
  /** The copy's save moment, parsed back from its day/time folders. */
  stampMs: number;
}

/**
 * Parse a copy's day ("YYYY-MM-DD") and time folders. The time folder is
 * "HHMMSS", or "HHMMSS-NNN" for the NNN-th further copy of the same second.
 */
const stampMsOf = (day: string, time: string): number => {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const t = /^(\d{2})(\d{2})(\d{2})(?:-\d{3})?$/.exec(time);
  if (!d || !t) return 0;
  return new Date(+d[1]!, +d[2]! - 1, +d[3]!, +t[1]!, +t[2]!, +t[3]!).getTime();
};

/** A background prune stepped aside for a queued save; nothing was changed. */
class PruneYielded extends Error {}

const baseName = (p: string): string => p.split("/").pop() ?? "";

const keyOf = (side: string, relPath: string): string => `${side}\0${relPath}`;

/** Newest first by (day, time). */
const newestFirst = (a: Copy, b: Copy): number =>
  a.day !== b.day ? (a.day < b.day ? 1 : -1) : a.time !== b.time ? (a.time < b.time ? 1 : -1) : 0;

/**
 * The store cannot take a copy without evicting fresh ones (see
 * FRESH_MS). Thrown by save(); the caller's op fails and keeps the file.
 */
export class VersionStoreFullError extends Error {
  constructor(needed: number, cap: number) {
    super(
      `version store is full: no room for a ${needed}-byte safety copy within the ${cap}-byte cap without evicting copies saved in the last hour`,
    );
    this.name = "VersionStoreFullError";
  }
}

/**
 * Keeps pre-merge versions inside the plugin's own config folder (never
 * synced, PLAN.md 9.2) so an automatic merge can be undone by hand, and
 * the copy taken before a delete-local trashes a file the plugin did not
 * see the user delete.
 * Layout: <configDir>/plugins/vaultnest/versions/<day>/<time>/<side>/<path>
 * The time folder keeps two merges of the same note on one day from
 * overwriting each other (review N10). Two copies of one (side, path) in
 * the same second get "HHMMSS-001", "HHMMSS-002", ... so neither is lost;
 * the suffix sorts after the bare stamp, i.e. as the newer copy.
 *
 * Retention (audit run-3 C-4): copies expire after RETENTION_DAYS, at most
 * MAX_COPIES_PER_PATH are kept per (path, side), the whole store is capped
 * at maxTotalBytes (oldest evicted first). Copies younger than FRESH_MS are
 * exempt from eviction; a save() that would need to evict one fails with
 * VersionStoreFullError instead.
 *
 * save() contract: when it resolves, a copy of the given bytes exists that
 * is at most FRESH_MS old. A save identical to the newest existing copy is
 * skipped only when that copy is itself fresh; otherwise a new copy is
 * written (a copy about to expire is no protection).
 *
 * Cost: the store is inventoried from disk once (lazily, at the first
 * save), then kept in memory: a save costs one read of at most one
 * candidate file plus the write. While the store is under its byte cap
 * that is independent of the store's size. At the cap, a save that must
 * evict sorts the evictable copies (O(N log N)) but then frees a margin
 * (EVICTION_MARGIN_RATIO of the cap), so that sort happens once per margin
 * of saved bytes, not on every save. Prune re-inventories from disk
 * (hourly, or after many saves). A copy whose size cannot be read fails the
 * inventory build (never counted as 0 bytes): saves fail safe until a later
 * save rebuilds it. A prune in which some copy could not be removed skips
 * that copy, finishes the rest, and is retried by the next save.
 *
 * A background prune() (startup, sync start) yields to waiting saves: it
 * stops between files when a save is queued behind it and is retried later,
 * so it never holds up the safety copies of delete-local or merge.
 *
 * `now` and `maxTotalBytes` are injectable for tests; production uses the
 * defaults.
 */
export class FileVersionStore implements VersionSink {
  private lastPruneAt = 0;
  private savesSincePrune = 0;
  /** In-memory view of the store, keyed by copy path; null until built. */
  private inventory: Map<string, Copy> | null = null;
  /**
   * Copies per (side, path), each list sorted newest first, so the newest
   * copy is `[0]` and a removal never rescans the whole inventory.
   */
  private byPath = new Map<string, Copy[]>();
  /**
   * True from the moment ensureInventory built the inventory until the
   * next prune decision: the first prune can reuse that fresh walk instead
   * of walking the tree a second time.
   */
  private inventoryJustBuilt = false;
  private totalBytes = 0;
  /** save() calls queued or running; a background prune yields while > 0. */
  private pendingSaves = 0;
  /** Serializes save() and prune() so they never see each other half-done. */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly app: App,
    private readonly now: () => Date = () => new Date(),
    private readonly maxTotalBytes: number = MAX_TOTAL_BYTES,
    private readonly logger?: Logger,
  ) {}

  private get root(): string {
    return normalizePath(`${this.app.vault.configDir}/plugins/vaultnest/versions`);
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  save(path: string, side: "local" | "remote", bytes: Uint8Array): Promise<void> {
    this.pendingSaves++;
    return this.locked(() => this.saveLocked(path, side, bytes)).finally(() => {
      this.pendingSaves--;
    });
  }

  private async saveLocked(
    path: string,
    side: "local" | "remote",
    bytes: Uint8Array,
  ): Promise<void> {
    await this.ensureInventory();
    const now = this.now();
    const nowMs = now.getTime();
    const rel = normalizePath(path);
    if (await this.isDuplicateOfFreshNewest(side, rel, bytes, nowMs)) return;
    await this.makeRoom(bytes.byteLength, nowMs);

    const stamp = [
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");
    const day = localDayString(now);
    // Never overwrite an existing copy: a same-second save of different
    // content gets the next free "-NNN" time folder (the dedup above has
    // already ruled out an identical fresh newest copy).
    let time = stamp;
    let target = normalizePath(`${this.root}/${day}/${time}/${side}/${path}`);
    for (let seq = 1; await this.occupied(target); seq++) {
      if (seq > MAX_SAME_SECOND_COPIES) {
        throw new Error(`version store: too many copies of ${rel} within one second`);
      }
      time = `${stamp}-${String(seq).padStart(3, "0")}`;
      target = normalizePath(`${this.root}/${day}/${time}/${side}/${path}`);
    }
    await ensureParentDir(this.app.vault.adapter, target);
    const data = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    await this.app.vault.adapter.writeBinary(target, data);
    this.addToInventory({
      fullPath: target,
      day,
      time,
      side,
      relPath: rel,
      size: bytes.byteLength,
      stampMs: stampMsOf(day, time),
    });
    this.savesSincePrune++;
    try {
      await this.pruneLocked();
    } catch (err) {
      // Housekeeping must never fail a save, but a prune that keeps failing
      // must not be invisible either: one line per failed attempt (the retry
      // cadence is unchanged, see retryAt).
      this.logger?.error(`version store: prune after save failed: ${String(err)}`);
    }
  }

  /** True when something is already stored at `target` (inventory or disk). */
  private async occupied(target: string): Promise<boolean> {
    return (this.inventory?.has(target) ?? false) || (await this.app.vault.adapter.exists(target));
  }

  /**
   * True when the newest stored copy of (side, path) is fresh and has the
   * same content. The candidate comes from the in-memory index, so the
   * cost does not grow with the store. Any error, or a candidate that is
   * gone from disk, means "not known to be a duplicate": a copy is written.
   */
  private async isDuplicateOfFreshNewest(
    side: string,
    rel: string,
    bytes: Uint8Array,
    nowMs: number,
  ): Promise<boolean> {
    const candidate = this.byPath.get(keyOf(side, rel))?.[0];
    if (!candidate || nowMs - candidate.stampMs >= FRESH_MS || candidate.size !== bytes.byteLength) {
      return false;
    }
    try {
      const existing = new Uint8Array(await this.app.vault.adapter.readBinary(candidate.fullPath));
      return (await sha256Hex(existing)) === (await sha256Hex(bytes));
    } catch {
      // An unreadable candidate that is gone from disk (deleted by hand)
      // must not keep counting against the cap.
      await this.dropIfGone(candidate);
      return false;
    }
  }

  /** Forget `copy` when the disk confirms it no longer exists. */
  private async dropIfGone(copy: Copy): Promise<boolean> {
    try {
      if (await this.app.vault.adapter.exists(copy.fullPath)) return false;
    } catch {
      return false;
    }
    this.removeFromInventory(copy);
    return true;
  }

  /**
   * Remove one copy from disk and the inventory. A failed remove whose
   * target no longer exists counts as removed (deleted behind our back);
   * any other failure is rethrown with the entry kept.
   */
  private async removeCopy(copy: Copy): Promise<void> {
    try {
      await this.app.vault.adapter.remove(copy.fullPath);
    } catch (err) {
      if (!(await this.dropIfGone(copy))) throw err;
      return;
    }
    this.removeFromInventory(copy);
  }

  /**
   * Make `needed` bytes fit under the cap by evicting evictable (not fresh)
   * copies, oldest first. Whether that can ever suffice is decided BEFORE
   * anything is evicted: a save that cannot fit throws without having
   * destroyed older copies. The exception is a copy that alone exceeds the
   * cap in an otherwise evictable-only store: no eviction could ever
   * satisfy it, and refusing would block the file for good.
   *
   * Cap vs. maxFileSizeMb (up to 200 MB, the same size as the default cap):
   * fresh copies are never evicted, so two large delete-protection saves
   * inside the fresh window can legitimately fail the second one with
   * VersionStoreFullError until the first leaves the window. The op fails
   * and keeps its file; that is the intended trade (no unprotected trash).
   */
  private async makeRoom(needed: number, nowMs: number): Promise<void> {
    if (this.totalBytes + needed <= this.maxTotalBytes) return;
    const evictable = [...(this.inventory?.values() ?? [])]
      .filter((c) => c.stampMs < nowMs - FRESH_MS)
      .sort((a, b) => -newestFirst(a, b));
    const evictableBytes = evictable.reduce((sum, c) => sum + c.size, 0);
    const pinned = this.totalBytes - evictableBytes;
    if (pinned !== 0 && pinned + needed > this.maxTotalBytes) {
      throw new VersionStoreFullError(needed, this.maxTotalBytes);
    }
    // Evict down to `target` stored bytes. Fitting the new copy needs
    // totalBytes <= cap - needed (fitGoal); beyond that, free a margin so the
    // following saves skip this sort. Eviction never goes past what fitting
    // requires on account of the margin: the margin is only taken while at
    // least min(fitGoal, margin) bytes of history remain, so a large copy
    // (needed > 0.9 * cap) evicts just what it needs and keeps the rest.
    const margin = Math.floor(this.maxTotalBytes * EVICTION_MARGIN_RATIO);
    const fitGoal = this.maxTotalBytes - needed;
    const target = Math.max(fitGoal - margin, Math.min(fitGoal, margin));
    for (const copy of evictable) {
      if (this.totalBytes <= target) break;
      try {
        await this.removeCopy(copy);
      } catch {
        // could not free this one; the cap check below decides
      }
    }
    if (this.totalBytes + needed <= this.maxTotalBytes) return;
    if (this.totalBytes === 0) return;
    throw new VersionStoreFullError(needed, this.maxTotalBytes);
  }

  private addToInventory(copy: Copy): void {
    const inv = this.inventory ?? (this.inventory = new Map<string, Copy>());
    const previous = inv.get(copy.fullPath);
    if (previous) this.removeFromInventory(previous);
    inv.set(copy.fullPath, copy);
    this.totalBytes += copy.size;
    const key = keyOf(copy.side, copy.relPath);
    const list = this.byPath.get(key);
    if (!list) {
      this.byPath.set(key, [copy]);
      return;
    }
    // Sorted newest first; equal stamps keep the later insertion in front.
    let i = 0;
    while (i < list.length && newestFirst(list[i]!, copy) < 0) i++;
    list.splice(i, 0, copy);
  }

  private removeFromInventory(copy: Copy): void {
    if (!this.inventory?.delete(copy.fullPath)) return;
    this.totalBytes -= copy.size;
    const key = keyOf(copy.side, copy.relPath);
    const list = this.byPath.get(key);
    if (!list) return;
    const at = list.indexOf(copy);
    if (at !== -1) list.splice(at, 1);
    if (list.length === 0) this.byPath.delete(key);
  }

  private setInventory(copies: readonly Copy[]): void {
    this.inventory = new Map();
    this.byPath = new Map();
    this.totalBytes = 0;
    for (const c of copies) this.addToInventory(c);
  }

  /**
   * Build the in-memory view once. A failed build leaves the inventory
   * unbuilt and throws: the next save retries, and meanwhile saves fail
   * safe (the caller's op fails and keeps its file) rather than growing
   * the store with no cap and no dedup.
   */
  private async ensureInventory(): Promise<void> {
    if (this.inventory) return;
    const adapter = this.app.vault.adapter;
    try {
      if (!(await adapter.exists(this.root))) {
        this.setInventory([]);
      } else {
        const days = (await adapter.list(this.root)).folders.map(baseName);
        this.setInventory(await this.inventoryOnDisk(days));
      }
    } catch (err) {
      // Every save (and so every delete-local and merge) fails until this
      // succeeds; the op failure only shows a count, so say why here.
      this.logger?.error(
        `version store: inventory build failed, safety copies cannot be saved until it succeeds: ${String(err)}`,
      );
      throw err;
    }
    this.inventoryJustBuilt = true;
  }

  /** Collect every file under `dir` (recursive), as paths relative to `base`. */
  private async walkFiles(adapter: DataAdapter, dir: string, base: string): Promise<string[]> {
    const out: string[] = [];
    const listed = await adapter.list(dir);
    for (const file of listed.files) out.push(file.slice(base.length + 1));
    for (const folder of listed.folders) out.push(...(await this.walkFiles(adapter, folder, base)));
    return out;
  }

  /** Inventory the copies under the given day folders. */
  private async inventoryOnDisk(days: readonly string[], background = false): Promise<Copy[]> {
    const adapter = this.app.vault.adapter;
    const copies: Copy[] = [];
    for (const day of days) {
      const dayDir = `${this.root}/${day}`;
      for (const timeFolder of (await adapter.list(dayDir)).folders) {
        const time = baseName(timeFolder);
        for (const sideFolder of (await adapter.list(timeFolder)).folders) {
          const side = baseName(sideFolder);
          for (const relPath of await this.walkFiles(adapter, sideFolder, sideFolder)) {
            const fullPath = `${sideFolder}/${relPath}`;
            // A stat that throws fails the whole build (SEC-14): an unknown
            // size must not count as 0 bytes, or the cap would loosen. The
            // caller retries (the next save). A copy that is gone by now
            // (stat answers null) holds no bytes and is left out.
            if (background && this.pendingSaves > 0) throw new PruneYielded();
            let size: number | undefined;
            try {
              size = (await adapter.stat(fullPath))?.size;
            } catch (err) {
              // Name the copy: this message is what the failed op reports.
              throw new Error(
                `version store: cannot read the size of ${fullPath} (${err instanceof Error ? err.message : String(err)})`,
                { cause: err },
              );
            }
            if (size === undefined) continue;
            copies.push({ fullPath, day, time, side, relPath, size, stampMs: stampMsOf(day, time) });
          }
        }
      }
    }
    return copies;
  }

  /**
   * Enforce retention: age, per-path count, aggregate size. Self-throttled
   * (at most hourly unless many saves happened). Best effort.
   */
  prune(): Promise<void> {
    return this.locked(() => this.pruneLocked(true));
  }

  /**
   * One prune pass. `background` passes (prune()) yield to queued saves.
   * The pass does not count as done (lastPruneAt stays due, so the next
   * save retries it) when it threw or when any copy could not be removed.
   */
  private async pruneLocked(background = false): Promise<void> {
    const wasPruneAt = this.lastPruneAt;
    const wasSaves = this.savesSincePrune;
    const wasJustBuilt = this.inventoryJustBuilt && this.inventory !== null;
    let failed: boolean;
    try {
      failed = await this.pruneRun(background);
    } catch (err) {
      if (err instanceof PruneYielded) {
        this.lastPruneAt = wasPruneAt;
        this.savesSincePrune = wasSaves;
        this.inventoryJustBuilt = wasJustBuilt;
        return;
      }
      this.lastPruneAt = this.retryAt();
      throw err;
    }
    if (failed) {
      // The memory view is exact after the attempted removals, so the retry
      // can reuse it instead of walking the disk on every save.
      this.lastPruneAt = this.retryAt();
      this.inventoryJustBuilt = this.inventory !== null;
    }
  }

  /** lastPruneAt value that makes the next prune due PRUNE_RETRY_MS from now. */
  private retryAt(): number {
    return this.now().getTime() - PRUNE_INTERVAL_MS + PRUNE_RETRY_MS;
  }

  /** Returns true when some copy or day folder that should go could not be removed. */
  private async pruneRun(background: boolean): Promise<boolean> {
    const nowMs = this.now().getTime();
    // The just-built inventory is only trustworthy for the first prune
    // decision after the build; a throttled prune must not leave it
    // flagged, or a later prune would reuse a stale view.
    const reuseInventory = this.inventoryJustBuilt && this.inventory !== null;
    this.inventoryJustBuilt = false;
    if (
      nowMs - this.lastPruneAt < PRUNE_INTERVAL_MS &&
      this.savesSincePrune < PRUNE_SAVE_THRESHOLD
    ) {
      return false;
    }
    this.lastPruneAt = nowMs;
    this.savesSincePrune = 0;

    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.root))) {
      this.setInventory([]);
      return false;
    }
    const listed = await adapter.list(this.root);
    const cutoff = localDayString(new Date(nowMs - RETENTION_DAYS * 24 * 3600 * 1000));
    const days: string[] = [];
    const expired: string[] = [];
    for (const folder of listed.folders) {
      const name = baseName(folder);
      if (/^\d{4}-\d{2}-\d{2}$/.test(name) && name < cutoff) {
        expired.push(folder);
      } else {
        days.push(name);
      }
    }

    // Intentional, bounded undercount: expired day folders are not in `days`,
    // so their copies are left out of the inventory even while their rmdir
    // below keeps failing. totalBytes then undercounts by those copies' size
    // until the retry (at most PRUNE_RETRY_MS). They are expired (> 30 days)
    // data, so the looser cap in that window is acceptable.
    const keepDays = new Set(days);
    const copies = reuseInventory
      ? [...(this.inventory?.values() ?? [])].filter((c) => keepDays.has(c.day))
      : await this.inventoryOnDisk(days, background);
    // The disk is the truth: re-seat the in-memory view, then drop from
    // it whatever is evicted below.
    this.setInventory(copies);

    // Fresh copies are never evicted (see FRESH_MS).
    const evictable = (c: Copy): boolean => c.stampMs < nowMs - FRESH_MS;
    // One undeletable copy (permission, lock) must not stop the rest.
    let failed = false;
    // Expired day folders go only now, after the last yield point (the
    // inventory walk): a yielded pass leaves them and their inventory
    // entries alone, so the view never lists copies whose folders are gone.
    // Like a copy, an undeletable folder is skipped and counts as failed.
    for (const folder of expired) {
      try {
        await adapter.rmdir(folder, true);
      } catch {
        failed = true;
      }
    }
    const evict = async (c: Copy): Promise<void> => {
      try {
        await this.removeCopy(c);
      } catch {
        failed = true;
      }
    };

    // Per (relPath, side): newest MAX_COPIES_PER_PATH survive.
    const groups = new Map<string, Copy[]>();
    for (const copy of copies) {
      const key = keyOf(copy.side, copy.relPath);
      const group = groups.get(key);
      if (group) group.push(copy);
      else groups.set(key, [copy]);
    }
    for (const group of groups.values()) {
      group.sort(newestFirst);
      for (const old of group.slice(MAX_COPIES_PER_PATH)) {
        if (evictable(old)) await evict(old);
      }
    }

    // Aggregate cap: evict the globally oldest survivors first.
    if (this.totalBytes <= this.maxTotalBytes) return failed;
    const survivors = [...(this.inventory?.values() ?? [])].sort((a, b) => -newestFirst(a, b));
    for (const copy of survivors) {
      if (this.totalBytes <= this.maxTotalBytes) break;
      if (evictable(copy)) await evict(copy);
    }
    return failed;
  }
}
