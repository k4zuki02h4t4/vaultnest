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
 * Store a boolean control and persist. This is what the classic page's
 * bool() helper does on change: set the field, then save.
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

/** Rows in page order, with the condition under which each is drawn. */
export const ROW_PLAN: ReadonlyArray<readonly [RowId, (c: RowContext) => boolean]> = [
  ["connection", () => true],
  ["autoSync", () => true],
  ["paused", () => true],
  ["resetLink", () => true],
  ["trustLocal", () => true],
  ["repairMarker", () => true],
  ["sharing.heading", (c) => c.hasSharing],
  ["sharing.encryption", (c) => c.hasSharing && c.shareBlockedByEncryption],
  ["sharing.enable", (c) => c.hasSharing],
  ["sharing.scopeMissing", (c) => c.hasSharing && c.sharingScopeBlocked],
  ["sharing.markerLost", (c) => c.hasSharing && c.sharingOn && c.sharingMarkerLost],
  ["sharing.paused", (c) => c.hasSharing && c.sharingOn && c.sharingPaused],
  ["sharing.triggerKey", (c) => c.hasSharing && c.sharingOn],
  ["sharing.pending", (c) => c.hasSharing && c.sharingOn && c.hasPendingBatches],
  ["sharing.list", (c) => c.hasSharing && c.sharingOn],
  ["sharing.revokeAll", (c) => c.hasSharing && c.sharingOn],
  ["support.heading", () => true],
  ["debugLog", () => true],
];

/** Ids of the rows drawn for this state, in page order. */
export function visibleRows(c: RowContext): RowId[] {
  return ROW_PLAN.filter(([, show]) => show(c)).map(([id]) => id);
}
