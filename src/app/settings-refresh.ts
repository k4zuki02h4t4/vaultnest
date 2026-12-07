/**
 * Coalesces requests to rebuild the settings page.
 *
 * A full rebuild while the user is scrolling (notably on Android) tears
 * down and recreates every row, which can leave the page half-drawn.
 * Sync and share callbacks ask for a rebuild whenever something may have
 * changed, and some of them fire on every sync run. This gate
 *  - waits a short moment so that bursts become one rebuild, and
 *  - skips the rebuild if what the page shows has not changed since the
 *    last time it was drawn.
 * Actions the user took on the page itself bypass the gate with `force`.
 */
export interface RefreshTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: RefreshTimers = {
  set: (fn, ms) => window.setTimeout(fn, ms),
  clear: (h) => window.clearTimeout(h as number),
};

/** The settings fields the page shows (a subset of VaultNestSettings). */
export interface SnapshotSettings {
  autoSync: boolean;
  pausedOnThisDevice: boolean;
  debugLog: boolean;
  sharingEnabled: boolean;
  sharingConfirmed: boolean;
  sharingScopeBlocked: boolean;
  sharingLastSeen?: { paused?: boolean } | null;
}

/** Everything else the page shows: connection and service state. */
export interface SnapshotState {
  /** A token is stored (the Connect / Disconnect button). */
  connected: boolean;
  /** Authorization is known to be broken (the button shows Connect). */
  authBroken: boolean;
  triggerKey: string;
  /** False when there is no sync service. */
  hasService: boolean;
  hasSharing: boolean;
  shareBlockedByEncryption: boolean;
  sharingMarkerLost: boolean;
  pendingShareBatches: ReadonlyArray<readonly [string, number]>;
  /** Kinds of the settings operations running now (see busy-state.ts). */
  busy?: readonly string[];
  /**
   * The formatted sync status line (the sync status row and the status
   * bar). It embeds the status, its detail, the last sync time and the
   * deferred count, so any change to what the row says changes it.
   */
  syncStatusText?: string;
}

/** A string that changes exactly when what the settings page shows changes. */
export function computeSettingsSnapshot(s: SnapshotSettings, st: SnapshotState): string {
  return JSON.stringify([
    st.connected,
    st.authBroken,
    s.autoSync,
    s.pausedOnThisDevice,
    s.debugLog,
    s.sharingEnabled,
    s.sharingConfirmed,
    s.sharingScopeBlocked,
    s.sharingLastSeen?.paused ?? false,
    st.triggerKey,
    st.hasService,
    st.hasSharing,
    st.shareBlockedByEncryption,
    st.sharingMarkerLost,
    st.pendingShareBatches.map(([k, n]) => [k, n]),
    st.busy ?? [],
    st.syncStatusText ?? null,
  ]);
}

export class SettingsRefreshGate {
  private lastDrawn: string | null = null;
  private timer: unknown = null;

  constructor(
    /** Rebuilds the page. */
    private readonly rebuild: () => void,
    /** A string that changes exactly when the visible state changes. */
    private readonly snapshot: () => string,
    /** False while the page is not on screen: nothing to rebuild then. */
    private readonly isOpen: () => boolean = () => true,
    private readonly delayMs = 300,
    private readonly timers: RefreshTimers = realTimers,
    /** True while a rebuild would disturb the user (a text field has focus). */
    private readonly isUserTyping: () => boolean = () => false,
  ) {}

  private deferred = false;

  /** Call whenever the page is drawn, so later requests compare to it. */
  noteDrawn(): void {
    this.lastDrawn = this.snapshot();
  }

  /** Ask for a rebuild; it happens later, and only if something changed. */
  request(): void {
    if (this.timer !== null) return;
    this.timer = this.timers.set(() => {
      this.timer = null;
      if (!this.isOpen()) return;
      if (this.snapshot() === this.lastDrawn) return;
      if (this.isUserTyping()) {
        // Keep the request; flushDeferred() replays it once the user is done.
        this.deferred = true;
        return;
      }
      this.rebuild();
    }, this.delayMs);
  }

  /** Call when the busy state ends (focus left): replays a skipped request. */
  flushDeferred(): void {
    if (!this.deferred) return;
    this.deferred = false;
    this.request();
  }

  /**
   * Rebuild now (the user acted on the page itself). Unlike request(),
   * this neither compares snapshots nor checks isOpen: the user's own
   * control may show a value that differs from the real setting even
   * when nothing the snapshot covers changed. The rebuild callback must
   * tolerate a closed page.
   */
  force(): void {
    this.deferred = false;
    this.cancel();
    this.rebuild();
  }

  cancel(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }
}
