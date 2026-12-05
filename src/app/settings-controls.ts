/**
 * Pure parts of the declarative settings page: the plain boolean
 * controls, and which rows exist for a given state. Kept free of the
 * Obsidian runtime so tests can cover them.
 */

/** Settings keys drawn as plain toggles (`control` definitions). */
export const BOOL_CONTROL_KEYS = ["autoSync", "pausedOnThisDevice", "debugLog"] as const;
export type BoolControlKey = (typeof BOOL_CONTROL_KEYS)[number];

export function isBoolControlKey(key: string): key is BoolControlKey {
  return (BOOL_CONTROL_KEYS as readonly string[]).includes(key);
}

/** Current value of a boolean control. */
export function readBoolControl(settings: Record<BoolControlKey, boolean>, key: BoolControlKey): boolean {
  return settings[key];
}

/**
 * Store a boolean control and persist: set the field, then save.
 */
export async function writeBoolControl(
  settings: Record<BoolControlKey, boolean>,
  key: BoolControlKey,
  value: boolean,
  save: () => Promise<void>,
): Promise<void> {
  settings[key] = value;
  await save();
}

/** State the row visibility depends on. */
export interface RowContext {
  /**
   * A token is stored (the live TokenPresence state). Fail-safe: when the
   * state is unknown or the token store is unreadable this is false, so
   * only the connection row (the way back) and the Support rows show.
   */
  connected: boolean;
  hasSharing: boolean;
  /** sharingEnabled && sharingConfirmed */
  sharingOn: boolean;
  shareBlockedByEncryption: boolean;
  sharingScopeBlocked: boolean;
  sharingMarkerLost: boolean;
  sharingPaused: boolean;
  hasPendingBatches: boolean;
}

export type RowId =
  | "connection"
  | "autoSync"
  | "paused"
  | "resetLink"
  | "trustLocal"
  | "repairMarker"
  | "sharing.heading"
  | "sharing.encryption"
  | "sharing.enable"
  | "sharing.scopeMissing"
  | "sharing.markerLost"
  | "sharing.paused"
  | "sharing.triggerKey"
  | "sharing.pending"
  | "sharing.list"
  | "sharing.revokeAll"
  | "support.heading"
  | "debugLog";

/** Rows that need a stored token; without one only connection + support show. */
const whenConnected =
  (show: (c: RowContext) => boolean = () => true) =>
  (c: RowContext): boolean =>
    c.connected && show(c);

/** Rows in page order, with the condition under which each is drawn. */
export const ROW_PLAN: ReadonlyArray<readonly [RowId, (c: RowContext) => boolean]> = [
  ["connection", () => true],
  ["autoSync", whenConnected()],
  ["paused", whenConnected()],
  ["resetLink", whenConnected()],
  ["trustLocal", whenConnected()],
  ["repairMarker", whenConnected()],
  ["sharing.heading", whenConnected((c) => c.hasSharing)],
  ["sharing.encryption", whenConnected((c) => c.hasSharing && c.shareBlockedByEncryption)],
  ["sharing.enable", whenConnected((c) => c.hasSharing)],
  ["sharing.scopeMissing", whenConnected((c) => c.hasSharing && c.sharingScopeBlocked)],
  ["sharing.markerLost", whenConnected((c) => c.hasSharing && c.sharingOn && c.sharingMarkerLost)],
  ["sharing.paused", whenConnected((c) => c.hasSharing && c.sharingOn && c.sharingPaused)],
  ["sharing.triggerKey", whenConnected((c) => c.hasSharing && c.sharingOn)],
  ["sharing.pending", whenConnected((c) => c.hasSharing && c.sharingOn && c.hasPendingBatches)],
  ["sharing.list", whenConnected((c) => c.hasSharing && c.sharingOn)],
  ["sharing.revokeAll", whenConnected((c) => c.hasSharing && c.sharingOn)],
  ["support.heading", () => true],
  ["debugLog", () => true],
];

/** Ids of the rows drawn for this state, in page order. */
export function visibleRows(c: RowContext): RowId[] {
  return ROW_PLAN.filter(([, show]) => show(c)).map(([id]) => id);
}
