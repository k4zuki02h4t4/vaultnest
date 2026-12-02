import { isMarkdownFile } from "./paths";
import type { FileTriplet, Operation, PlanMode } from "./types";

/**
 * The planner is a pure function: (base, local, remote) -> operations.
 * It performs no I/O, so the decision table (PLAN.md section 7.2) can be
 * tested exhaustively and a dry-run preview is free.
 *
 * Safety rules encoded here:
 *  - delete x changed  -> the changed side wins, nothing is lost (I1)
 *  - both changed, same content -> converge (only the base advances)
 *  - both changed, different content, no base body -> conflict copy,
 *    never an automatic merge without a base (PLAN.md section 7.2)
 *  - in "initial-integration" mode deletions are never planned (I5)
 */
export function planSync(triplets: readonly FileTriplet[], mode: PlanMode): Operation[] {
  const ops: Operation[] = [];
  for (const t of triplets) {
    const op = planFile(t, mode);
    if (op) ops.push(op);
  }
  return ops;
}

function planFile(t: FileTriplet, mode: PlanMode): Operation | null {
  // A path that exists locally but does not participate (oversized,
  // excluded) must never cause a deletion or an overwrite anywhere.
  if (t.localBlocked) return null;

  const op = planFileWithBase(t, t.base);
  if (mode === "initial-integration" && op && isDeletion(op)) {
    // Initial integration never deletes (I5). With a valid base the op is
    // computed from real state (so one-sided changes still move), but any
    // deletion the normal rules would emit is suppressed.
    return null;
  }
  return op;
}

function isDeletion(op: Operation): boolean {
  return op.type === "delete-local" || op.type === "delete-remote" || op.type === "drop-base";
}

function planFileWithBase(t: FileTriplet, base: FileTriplet["base"]): Operation | null {
  const { local, remote, path } = t;

  if (!local && !remote) {
    return base ? { type: "drop-base", path } : null;
  }

  if (local && !remote) {
    if (!base) return { type: "upload-new", path };
    if (local.hash === base.hash) {
      // Synced before, untouched locally, gone remotely: remote deletion.
      return { type: "delete-local", path };
    }
    // Local changed while remote deleted: keep the changed side (I1).
    return { type: "upload-new", path };
  }

  if (!local && remote) {
    if (!base) return { type: "download", path, expectRev: remote.rev };
    if (remote.hash === base.hash) {
      // Synced before, untouched remotely, gone locally: local deletion.
      return { type: "delete-remote", path, expectRev: remote.rev };
    }
    // Remote changed while local deleted: keep the changed side (I1).
    return { type: "download", path, expectRev: remote.rev };
  }

  // Both sides present (the branches above consumed every other case).
  if (!local || !remote) return null;
  if (!base) {
    if (local.hash === remote.hash) return { type: "converge", path };
    // Created independently on both sides: no base, so no merge.
    return { type: "conflict", path, expectRev: remote.rev };
  }

  const localChanged = local.hash !== base.hash;
  const remoteChanged = remote.hash !== base.hash;

  if (!localChanged && !remoteChanged) return null;
  if (localChanged && !remoteChanged) {
    return { type: "upload-update", path, expectRev: remote.rev };
  }
  if (!localChanged && remoteChanged) {
    return { type: "download", path, expectRev: remote.rev };
  }
  // Both changed.
  if (local.hash === remote.hash) return { type: "converge", path };
  if (isMarkdownFile(path) && t.baseContentAvailable) {
    return { type: "merge", path, expectRev: remote.rev };
  }
  return { type: "conflict", path, expectRev: remote.rev };
}
