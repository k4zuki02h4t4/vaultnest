/**
 * Core data types for the sync engine.
 *
 * The engine works on three snapshots of the same path:
 *  - base:   the last state both sides agreed on (stored per device)
 *  - local:  what is currently in the vault on this device
 *  - remote: what is currently on the provider
 *
 * All comparisons use our own SHA-256 hash of the plaintext content,
 * never a provider-specific hash (see PLAN.md section 5.3).
 */

export interface PresentFile {
  /** SHA-256 (hex) of the plaintext content. */
  hash: string;
  size: number;
  /** Provider revision id. Only meaningful for remote and base snapshots. */
  rev?: string;
  /** Local modification time (ms since epoch). Local snapshot only. */
  mtime?: number;
}

/** null means "the file does not exist on this side". */
export type FileSnapshot = PresentFile | null;

export interface FileTriplet {
  /** Normalized vault-relative path (see paths.ts). */
  path: string;
  base: FileSnapshot;
  local: FileSnapshot;
  remote: FileSnapshot;
  /**
   * True when the base body is available locally (the cached markdown
   * body), which is required to attempt a three-way merge. Fetching the
   * base body from provider revisions (PLAN.md 9.1 step 2) is future work.
   */
  baseContentAvailable: boolean;
  /**
   * True when the path does not participate in sync on either side (over
   * the size limit, excluded, or a name collision). Distinct from
   * "absent": the planner must emit no operation for such paths, so an
   * unscanned file can never look deleted.
   */
  localBlocked?: boolean;
}

export type Operation =
  | { type: "upload-new"; path: string }
  | { type: "upload-update"; path: string; expectRev?: string }
  | { type: "download"; path: string; expectRev?: string }
  | { type: "delete-local"; path: string }
  | { type: "delete-remote"; path: string; expectRev?: string }
  | { type: "merge"; path: string; expectRev?: string }
  /**
   * Both sides hold different content and no merge is possible.
   * Resolution rule: the local file stays canonical (uploaded with a rev
   * check) and the remote body is saved locally as a conflict copy, so no
   * content is ever lost (invariant I1).
   */
  | { type: "conflict"; path: string; expectRev?: string }
  /** Contents already agree; only the base record advances. */
  | { type: "converge"; path: string }
  /** Both sides deleted the file; forget the base record. */
  | { type: "drop-base"; path: string }
  /**
   * A local rename, carried to the remote as a move (review/MOVE-SPEC.md):
   * replaces the pair delete-remote(from) + upload-new(path), so the
   * remote file keeps its identity (and its shared link). expectRev is
   * the planned rev of the remote file at `from`.
   */
  | { type: "move-remote"; path: string; from: string; expectRev?: string };

export type PlanMode =
  /** Regular sync with a valid base. */
  | "normal"
  /**
   * First contact between a local vault and a remote folder (or the base
   * was lost, invariant I5). Deletions are never planned in this mode.
   */
  | "initial-integration";
