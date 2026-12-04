import { describe, expect, it, vi } from "vitest";
import { TokenPresence } from "../src/app/token-presence";
import { SettingsRefreshGate, type RefreshTimers } from "../src/app/settings-refresh";

describe("TokenPresence", () => {
  it("starts absent and does not request a redraw", () => {
    const request = vi.fn();
    const p = new TokenPresence(async () => null, request);
    expect(p.present).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("refresh() after a token appears (connect) updates and requests a redraw", async () => {
    let token: unknown = null;
    const request = vi.fn();
    const p = new TokenPresence(async () => token, request);
    token = { access: "t" };
    expect(await p.refresh()).toBe(true);
    expect(p.present).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("set(false) after connected (disconnect) updates and requests a redraw", async () => {
    const request = vi.fn();
    const p = new TokenPresence(async () => ({}), request);
    await p.refresh();
    request.mockClear();
    p.set(false);
    expect(p.present).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not request when the value is unchanged", async () => {
    const request = vi.fn();
    const p = new TokenPresence(async () => ({}), request);
    await p.refresh();
    await p.refresh();
    p.set(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("a connect/disconnect redraw passes the real gate (snapshot differs)", async () => {
    const pending: Array<() => void> = [];
    const timers: RefreshTimers = {
      set: (fn) => (pending.push(fn), pending.length),
      clear: () => {},
    };
    const rebuild = vi.fn();
    let present: TokenPresence;
    const gate = new SettingsRefreshGate(rebuild, () => String(present.present), () => true, 0, timers);
    present = new TokenPresence(async () => ({}), () => gate.request());
    gate.noteDrawn();

    await present.refresh(); // connect
    pending.shift()!();
    expect(rebuild).toHaveBeenCalledTimes(1);

    gate.noteDrawn();
    present.set(false); // disconnect
    pending.shift()!();
    expect(rebuild).toHaveBeenCalledTimes(2);
  });
});
