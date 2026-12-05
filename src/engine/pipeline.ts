import {
  checkMassDeletion,
  checkMassEmptying,
  DEFAULT_MASS_DELETION_THRESHOLDS,
  type MassDeletionThresholds,
} from "./guard";
import { pairMoves, type MoveHints } from "./move";
import { planSync } from "./planner";
import type { FileTriplet, Operation, PlanMode } from "./types";

/**
 * The one path from triplets to an executable plan: planning and the
 * safety guards live together here so no caller — app or test — can
 * accidentally execute an unguarded plan (review M13). Situation
 * assessment (guard.ts) still happens before this, in the caller, because
 * it needs counts rather than triplets.
 */
export interface PlanSafety {
  requiresConfirmation: boolean;
  reasons: string[];
  emptiedCount: number;
  /** Of those: emptied in this vault / emptied in the remote. */
  emptiedLocalCount: number;
  emptiedRemoteCount: number;
  /** Unwitnessed deletions (what the thresholds judged), per side. */
  deleteLocalCount: number;
  deleteRemoteCount: number;
  /** Remote deletions explained by a witnessed local delete; never prompt. */
  witnessedDeleteRemoteCount: number;
  /** Which side's unwitnessed deletions tripped a threshold. */
  deleteLocalFlagged: boolean;
  deleteRemoteFlagged: boolean;
}

/**
 * Which delete-remote ops a witness set actually explains: the op's path
 * is in `witnessed` AND its triplet shows a real local deletion (known
 * in the base, absent locally, not merely blocked from the scan).
 * Anything else is unwitnessed, whatever the set says.
 *
 * Exported so the rule can be tested against ops the planner would never
 * produce (a delete-remote for a triplet with no base, or one that is
 * only blocked): planSync itself plans a delete-remote only for the
 * shape checked here, so through planWithGuards this check is
 * defense-in-depth that never fires; it is what keeps checkMassDeletion
 * (which trusts the set it is given) from being handed a path the
 * triplets do not support.
 *
 * The triplet map is built only when there is something to explain:
 * at least one delete-remote op and a non-empty witness set.
 */
export function explainedDeletes(
  ops: readonly Operation[],
  triplets: readonly FileTriplet[],
  witnessed: ReadonlySet<string>,
): Set<string> {
  const explained = new Set<string>();
  if (witnessed.size === 0) return explained;
  let byPath: Map<string, FileTriplet> | null = null;
  for (const op of ops) {
    if (op.type !== "delete-remote" || !witnessed.has(op.path)) continue;
    byPath ??= new Map(triplets.map((t) => [t.path, t]));
    const t = byPath.get(op.path);
    if (t && t.base !== null && t.local === null && !t.localBlocked) explained.add(op.path);
  }
  return explained;
}

/**
 * `witnessedDeletes` holds the paths whose local deletion the plugin
 * saw happen (witness.ts). The split lives here, in the one path from
 * triplets to a plan: a delete-remote counts as witnessed only when its
 * path is in that set AND its triplet shows a real local deletion
 * (explainedDeletes). Every delete-local op is
 * unwitnessed; the executor therefore copies each one to the version
 * store before trashing it (executor.ts, deleteLocal). Omitting the set
 * treats every deletion as unwitnessed.
 */
export function planWithGuards(
  triplets: readonly FileTriplet[],
  mode: PlanMode,
  totals: { localTotal: number; remoteTotal: number },
  thresholds: MassDeletionThresholds = DEFAULT_MASS_DELETION_THRESHOLDS,
  moves?: { caseInsensitive: boolean; hints?: MoveHints },
  witnessedDeletes: ReadonlySet<string> = new Set<string>(),
): { ops: Operation[]; safety: PlanSafety } {
  const planned = planSync(triplets, mode);
  // Renames become moves before the guards count anything: a move is
  // not a deletion (MOVE-SPEC 4.4).
  const ops = moves ? pairMoves(planned, triplets, moves) : planned;
  // A witness only explains a delete-remote the triplets back up.
  const explained = explainedDeletes(ops, triplets, witnessedDeletes);
  const deletion = checkMassDeletion(ops, totals, thresholds, explained);
  const emptying = checkMassEmptying(triplets, thresholds);
  return {
    ops,
    safety: {
      requiresConfirmation: deletion.requiresConfirmation || emptying.requiresConfirmation,
      reasons: [...deletion.reasons, ...emptying.reasons],
      deleteLocalCount: deletion.deleteLocalCount,
      deleteRemoteCount: deletion.deleteRemoteCount,
      witnessedDeleteRemoteCount: deletion.witnessedDeleteRemoteCount,
      deleteLocalFlagged: deletion.deleteLocalFlagged,
      deleteRemoteFlagged: deletion.deleteRemoteFlagged,
      emptiedCount: emptying.emptiedCount,
      emptiedLocalCount: emptying.emptiedLocalCount,
      emptiedRemoteCount: emptying.emptiedRemoteCount,
    },
  };
}
