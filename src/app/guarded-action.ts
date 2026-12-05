/**
 * Wraps a settings-page action (SHARE-SPEC 12) with the checks every one
 * of them needs, and always redraws the page afterwards.
 *
 * The redraw also runs on the early returns: a toggle the user just
 * flipped must be shown from the real setting when nothing was applied.
 * The dependencies are injected so that every path can be tested.
 */
import type { BusyKind } from "./busy-state";

export interface GuardedActionDeps {
  /** The current service, or null when not connected. */
  getService(): { isResolving(): boolean } | null;
  /** Shows a notice; `timeoutMs` is omitted for the default. */
  notify(key: "notice.notConnected" | "notice.busy" | "notice.resolutionFailed", timeoutMs?: number): void;
  /** Rebuilds the settings page now. */
  force(): void;
  /**
   * Registers a running operation; null while another one runs
   * (BusyTracker.tryBegin). Omitted: no busy tracking.
   */
  tryBegin?(kind: BusyKind): (() => void) | null;
}

export function makeGuardedAction(
  deps: GuardedActionDeps,
): (fn: () => Promise<void>, kind?: BusyKind) => Promise<void> {
  return async (fn, kind) => {
    try {
      const service = deps.getService();
      if (!service) {
        deps.notify("notice.notConnected");
        return;
      }
      if (service.isResolving()) {
        deps.notify("notice.busy");
        return;
      }
      // Busy from here to the end of fn, success or failure. Work that fn
      // leaves running in the background registers itself (BusyTracker.hold).
      const done = kind && deps.tryBegin ? deps.tryBegin(kind) : undefined;
      if (done === null) {
        deps.notify("notice.busy");
        return;
      }
      try {
        await fn();
      } catch {
        deps.notify("notice.resolutionFailed", 8000);
      } finally {
        done?.();
      }
    } finally {
      deps.force();
    }
  };
}
