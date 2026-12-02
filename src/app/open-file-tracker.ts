import { pathKey } from "../engine/paths";

/**
 * Tracks, per vault path, whether an editor holds changes that
 * autosave has not flushed to disk yet.
 *
 * The verdict is event-based: a path is dirty when the last
 * editor-change for it is newer than the last flush (a vault modify
 * event, which is how autosave and vault-mediated writes surface).
 * The previous design compared the live buffer text with the disk
 * text; on mobile an untouched buffer does not reliably equal the
 * disk text, so pulls into an open file were deferred forever
 * (field fix F-3). Event ordering has no such dependency on how the
 * editor represents its text.
 *
 * The verdict is a hint, not a gate: before writing into an open
 * file, sync asks the view to save (which is ground truth for that
 * view's own state), and this tracker covers what leaves cannot —
 * editors outside the leaf tree, whose changes no leaf can flush.
 * Correctness never rests on the ordering alone (discussion
 * round 1, 2026-12-02).
 *
 * Keys are folded with pathKey (NFC + case fold), the same rule
 * the planner uses for case-insensitive providers, so a verdict
 * cannot miss over a spelling difference (review SEN-25). Two
 * files differing only by case on a case-sensitive file system
 * would share an entry; the consequence is at worst an extra save
 * or a conservative defer, both safe.
 *
 * Sequence numbers come from a single monotonic counter, so "newer"
 * is an ordering fact, never a wall-clock guess.
 */
export class OpenFileTracker {
  private seq = 0;
  private editorChangeAt = new Map<string, number>();
  private flushedAt = new Map<string, number>();
  /** Paths absent from one pruneExcept call; dropped on the second. */
  private absentOnce = new Set<string>();

  /** An editor showing this path changed (typing, programmatic edits). */
  noteEditorChange(path: string): void {
    const key = pathKey(path);
    this.absentOnce.delete(key);
    this.editorChangeAt.set(key, ++this.seq);
  }

  /**
   * The file's on-disk content caught up with its editors: autosave
   * flushed, or sync itself wrote the file through the vault.
   */
  noteFlushed(path: string): void {
    const key = pathKey(path);
    this.absentOnce.delete(key);
    this.flushedAt.set(key, ++this.seq);
  }

  /** True when an editor change is newer than the last flush. */
  isDirty(path: string): boolean {
    const key = pathKey(path);
    const changed = this.editorChangeAt.get(key) ?? 0;
    const flushed = this.flushedAt.get(key) ?? 0;
    return changed > flushed;
  }

  /** The file is gone (deleted): drop its state. */
  forget(path: string): void {
    const key = pathKey(path);
    this.editorChangeAt.delete(key);
    this.flushedAt.delete(key);
    this.absentOnce.delete(key);
  }

  /**
   * The file was renamed: move its state to the new path. Unflushed
   * edits belong to the file, not to its name — clearing the state
   * here would mark a dirty editor as saved (discussion round 1).
   * When the new path already has state, the newer event of each
   * kind wins.
   */
  rename(from: string, to: string): void {
    const fromKey = pathKey(from);
    const toKey = pathKey(to);
    if (fromKey === toKey) return;
    const changed = this.editorChangeAt.get(fromKey);
    const flushed = this.flushedAt.get(fromKey);
    this.forget(from);
    // Arriving at the new path is activity there too: reset its
    // prune grace (review SEN-31).
    this.absentOnce.delete(toKey);
    if (changed !== undefined) {
      this.editorChangeAt.set(toKey, Math.max(changed, this.editorChangeAt.get(toKey) ?? 0));
    }
    if (flushed !== undefined) {
      this.flushedAt.set(toKey, Math.max(flushed, this.flushedAt.get(toKey) ?? 0));
    }
  }

  /**
   * Drop state for paths no view currently shows — with a grace of
   * one call. A path must be absent from TWO successive snapshots
   * before its state goes: editors outside the leaf tree (a hover
   * popover, a canvas-embedded editor) are absent from every
   * snapshot by definition, and dropping their dirty state at the
   * first snapshot would disarm the guard that protects them
   * (review SEN-23). The grace still bounds the maps and keeps a
   * state that got stuck — an undo back to the saved text may
   * never fire a modify — from outliving its view by more than a
   * run or two (review SEN-9). Any activity on a path resets its
   * grace.
   */
  pruneExcept(openPaths: ReadonlySet<string>): void {
    const open = new Set<string>();
    for (const path of openPaths) open.add(pathKey(path));
    const keys = new Set([...this.editorChangeAt.keys(), ...this.flushedAt.keys()]);
    for (const key of keys) {
      if (open.has(key)) {
        this.absentOnce.delete(key);
      } else if (this.absentOnce.has(key)) {
        this.editorChangeAt.delete(key);
        this.flushedAt.delete(key);
        this.absentOnce.delete(key);
      } else {
        this.absentOnce.add(key);
      }
    }
  }
}
