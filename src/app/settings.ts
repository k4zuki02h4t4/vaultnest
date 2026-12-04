import { isValidTriggerKey } from "../share/props";
import { parseSharingMarker, type PendingSharingMarker, type SharingMarker } from "./marker";

export interface VaultNestSettings {
  /** Debug log gate. Defaults to off; instrumentation stays in place. */
  debugLog: boolean;
  autoSync: boolean;
  /**
   * Coexistence mode (PLAN.md 12.2): this device does not sync because
   * another method (Dropbox app, Dropsync, ...) manages this vault here.
   * Stored per device; never synced.
   */
  pausedOnThisDevice: boolean;
  /** Debounce after the last edit before syncing (PLAN.md 8.2). */
  debounceSeconds: number;
  maxFileSizeMb: number;
  massDeletionCount: number;
  massDeletionRatio: number;
  // ---- note sharing, per device (SHARE-SPEC 12.1) ----
  /** The share phase runs on this device. Off by default. */
  sharingEnabled: boolean;
  /** This device passed the enable confirmation (SHARE-SPEC 12.2). */
  sharingConfirmed: boolean;
  /** Approved candidates exempt from the guards, "kind:pathKey" (6.5). */
  sharingApproved: string[];
  /** The next run is the first since enabling (create guard exempt). */
  sharingFirstRun: boolean;
  /** The marker's "sharing" object as last seen, to detect its loss (12.1). */
  sharingLastSeen: SharingMarker | null;
  /**
   * A marker change not yet written (offline), applied before the phase.
   * A pending resume carries the generation of the pause it lowers (12.1).
   */
  sharingPendingMarker: PendingSharingMarker | null;
  /** The token lacks the sharing scopes; cleared by a new token (9.2). */
  sharingScopeBlocked: boolean;
  /**
   * "Same state, no repeat" notices already shown on this device
   * (12.3): an invalid publish, a non-public link, a creation that keeps
   * failing. Kept across restarts; an entry is dropped when its state
   * ends, so the state coming back is reported again.
   */
  sharingNotified: string[];
}

export const DEFAULT_SETTINGS: VaultNestSettings = {
  debugLog: false,
  autoSync: true,
  pausedOnThisDevice: false,
  debounceSeconds: 2,
  maxFileSizeMb: 50,
  massDeletionCount: 20,
  massDeletionRatio: 0.1,
  sharingEnabled: false,
  sharingConfirmed: false,
  sharingApproved: [],
  sharingFirstRun: false,
  sharingLastSeen: null,
  sharingPendingMarker: null,
  sharingScopeBlocked: false,
  sharingNotified: [],
};

/** Drop this device's sharing state when the feature is turned off (12.1, 6.5). */
export function clearSharingDeviceState(s: VaultNestSettings): void {
  s.sharingEnabled = false;
  s.sharingConfirmed = false;
  s.sharingApproved = [];
  s.sharingFirstRun = false;
  s.sharingNotified = [];
}

const MAX_APPROVED = 10_000;
/** Bound on remembered notices; the oldest go first. */
export const MAX_NOTIFIED = 2_000;

function stringList(v: unknown, max: number): string[] {
  return Array.isArray(v)
    ? (v as unknown[]).filter((x): x is string => typeof x === "string" && x.length < 4096).slice(-max)
    : [];
}

function sanitizePendingMarker(v: unknown): PendingSharingMarker | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: PendingSharingMarker = {};
  if (typeof o["triggerKey"] === "string" && isValidTriggerKey(o["triggerKey"])) {
    out.triggerKey = o["triggerKey"];
  }
  if (typeof o["paused"] === "boolean") out.paused = o["paused"];
  // The resumed pause's generation only means something with paused:false.
  if (out.paused === false && typeof o["resumes"] === "string" && o["resumes"].length <= 256) {
    out.resumes = o["resumes"];
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Build the effective settings from whatever loadData() returned.
 * data.json lives inside the vault, so its content is not trusted:
 * every field is type- and range-checked, and anything missing,
 * mistyped, non-finite, or out of range falls back to the shipped
 * default. This matters most for the safety thresholds — a hostile or
 * corrupt value (1e999, {}, a string) must never silently widen the
 * mass-deletion guard or the file-size cap (audit A-3).
 *
 * The guard thresholds have no settings UI yet, so until one exists a
 * file-provided value may only make a guard STRICTER than the shipped
 * default, never looser: the defaults are the ceilings. (A future UI
 * can offer looser values as a deliberate, visible choice.) The
 * file-size cap is a memory bound — file bodies are held whole — so
 * it is capped well below what a phone could not hold.
 * Unknown keys are dropped, so fields removed from the shape do not
 * persist.
 */
export function sanitizeSettings(loaded: unknown): VaultNestSettings {
  const src: Record<string, unknown> =
    loaded !== null && typeof loaded === "object"
      ? (loaded as Record<string, unknown>)
      : {};
  const bool = (key: keyof VaultNestSettings): boolean => {
    const v = src[key];
    return typeof v === "boolean" ? v : (DEFAULT_SETTINGS[key] as boolean);
  };
  const num = (
    key: keyof VaultNestSettings,
    ok: (v: number) => boolean,
  ): number => {
    const v = src[key];
    return typeof v === "number" && Number.isFinite(v) && ok(v)
      ? v
      : (DEFAULT_SETTINGS[key] as number);
  };
  return {
    debugLog: bool("debugLog"),
    autoSync: bool("autoSync"),
    pausedOnThisDevice: bool("pausedOnThisDevice"),
    debounceSeconds: num("debounceSeconds", (v) => v >= 0 && v <= 3600),
    maxFileSizeMb: num("maxFileSizeMb", (v) => v > 0 && v <= 200),
    massDeletionCount: num(
      "massDeletionCount",
      (v) =>
        Number.isInteger(v) && v >= 0 && v <= DEFAULT_SETTINGS.massDeletionCount,
    ),
    massDeletionRatio: num(
      "massDeletionRatio",
      (v) => v >= 0 && v <= DEFAULT_SETTINGS.massDeletionRatio,
    ),
    sharingEnabled: bool("sharingEnabled"),
    // Confirmation without enablement is meaningless; never trust one
    // without the other.
    sharingConfirmed: bool("sharingEnabled") && bool("sharingConfirmed"),
    sharingApproved: Array.isArray(src["sharingApproved"])
      ? (src["sharingApproved"] as unknown[])
          .filter((v): v is string => typeof v === "string" && v.length < 4096)
          .slice(0, MAX_APPROVED)
      : [],
    sharingFirstRun: bool("sharingFirstRun"),
    sharingLastSeen: parseSharingMarker(src["sharingLastSeen"]),
    sharingPendingMarker: sanitizePendingMarker(src["sharingPendingMarker"]),
    sharingScopeBlocked: bool("sharingScopeBlocked"),
    sharingNotified: stringList(src["sharingNotified"], MAX_NOTIFIED),
  };
}
