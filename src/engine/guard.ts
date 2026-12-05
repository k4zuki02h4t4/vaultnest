import type { FileTriplet, Operation } from "./types";

/**
 * Safety guards (PLAN.md section 10). Two layers:
 *  - assessSituation: "is one side's whole picture broken?" checked before
 *    a plan is even made (empty-vault detection).
 *  - checkMassDeletion: "is the finished plan dangerous?" checked before
 *    execution. Automatic sync never bypasses it. It judges only deletions
 *    nobody was seen making (unwitnessed); deletions the user made in this
 *    vault propagate silently.
 */

export interface SituationInput {
  /** True when this device holds a base from a previous successful sync. */
  hasState: boolean;
  /** Number of entries in the base (0 when hasState is false). */
  stateFileCount: number;
  /** Local file count, excluding default-excluded files. */
  localCount: number;
  /** Remote file count, excluding the marker file itself. */
  remoteCount: number;
  /** Vault id read from the remote marker file, or null when absent. */
  markerVaultId: string | null;
  /** Vault id this device remembers for the connected remote, if any. */
  expectedVaultId: string | null;
}

export type Situation =
  | { kind: "ok" }
  | { kind: "initial-upload" }
  | { kind: "initial-integration" }
  | { kind: "initial-download" }
  | { kind: "halt-local-emptied" }
  | { kind: "halt-local-shrunk" }
  | { kind: "halt-remote-missing" }
  | { kind: "halt-remote-emptied" }
  | { kind: "halt-vault-mismatch" }
  | { kind: "halt-marker-unsupported" }
  /** Another vault's content blocks the shared storage root (0.2.0
   *  folder layout; reported by the provider, never by assessSituation). */
  | { kind: "halt-layout-foreign-root" }
  /** This vault's marker was found under a different folder name:
   *  the vault was probably renamed (0.2.0 folder layout). */
  | { kind: "halt-layout-renamed"; foundFolder: string }
  /** A name conflict in the storage blocks the folder layout: a
   *  file or folder sits where migration needs to write (0.2.0). */
  | { kind: "halt-layout-blocked" };

/** Vault id reported for a marker file that exists but cannot be parsed
 *  or was not written by Vault nest. Always halts as a mismatch. */
export const INVALID_MARKER_ID = "__invalid__";

/** Vault id reported for a marker written by a newer Vault nest than this
 *  build understands (unknown formatVersion, or encryption on). Always
 *  halts; the repair action must never overwrite such a marker. */
export const UNSUPPORTED_MARKER_ID = "__unsupported__";

export function assessSituation(rawInput: SituationInput): Situation {
  // Defensive normalization: a state count without state is meaningless.
  const input: SituationInput = rawInput.hasState
    ? rawInput
    : { ...rawInput, stateFileCount: 0 };

  if (input.markerVaultId === UNSUPPORTED_MARKER_ID) {
    return { kind: "halt-marker-unsupported" };
  }
  if (input.markerVaultId === INVALID_MARKER_ID) {
    return { kind: "halt-vault-mismatch" };
  }

  if (
    input.markerVaultId !== null &&
    input.expectedVaultId !== null &&
    input.markerVaultId !== input.expectedVaultId
  ) {
    return { kind: "halt-vault-mismatch" };
  }

  if (!input.hasState) {
    if (input.localCount === 0 && input.remoteCount === 0) return { kind: "ok" };
    if (input.remoteCount === 0) return { kind: "initial-upload" };
    if (input.localCount === 0) return { kind: "initial-download" };
    return { kind: "initial-integration" };
  }

  if (input.markerVaultId === null) {
    // We synced here before but the marker is gone: the remote folder was
    // deleted or recreated. Never treat this as "delete everything local".
    return { kind: "halt-remote-missing" };
  }
  if (input.remoteCount === 0 && input.stateFileCount > 0) {
    // The marker survived but every file is gone (or the listing came back
    // empty/partial). Planning now would delete every untouched local file.
    return { kind: "halt-remote-emptied" };
  }
  if (input.localCount === 0 && input.stateFileCount > 0) {
    return { kind: "halt-local-emptied" };
  }
  if (input.stateFileCount > 0 && input.localCount * 2 < input.stateFileCount) {
    // More than half the vault vanished since the last sync (PLAN 10.2:
    // "a large drop compared with the previous sync"). Could be a real
    // cleanup, an unmounted folder, or unhydrated placeholders: ask.
    return { kind: "halt-local-shrunk" };
  }
  return { kind: "ok" };
}

export interface MassDeletionThresholds {
  count: number;
  ratio: number;
}

export const DEFAULT_MASS_DELETION_THRESHOLDS: MassDeletionThresholds = {
  count: 20,
  ratio: 0.1,
};

export interface MassDeletionReport {
  requiresConfirmation: boolean;
  /** UNWITNESSED local deletions in the plan (all delete-local ops). */
  deleteLocalCount: number;
  /** UNWITNESSED remote deletions in the plan. */
  deleteRemoteCount: number;
  /** Remote deletions whose local deletion the plugin saw happen. They
   *  never count toward the thresholds. */
  witnessedDeleteRemoteCount: number;
  /** True when the unwitnessed local deletions alone tripped a threshold. */
  deleteLocalFlagged: boolean;
  /** True when the unwitnessed remote deletions alone tripped a threshold. */
  deleteRemoteFlagged: boolean;
  reasons: string[];
}

/**
 * Mass-deletion guard, witnessed vs unwitnessed. The guard exists for
 * PHANTOM deletions: ones nobody made (a scan that undercounts, base
 * drift, a partial remote listing). So the thresholds (count and ratio,
 * per side, values unchanged) apply to the UNWITNESSED subset only:
 *  - delete-remote with a witnessed local delete (`witnessed` holds its
 *    path; see witness.ts) is explained: the user deleted it, the plugin
 *    saw it. It is counted separately and never trips the guard.
 *  - delete-remote without a witness is unwitnessed.
 *  - delete-local is unwitnessed by definition: it originates from the
 *    remote side, and nothing was seen locally.
 * With no witnesses supplied, every deletion is unwitnessed, which is
 * the behavior before witnesses existed (and the fail-safe default).
 * Ratios still divide by the side's full file count.
 */
export function checkMassDeletion(
  ops: readonly Operation[],
  totals: { localTotal: number; remoteTotal: number },
  thresholds: MassDeletionThresholds = DEFAULT_MASS_DELETION_THRESHOLDS,
  witnessed: ReadonlySet<string> = new Set<string>(),
): MassDeletionReport {
  const deleteLocalCount = ops.filter((o) => o.type === "delete-local").length;
  let deleteRemoteCount = 0;
  let witnessedDeleteRemoteCount = 0;
  for (const o of ops) {
    if (o.type !== "delete-remote") continue;
    if (witnessed.has(o.path)) witnessedDeleteRemoteCount += 1;
    else deleteRemoteCount += 1;
  }
  const reasons: string[] = [];

  const deleteLocalFlagged =
    deleteLocalCount > thresholds.count ||
    (totals.localTotal > 0 && deleteLocalCount / totals.localTotal > thresholds.ratio);
  if (deleteLocalFlagged) {
    reasons.push(
      `plan deletes ${deleteLocalCount} local files that were not deleted on this device (threshold: ${thresholds.count} files or ${Math.round(thresholds.ratio * 100)}%)`,
    );
  }
  const deleteRemoteFlagged =
    deleteRemoteCount > thresholds.count ||
    (totals.remoteTotal > 0 && deleteRemoteCount / totals.remoteTotal > thresholds.ratio);
  if (deleteRemoteFlagged) {
    reasons.push(
      `plan deletes ${deleteRemoteCount} remote files whose deletion was not seen on this device (threshold: ${thresholds.count} files or ${Math.round(thresholds.ratio * 100)}%)`,
    );
  }

  return {
    requiresConfirmation: reasons.length > 0,
    deleteLocalCount,
    deleteRemoteCount,
    witnessedDeleteRemoteCount,
    deleteLocalFlagged,
    deleteRemoteFlagged,
    reasons,
  };
}

/**
 * Companion to the deletion guard: a plan that overwrites many files with
 * empty content is just as destructive (a crash or unhydrated placeholders
 * can zero out a vault). Counts files that were non-empty at the base and
 * are now empty on exactly one side, which the plan would propagate.
 */
export function checkMassEmptying(
  triplets: readonly FileTriplet[],
  thresholds: MassDeletionThresholds = DEFAULT_MASS_DELETION_THRESHOLDS,
): {
  requiresConfirmation: boolean;
  emptiedCount: number;
  /** Emptied in this vault (would overwrite the remote copy). */
  emptiedLocalCount: number;
  /** Emptied in the remote (would overwrite this vault's copy). */
  emptiedRemoteCount: number;
  reasons: string[];
} {
  let emptiedCount = 0;
  let emptiedLocalCount = 0;
  let emptiedRemoteCount = 0;
  for (const t of triplets) {
    if (!t.base || t.base.size === 0) continue;
    const localEmptied = t.local !== null && t.local.size === 0 && t.remote?.hash === t.base.hash;
    const remoteEmptied =
      t.remote !== null && t.remote.size === 0 && t.local?.hash === t.base.hash;
    if (localEmptied) emptiedLocalCount += 1;
    if (remoteEmptied) emptiedRemoteCount += 1;
    if (localEmptied || remoteEmptied) emptiedCount += 1;
  }
  const total = triplets.length;
  const reasons: string[] = [];
  if (
    emptiedCount > thresholds.count ||
    (total > 0 && emptiedCount / total > thresholds.ratio)
  ) {
    reasons.push(
      `plan overwrites ${emptiedCount} previously non-empty files with empty content (threshold: ${thresholds.count} files or ${Math.round(thresholds.ratio * 100)}%)`,
    );
  }
  return {
    requiresConfirmation: reasons.length > 0,
    emptiedCount,
    emptiedLocalCount,
    emptiedRemoteCount,
    reasons,
  };
}
