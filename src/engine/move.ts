import { normalizePath, pathKey } from "./paths";
import type { FileTriplet, Operation } from "./types";

/**
 * Move detection (review/MOVE-SPEC.md chapter 3): a planned pair
 * delete-remote(A) + upload-new(B) becomes one move-remote(A -> B),
 * so the remote file keeps its identity — and its shared link
 * (SHARE-SPEC chapter 7, case 5).
 *
 * Two sources pair a delete with an upload:
 *  1. the rename journal (Obsidian's rename events), which also
 *     covers a rename followed by an edit before the sync;
 *  2. content hashes, but only when the hash is unique among the
 *     candidates on both sides and the file is not empty.
 */

export interface MoveHints {
  /** The renamed-to path recorded for a vanished path, if any. */
  renamedTo(from: string): string | null;
}

export const NO_MOVE_HINTS: MoveHints = { renamedTo: () => null };

export function pairMoves(
  ops: readonly Operation[],
  triplets: readonly FileTriplet[],
  options: { caseInsensitive: boolean; hints?: MoveHints },
): Operation[] {
  const keyOf = (p: string): string =>
    options.caseInsensitive ? pathKey(p) : normalizePath(p);
  const byPath = new Map(triplets.map((t) => [t.path, t]));

  const deletes = new Map<string, Extract<Operation, { type: "delete-remote" }>>();
  const uploads = new Map<string, Extract<Operation, { type: "upload-new" }>>();
  for (const op of ops) {
    const t = byPath.get(op.path);
    if (!t || t.localBlocked) continue;
    if (op.type === "delete-remote" && t.base && t.remote && !t.local) {
      deletes.set(keyOf(op.path), op);
    } else if (op.type === "upload-new" && !t.base && !t.remote && t.local) {
      // An upload-new WITH a base is a resurrection (changed locally,
      // deleted remotely), never the arriving half of a rename.
      uploads.set(keyOf(op.path), op);
    }
  }
  if (deletes.size === 0 || uploads.size === 0) return [...ops];

  const pairs = new Map<string, { from: string; expectRev?: string }>(); // upload key -> source
  const pairedDeletes = new Set<string>();

  // 1. The rename journal.
  for (const [dKey, del] of deletes) {
    const to = options.hints?.renamedTo(del.path);
    if (!to) continue;
    const uKey = keyOf(to);
    if (!uploads.has(uKey) || pairs.has(uKey)) continue;
    pairs.set(uKey, { from: del.path, expectRev: del.expectRev });
    pairedDeletes.add(dKey);
  }

  // 2. Unique content hashes among the remaining candidates.
  const delByHash = new Map<string, string[]>();
  for (const [dKey, del] of deletes) {
    if (pairedDeletes.has(dKey)) continue;
    const t = byPath.get(del.path);
    if (!t?.base || t.base.size === 0) continue;
    const list = delByHash.get(t.base.hash) ?? [];
    list.push(dKey);
    delByHash.set(t.base.hash, list);
  }
  const upByHash = new Map<string, string[]>();
  for (const [uKey, up] of uploads) {
    if (pairs.has(uKey)) continue;
    const t = byPath.get(up.path);
    if (!t?.local || t.local.size === 0) continue;
    const list = upByHash.get(t.local.hash) ?? [];
    list.push(uKey);
    upByHash.set(t.local.hash, list);
  }
  for (const [hash, dKeys] of delByHash) {
    const uKeys = upByHash.get(hash);
    if (dKeys.length !== 1 || !uKeys || uKeys.length !== 1) continue;
    const dKey = dKeys[0]!;
    const uKey = uKeys[0]!;
    const del = deletes.get(dKey)!;
    pairs.set(uKey, { from: del.path, expectRev: del.expectRev });
    pairedDeletes.add(dKey);
  }

  if (pairs.size === 0) return [...ops];
  const out: Operation[] = [];
  for (const op of ops) {
    if (op.type === "delete-remote" && pairedDeletes.has(keyOf(op.path))) continue;
    if (op.type === "upload-new") {
      const src = pairs.get(keyOf(op.path));
      if (src) {
        out.push({ type: "move-remote", path: op.path, from: src.from, expectRev: src.expectRev });
        continue;
      }
    }
    out.push(op);
  }
  return out;
}

interface JournalEntry {
  from: string;
  to: string;
  folder: boolean;
  seq: number;
}

export const JOURNAL_LIMIT = 1000;

/**
 * Rename journal (MOVE-SPEC 3.3): "old path -> new path" pairs from
 * Obsidian's rename events, in memory only. Chains collapse (A->B,
 * B->C is A->C) and a rename back to the start cancels the entry.
 * Folder renames are prefix mappings.
 */
export class RenameJournal implements MoveHints {
  private entries: JournalEntry[] = [];
  private seq = 0;

  constructor(private readonly caseInsensitive: () => boolean = () => true) {}

  private key(p: string): string {
    return this.caseInsensitive() ? pathKey(p) : normalizePath(p);
  }

  /** Record one rename event. */
  record(oldPath: string, newPath: string, isFolder = false): void {
    const from = normalizePath(oldPath);
    const to = normalizePath(newPath);
    if (from === to) return;
    this.seq += 1;
    const fromKey = this.key(from);
    // Chain: entries that ended at `from` (or under it, for a folder)
    // now end at `to`.
    let chained = false;
    for (const e of this.entries) {
      const eTo = this.key(e.to);
      if (eTo === fromKey) {
        e.to = to;
        e.seq = this.seq;
        if (e.folder === isFolder) chained = true;
      } else if (isFolder && eTo.startsWith(`${fromKey}/`)) {
        e.to = `${to}${e.to.slice(from.length)}`;
        e.seq = this.seq;
      }
    }
    // A chain that returned to where it started is no rename at all.
    this.entries = this.entries.filter((e) => this.key(e.from) !== this.key(e.to));
    if (!chained) this.entries.push({ from, to, folder: isFolder, seq: this.seq });
    this.evict();
  }

  /**
   * Bound the journal. Oldest file entries go first: one folder hint
   * stands for every child under it, so losing it (before the children
   * are processed) costs far more pairings than losing a file hint
   * (audit run-4 A6e). Folder hints go only when no file entry is left
   * to drop, so the bound still holds. A dropped hint just means no
   * pairing: delete + upload, as before.
   */
  private evict(): void {
    let excess = this.entries.length - JOURNAL_LIMIT;
    if (excess <= 0) return;
    const kept: JournalEntry[] = [];
    // The entry just recorded is last. It is never the one dropped, or a
    // journal full of folder hints would starve every new file rename.
    const last = this.entries.length - 1;
    this.entries.forEach((e, i) => {
      if (excess > 0 && !e.folder && i !== last) excess -= 1;
      else kept.push(e);
    });
    // Still over the bound: no older file hint is left, so drop the oldest
    // folder hints (the just-recorded entry is at the end and stays).
    this.entries = excess > 0 ? kept.slice(excess) : kept;
  }

  renamedTo(path: string): string | null {
    const p = normalizePath(path);
    const k = this.key(p);
    let folderHit: string | null = null;
    for (const e of this.entries) {
      const eFrom = this.key(e.from);
      if (!e.folder && eFrom === k) return e.to;
      if (e.folder && k.startsWith(`${eFrom}/`) && folderHit === null) {
        folderHit = `${e.to}${p.slice(e.from.length)}`;
      }
    }
    return folderHit;
  }

  /** Sequence mark taken at the start of a run. */
  mark(): number {
    return this.seq;
  }

  /**
   * Forget entries recorded before `mark` that the finished run had
   * nothing pending for: neither a delete of the old path nor an
   * upload of the new one was planned. Entries recorded during the
   * run are kept for the next one.
   */
  prune(mark: number, plannedOps: readonly Operation[]): void {
    const touched = new Set<string>();
    for (const op of plannedOps) {
      if (op.type === "delete-remote" || op.type === "upload-new") touched.add(this.key(op.path));
      // A planned move IS the pair (the planner replaced it). Keep the
      // entry: if the move had to be replanned (rev changed,
      // destination taken), the next run can still pair it; after a
      // successful move the entry finds nothing next run and goes.
      if (op.type === "move-remote") {
        touched.add(this.key(op.from));
        touched.add(this.key(op.path));
      }
    }
    this.entries = this.entries.filter((e) => {
      if (e.seq > mark) return true;
      if (e.folder) {
        const fk = this.key(e.from);
        const tk = this.key(e.to);
        for (const t of touched) {
          if (t.startsWith(`${fk}/`) || t.startsWith(`${tk}/`)) return true;
        }
        return false;
      }
      return touched.has(this.key(e.from)) || touched.has(this.key(e.to));
    });
  }

  get size(): number {
    return this.entries.length;
  }
}
