/**
 * Wraps a settings-page action (SHARE-SPEC 12) with the checks every one
 * of them needs, and always redraws the page afterwards.
 *
 * The redraw also runs on the early returns: a toggle the user just
 * flipped must be shown from the real setting when nothing was applied.
 * The dependencies are injected so that every path can be tested.
 */
export interface GuardedActionDeps {
  /** The current service, or null when not connected. */
  getService(): { isResolving(): boolean } | null;
  /** Shows a notice; `timeoutMs` is omitted for the default. */
  notify(key: "notice.notConnected" | "notice.busy" | "notice.resolutionFailed", timeoutMs?: number): void;
  /** Rebuilds the settings page now. */
  force(): void;
}

export function makeGuardedAction(
  deps: GuardedActionDeps,
): (fn: () => Promise<void>) => Promise<void> {
  return async (fn) => {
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
      try {
        await fn();
      } catch {
        deps.notify("notice.resolutionFailed", 8000);
      }
    } finally {
      deps.force();
    }
  };
}
