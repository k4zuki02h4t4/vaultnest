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
}

export const DEFAULT_SETTINGS: VaultNestSettings = {
  debugLog: false,
  autoSync: true,
  pausedOnThisDevice: false,
  debounceSeconds: 2,
  maxFileSizeMb: 50,
  massDeletionCount: 20,
  massDeletionRatio: 0.1,
};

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
  };
}
