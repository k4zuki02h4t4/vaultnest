/**
 * Registry of the settings-initiated operations that are running.
 *
 * It lives on the plugin, not on the settings tab, so closing and
 * reopening the tab mid-operation still shows the operation. Every state
 * change is event-driven: an entry is added when an operation really
 * starts and removed when it finishes or fails. Nothing here uses a timer.
 */
export const BUSY_KINDS = [
  "connect",
  "scope-upgrade",
  "disconnect",
  "sharing-enable",
  "sharing-resume",
  "sharing-disable",
  "reset-link",
  "trust-local",
  "repair-marker",
  "restore-marker",
  "trigger-key",
  "approve-batch",
  "list-shares",
  "revoke-all",
] as const;
export type BusyKind = (typeof BUSY_KINDS)[number];

/** The i18n key of the label shown while `kind` runs (checked by the compiler). */
export function busyLabelKey(kind: BusyKind): `settings.busy.${BusyKind}` {
  return `settings.busy.${kind}`;
}

/**
 * Stop-type operations: what a user reaches for when something went wrong.
 * They stay usable while a background hold (the first reconciliation after
 * enabling sharing, say) is still running. Everything else is start-type
 * and refuses to overlap with anything.
 */
const STOP_KINDS: ReadonlySet<BusyKind> = new Set<BusyKind>([
  "disconnect",
  "revoke-all",
  "sharing-disable",
]);

export function isStopKind(kind: BusyKind): boolean {
  return STOP_KINDS.has(kind);
}

interface Entry {
  kind: BusyKind;
  /** A background hold: keeps the indicator, does not block stop-type operations. */
  hold: boolean;
}

export class BusyTracker {
  private readonly active = new Map<number, Entry>();
  private nextId = 1;

  /** `onChange` runs after every start and every end (asks for a redraw). */
  constructor(private readonly onChange: () => void = () => {}) {}

  private notify(): void {
    // A failing listener must never leave the tracker in a wrong state.
    try {
      this.onChange();
    } catch {
      // The redraw request is best effort.
    }
  }

  private add(kind: BusyKind, hold: boolean): () => void {
    const id = this.nextId++;
    this.active.set(id, { kind, hold });
    this.notify();
    return () => {
      if (!this.active.delete(id)) return;
      this.notify();
    };
  }

  /**
   * Register a running operation. The returned function ends it; calling
   * it again does nothing. Never refuses: use for flows that must not be
   * dropped (an authorization callback carries a single-use code).
   */
  begin(kind: BusyKind): () => void {
    return this.add(kind, false);
  }

  /**
   * Like begin(), but refuses (null) while something else is running. A
   * stop-type kind (see STOP_KINDS) refuses only for another foreground
   * operation, so it can interrupt a background hold; it registers as a
   * foreground operation, so new starts refuse while it runs.
   */
  tryBegin(kind: BusyKind): (() => void) | null {
    return this.blocks(isStopKind(kind)) ? null : this.begin(kind);
  }

  private blocks(stop: boolean): boolean {
    if (!stop) return this.active.size > 0;
    return this.isForegroundBusy();
  }

  /**
   * Keep `kind` busy until `work` settles, whether it resolves or rejects.
   * This is how a phase that continues after the click handler returned
   * (the first sharing reconciliation) stays visible. Returns a function
   * that ends the hold early.
   */
  hold(kind: BusyKind, work: Promise<unknown>): () => void {
    const done = this.add(kind, true);
    work.then(done, done);
    return done;
  }

  /** Anything running, foreground or background (the indicator). */
  isBusy(): boolean {
    return this.active.size > 0;
  }

  /** A foreground operation is running (blocks even stop-type operations). */
  isForegroundBusy(): boolean {
    for (const e of this.active.values()) if (!e.hold) return true;
    return false;
  }

  /** Distinct running kinds, oldest first. */
  kinds(): BusyKind[] {
    return [...new Set([...this.active.values()].map((e) => e.kind))];
  }
}

/** What holdAfterRun needs from the sync service. */
export interface RunSettledSource {
  whenRunSettled(): Promise<void>;
}

/**
 * The one production step for work that continues after a settings handler
 * returned: keep `kind` busy until the run just requested on `svc` is over
 * (or `svc` is disposed). Every settings flow that kicks a run goes through
 * here, so the tests that drive it pin the production wiring.
 */
export function holdAfterRun(
  busy: BusyTracker,
  svc: RunSettledSource | null | undefined,
  kind: BusyKind,
): void {
  if (svc) busy.hold(kind, svc.whenRunSettled());
}
