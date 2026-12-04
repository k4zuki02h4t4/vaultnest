/**
 * "A token is stored", as last known, for the settings snapshot.
 *
 * The value is written only through `set()` (directly, or via `refresh()`
 * which reads the store). Every change asks for a settings-page redraw,
 * so a connect or disconnect cannot leave the Connect / Disconnect
 * button stale, whichever code path noticed it first.
 */
export class TokenPresence {
  private value = false;

  constructor(
    /** Reads the store; resolves to the token or null. */
    private readonly load: () => Promise<unknown | null>,
    /** Asks for a (coalesced) settings-page redraw. */
    private readonly requestRefresh: () => void,
  ) {}

  get present(): boolean {
    return this.value;
  }

  /** The only writer. Requests a redraw when the value changed. */
  set(present: boolean): void {
    if (present === this.value) return;
    this.value = present;
    this.requestRefresh();
  }

  /** Re-read the store and record the result. */
  async refresh(): Promise<boolean> {
    this.set((await this.load()) !== null);
    return this.value;
  }
}
