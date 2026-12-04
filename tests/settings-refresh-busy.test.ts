import { describe, expect, it } from "vitest";
import { SettingsRefreshGate, type RefreshTimers } from "../src/app/settings-refresh";

function fakeTimers() {
  const pending: Array<() => void> = [];
  const timers: RefreshTimers = {
    set: (fn) => {
      pending.push(fn);
      return pending.length - 1;
    },
    clear: (h) => {
      pending[h as number] = () => {};
    },
  };
  return { timers, flush: () => pending.splice(0).forEach((f) => f()) };
}

function busySetup() {
  const f = fakeTimers();
  const state = { v: "a", busy: true, rebuilds: 0 };
  const gate: SettingsRefreshGate = new SettingsRefreshGate(
    () => {
      state.rebuilds++;
      gate.noteDrawn();
    },
    () => state.v,
    () => true,
    0,
    f.timers,
    () => state.busy,
  );
  gate.noteDrawn();
  return { f, state, gate };
}

describe("SettingsRefreshGate busy deferral", () => {
  it("skips request() while busy and replays it after flushDeferred()", () => {
    const { f, state, gate } = busySetup();
    state.v = "b";
    gate.request();
    f.flush();
    expect(state.rebuilds).toBe(0);
    state.busy = false;
    gate.flushDeferred();
    f.flush();
    expect(state.rebuilds).toBe(1);
  });

  it("force() rebuilds immediately even while busy", () => {
    const { state, gate } = busySetup();
    gate.force();
    expect(state.rebuilds).toBe(1);
  });

  it("flushDeferred() without a skipped request does nothing", () => {
    const { f, state, gate } = busySetup();
    state.busy = false;
    gate.flushDeferred();
    f.flush();
    expect(state.rebuilds).toBe(0);
  });
});
