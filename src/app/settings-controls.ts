/**
 * Pure parts of the declarative settings page: the plain boolean
 * controls, and which rows exist for a given state. Kept free of the
 * Obsidian runtime so tests can cover them.
 */

import type { BusyKind } from "./busy-state";
import type { SyncStatus } from "./sync-service";

/** Settings controls that can show their own loading state. */
export type BusyControlId =
  | "connection"
  | "sharing.enable"
  | "sharing.paused"
  | "resetLink"
  | "trustLocal"
  | "repairMarker"
  | "sharing.markerLost"
  | "sharing.triggerKey"
  | "sharing.pending"
  | "sharing.list"
  | "sharing.revokeAll"
  | "sharing.scopeMissing";

/**
 * Which running kinds each control shows as its loading state. The reauth
 * button has none: scope-upgrade loads on the connection control.
 */
export const CONTROL_LOADING_KINDS: Readonly<Record<BusyControlId, readonly BusyKind[]>> = {
  connection: ["connect", "scope-upgrade", "disconnect"],
  "sharing.enable": ["sharing-enable", "sharing-disable"],
  "sharing.paused": ["sharing-resume"],
  resetLink: ["reset-link"],
  trustLocal: ["trust-local"],
  repairMarker: ["repair-marker"],
  "sharing.markerLost": ["restore-marker"],
  "sharing.triggerKey": ["trigger-key"],
  "sharing.pending": ["approve-batch"],
  "sharing.list": ["list-shares"],
  "sharing.revokeAll": ["revoke-all"],
  "sharing.scopeMissing": [],
};

/** The running kind whose loading `control` shows, or null when it shows none. */
export function loadingKindFor(control: BusyControlId, running: readonly BusyKind[]): BusyKind | null {
  const kinds = CONTROL_LOADING_KINDS[control];
  return running.find((k) => kinds.includes(k)) ?? null;
}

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

/**
 * The sync status line shown in the status bar and in the settings page.
 * One construction for both, so the two can never drift.
 *
 * "idle" alone cannot tell "never ran", "ran, nothing to do" and "ran,
 * but deferred" apart, so it also shows when the last run finished and
 * how much it deferred.
 */
export function formatSyncStatus(
  status: SyncStatus,
  detail: string | undefined,
  lastSyncAt: Date | null,
  deferredCount: number,
): string {
  let text = `Vault Nest: ${status}${detail ? ` (${detail})` : ""}`;
  if (status === "idle") {
    const parts: string[] = [];
    if (lastSyncAt) {
      const hh = String(lastSyncAt.getHours()).padStart(2, "0");
      const mm = String(lastSyncAt.getMinutes()).padStart(2, "0");
      parts.push(`last ${hh}:${mm}`);
    }
    if (deferredCount > 0) parts.push(`deferred ${deferredCount}`);
    if (parts.length > 0) text += ` · ${parts.join(" · ")}`;
  }
  return text;
}

/**
 * How the progress bar looks for a status. The engine reports no
 * done/total counts during a run, so syncing is indeterminate.
 */
export type ProgressBarState = "indeterminate" | "full" | "empty";

export function progressBarStateFor(status: SyncStatus): ProgressBarState {
  if (status === "syncing") return "indeterminate";
  if (status === "idle") return "full";
  return "empty";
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
  /** Running operations whose host row must stay drawn until they end. */
  restoreMarkerRunning: boolean;
  sharingResumeRunning: boolean;
  approveBatchRunning: boolean;
}

export type RowId =
  | "connection"
  | "syncStatus"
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
  ["syncStatus", whenConnected()],
  ["autoSync", whenConnected()],
  ["paused", whenConnected()],
  ["resetLink", whenConnected()],
  ["trustLocal", whenConnected()],
  ["repairMarker", whenConnected()],
  ["sharing.heading", whenConnected((c) => c.hasSharing)],
  ["sharing.encryption", whenConnected((c) => c.hasSharing && c.shareBlockedByEncryption)],
  ["sharing.enable", whenConnected((c) => c.hasSharing)],
  ["sharing.scopeMissing", whenConnected((c) => c.hasSharing && c.sharingScopeBlocked)],
  ["sharing.markerLost", whenConnected((c) => c.hasSharing && c.sharingOn && (c.sharingMarkerLost || c.restoreMarkerRunning))],
  ["sharing.paused", whenConnected((c) => c.hasSharing && c.sharingOn && (c.sharingPaused || c.sharingResumeRunning))],
  ["sharing.triggerKey", whenConnected((c) => c.hasSharing && c.sharingOn)],
  ["sharing.pending", whenConnected((c) => c.hasSharing && c.sharingOn && (c.hasPendingBatches || c.approveBatchRunning))],
  ["sharing.list", whenConnected((c) => c.hasSharing && c.sharingOn)],
  ["sharing.revokeAll", whenConnected((c) => c.hasSharing && c.sharingOn)],
  ["support.heading", () => true],
  ["debugLog", () => true],
];

/** Ids of the rows drawn for this state, in page order. */
export function visibleRows(c: RowContext): RowId[] {
  return ROW_PLAN.filter(([, show]) => show(c)).map(([id]) => id);
}

/** Whether one row is drawn for this state; visibleRows stays the single source. */
export function isRowShown(c: RowContext, id: RowId): boolean {
  return visibleRows(c).includes(id);
}

/** Rows that are definitions of their own; the two headings are group headings. */
export type DefinitionRowId = Exclude<RowId, "sharing.heading" | "support.heading">;

/** Definition rows of the sharing group. */
export type SharingRowId = Extract<DefinitionRowId, `sharing.${string}`>;

/** A definition with its visibility predicate attached. */
export type PlannedDefinition<D> = D & { visible: () => boolean };

export interface PlannedGroup<D> {
  type: "group";
  heading: string;
  visible: () => boolean;
  items: PlannedDefinition<D>[];
}

export type PlannedItem<D> = PlannedDefinition<D> | PlannedGroup<D>;

export interface PageParts<D> {
  /**
   * One definition per plan row. The compiler enforces that every
   * DefinitionRowId has a definition here and that no other key exists.
   * It does not enforce that planPageDefinitions places each row in the
   * layout, or in ROW_PLAN's order: tests/settings-definitions.test.ts
   * checks that.
   */
  rows: Record<DefinitionRowId, D>;
  headings: { sharing: string; support: string };
  context: () => RowContext;
}

/**
 * The page layout. Every definition leaves here with a `visible` predicate
 * from the plan: Obsidian draws a definition without one unconditionally,
 * which let rows that need a connection show while disconnected. Any
 * `visible` on an input definition is replaced, so the plan is the only
 * source.
 */
export function planPageDefinitions<D extends { visible?: unknown }>(parts: PageParts<D>): PlannedItem<D>[] {
  const { rows, context } = parts;
  const shown = (id: RowId): (() => boolean) => () => isRowShown(context(), id);
  const row = (id: DefinitionRowId): PlannedDefinition<D> => ({ ...rows[id], visible: shown(id) });
  return [
    row("connection"),
    row("syncStatus"),
    row("autoSync"),
    row("paused"),
    row("resetLink"),
    row("trustLocal"),
    row("repairMarker"),
    {
      type: "group",
      heading: parts.headings.sharing,
      visible: shown("sharing.heading"),
      items: [
        row("sharing.encryption"),
        row("sharing.enable"),
        row("sharing.scopeMissing"),
        row("sharing.markerLost"),
        row("sharing.paused"),
        row("sharing.triggerKey"),
        row("sharing.pending"),
        row("sharing.list"),
        row("sharing.revokeAll"),
      ],
    },
    {
      type: "group",
      heading: parts.headings.support,
      visible: shown("support.heading"),
      items: [row("debugLog")],
    },
  ];
}
