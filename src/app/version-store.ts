import type { App, DataAdapter } from "obsidian";
import type { VersionSink } from "../engine/executor";
import { sha256Hex } from "../engine/hash";
import { localDayString, normalizePath } from "../engine/paths";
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
 * Copies younger than this are never evicted: a merge saves its two
 * copies under two separate save() calls, each of which may trigger a
 * prune, so "just saved" must survive at least the pair (review N1).
 */
const PRUNE_GRACE_MS = 10 * 60 * 1000;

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

/** Parse a copy's day ("YYYY-MM-DD") and time ("HHMMSS") folders. */
const stampMsOf = (day: string, time: string): number => {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const t = /^(\d{2})(\d{2})(\d{2})$/.exec(time);
  if (!d || !t) return 0;
  return new Date(+d[1]!, +d[2]! - 1, +d[3]!, +t[1]!, +t[2]!, +t[3]!).getTime();
};

const baseName = (p: string): string => p.split("/").pop() ?? "";

/** Newest first by (day, time). */
const newestFirst = (a: Copy, b: Copy): number =>
  a.day !== b.day ? (a.day < b.day ? 1 : -1) : a.time !== b.time ? (a.time < b.time ? 1 : -1) : 0;

/**
 * Keeps pre-merge versions inside the plugin's own config folder (never
 * synced, PLAN.md 9.2) so an automatic merge can be undone by hand.
 * Layout: <configDir>/plugins/vaultnest/versions/<day>/<time>/<side>/<path>
 * The time folder keeps two merges of the same note on one day from
 * overwriting each other (review N10).
 *
 * Retention (audit run-3 C-4): copies expire after RETENTION_DAYS, at most
 * MAX_COPIES_PER_PATH are kept per (path, side), the whole store is capped
 * at maxTotalBytes (oldest evicted first), and a save identical to the
 * newest existing copy is skipped.
 *
 * `now` and `maxTotalBytes` are injectable for tests; production uses the
 * defaults.
 */
export class FileVersionStore implements VersionSink {
  private lastPruneAt = 0;
  private savesSincePrune = 0;
  /**
   * Copies written since the last prune ran. A prune never evicts
   * these: a merge saves the local and remote copies back to back, and
   * the prune the second save triggers must not remove the first
   * (audit run-3 C-4, review N1).
   */
  private savedSincePrune = new Set<string>();

  constructor(
    private readonly app: App,
    private readonly now: () => Date = () => new Date(),
    private readonly maxTotalBytes: number = MAX_TOTAL_BYTES,
  ) {}

  private get root(): string {
    return normalizePath(`${this.app.vault.configDir}/plugins/vaultnest/versions`);
  }

  async save(path: string, side: "local" | "remote", bytes: Uint8Array): Promise<void> {
    if (await this.isDuplicateOfNewest(path, side, bytes)) return;
    const now = this.now();
    const stamp = [
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");
    const target = normalizePath(
      `${this.root}/${localDayString(now)}/${stamp}/${side}/${path}`,
    );
    await ensureParentDir(this.app.vault.adapter, target);
    const data = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    await this.app.vault.adapter.writeBinary(target, data);
    this.savedSincePrune.add(target);
    this.savesSincePrune++;
    try {
      await this.prune();
    } catch {
      // housekeeping must never fail a save
    }
  }

  /**
   * True when the newest stored copy of (path, side) has the same content.
   * Any error means "not known to be a duplicate": the copy gets written.
   */
  private async isDuplicateOfNewest(
    path: string,
    side: "local" | "remote",
    bytes: Uint8Array,
  ): Promise<boolean> {
    try {
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(this.root))) return false;
      const days = (await adapter.list(this.root)).folders.map(baseName).sort().reverse();
      for (const day of days) {
        const times = (await adapter.list(`${this.root}/${day}`)).folders
          .map(baseName)
          .sort()
          .reverse();
        for (const time of times) {
          const candidate = normalizePath(`${this.root}/${day}/${time}/${side}/${path}`);
          if (!(await adapter.exists(candidate))) continue;
          const existing = new Uint8Array(await adapter.readBinary(candidate));
          return (await sha256Hex(existing)) === (await sha256Hex(bytes));
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  /** Collect every file under `dir` (recursive), as paths relative to `base`. */
  private async walkFiles(adapter: DataAdapter, dir: string, base: string): Promise<string[]> {
    const out: string[] = [];
    const listed = await adapter.list(dir);
    for (const file of listed.files) out.push(file.slice(base.length + 1));
    for (const folder of listed.folders) out.push(...(await this.walkFiles(adapter, folder, base)));
    return out;
  }

  /**
   * Enforce retention: age, per-path count, aggregate size. Self-throttled
   * (at most hourly unless many saves happened). Best effort.
   */
  async prune(): Promise<void> {
    const nowMs = this.now().getTime();
    if (
      nowMs - this.lastPruneAt < PRUNE_INTERVAL_MS &&
      this.savesSincePrune < PRUNE_SAVE_THRESHOLD
    ) {
      return;
    }
    this.lastPruneAt = nowMs;
    this.savesSincePrune = 0;
    // Copies saved since the previous prune are exempt from this one's
    // eviction (see savedSincePrune); saves landing during this prune
    // collect into the fresh set and stay exempt for the next one.
    const exempt = this.savedSincePrune;
    this.savedSincePrune = new Set();

    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.root))) return;
    const listed = await adapter.list(this.root);
    const cutoff = localDayString(new Date(nowMs - RETENTION_DAYS * 24 * 3600 * 1000));
    const days: string[] = [];
    for (const folder of listed.folders) {
      const name = baseName(folder);
      if (/^\d{4}-\d{2}-\d{2}$/.test(name) && name < cutoff) {
        await adapter.rmdir(folder, true);
      } else {
        days.push(name);
      }
    }

    // Inventory the surviving copies.
    const copies: Copy[] = [];
    for (const day of days) {
      const dayDir = `${this.root}/${day}`;
      for (const timeFolder of (await adapter.list(dayDir)).folders) {
        const time = baseName(timeFolder);
        for (const sideFolder of (await adapter.list(timeFolder)).folders) {
          const side = baseName(sideFolder);
          for (const relPath of await this.walkFiles(adapter, sideFolder, sideFolder)) {
            const fullPath = `${sideFolder}/${relPath}`;
            let size = 0;
            try {
              size = (await adapter.stat(fullPath))?.size ?? 0;
            } catch {
              // an unreadable stat counts as 0 rather than aborting the prune
            }
            copies.push({ fullPath, day, time, side, relPath, size, stampMs: stampMsOf(day, time) });
          }
        }
      }
    }

    // Per (relPath, side): newest MAX_COPIES_PER_PATH survive.
    const evictable = (c: Copy): boolean =>
      !exempt.has(c.fullPath) && c.stampMs < nowMs - PRUNE_GRACE_MS;
    const groups = new Map<string, Copy[]>();
    for (const copy of copies) {
      const key = `${copy.side}\0${copy.relPath}`;
      const group = groups.get(key);
      if (group) group.push(copy);
      else groups.set(key, [copy]);
    }
    const survivors: Copy[] = [];
    for (const group of groups.values()) {
      group.sort(newestFirst);
      survivors.push(...group.slice(0, MAX_COPIES_PER_PATH));
      for (const old of group.slice(MAX_COPIES_PER_PATH)) {
        // The copies a delete/merge just preserved (I1) must not be
        // removed by the prune their own saves triggered.
        if (!evictable(old)) {
          survivors.push(old);
          continue;
        }
        await adapter.remove(old.fullPath);
      }
    }

    // Aggregate cap: evict the globally oldest survivors first.
    let total = survivors.reduce((sum, c) => sum + c.size, 0);
    if (total <= this.maxTotalBytes) return;
    survivors.sort((a, b) => -newestFirst(a, b));
    for (const copy of survivors) {
      if (total <= this.maxTotalBytes) break;
      if (!evictable(copy)) continue;
      await adapter.remove(copy.fullPath);
      total -= copy.size;
    }
  }
}
