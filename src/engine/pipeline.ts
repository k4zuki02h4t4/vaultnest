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
  deleteLocalCount: number;
  deleteRemoteCount: number;
  emptiedCount: number;
}

export function planWithGuards(
  triplets: readonly FileTriplet[],
  mode: PlanMode,
  totals: { localTotal: number; remoteTotal: number },
  thresholds: MassDeletionThresholds = DEFAULT_MASS_DELETION_THRESHOLDS,
  moves?: { caseInsensitive: boolean; hints?: MoveHints },
): { ops: Operation[]; safety: PlanSafety } {
  const planned = planSync(triplets, mode);
  // Renames become moves before the guards count anything: a move is
  // not a deletion (MOVE-SPEC 4.4).
  const ops = moves ? pairMoves(planned, triplets, moves) : planned;
  const deletion = checkMassDeletion(ops, totals, thresholds);
  const emptying = checkMassEmptying(triplets, thresholds);
  return {
    ops,
    safety: {
      requiresConfirmation: deletion.requiresConfirmation || emptying.requiresConfirmation,
      reasons: [...deletion.reasons, ...emptying.reasons],
      deleteLocalCount: deletion.deleteLocalCount,
      deleteRemoteCount: deletion.deleteRemoteCount,
      emptiedCount: emptying.emptiedCount,
    },
  };
}
