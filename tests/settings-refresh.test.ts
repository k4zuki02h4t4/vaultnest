import { describe, expect, it } from "vitest";
import { formatSyncStatus } from "../src/app/settings-controls";
import {
  SettingsRefreshGate,
  computeSettingsSnapshot,
  type RefreshTimers,
  type SnapshotSettings,
  type SnapshotState,
} from "../src/app/settings-refresh";

const baseSettings = (): SnapshotSettings => ({
  autoSync: true,
  pausedOnThisDevice: false,
  debugLog: false,
  sharingEnabled: false,
  sharingConfirmed: false,
  sharingScopeBlocked: false,
  sharingLastSeen: { paused: false },
});
const baseState = (): SnapshotState => ({
  connected: true,
  authBroken: false,
  triggerKey: "share",
  hasService: true,
  hasSharing: true,
  shareBlockedByEncryption: false,
  sharingMarkerLost: false,
  pendingShareBatches: [["a", 1]],
});

describe("computeSettingsSnapshot: sync status", () => {
  const at = (syncStatusText?: string): string =>
    computeSettingsSnapshot(baseSettings(), { ...baseState(), syncStatusText });
  const T1 = new Date(2026, 11, 7, 10, 0);
  const T2 = new Date(2026, 11, 7, 10, 5);
  const idleAt = (lastSyncAt: Date | null, deferred: number): string =>
    at(formatSyncStatus("idle", undefined, lastSyncAt, deferred));

  it("changes when the status text changes", () => {
    const idle = at(formatSyncStatus("idle", undefined, null, 0));
    expect(at(formatSyncStatus("syncing", undefined, null, 0))).not.toBe(idle);
    expect(at(formatSyncStatus("error", "a", null, 0))).not.toBe(
      at(formatSyncStatus("error", "b", null, 0)),
    );
    expect(at(formatSyncStatus("idle", undefined, null, 0))).toBe(idle);
  });

  it("changes when only the idle extras (last sync time, deferred count) change", () => {
    expect(idleAt(T1, 0)).not.toBe(idleAt(T2, 0));
    expect(idleAt(T1, 0)).not.toBe(idleAt(T1, 3));
    expect(idleAt(T1, 3)).toBe(idleAt(T1, 3));
  });
});

describe("computeSettingsSnapshot", () => {
  const base = computeSettingsSnapshot(baseSettings(), baseState());

  it("is stable for equal input", () => {
    expect(computeSettingsSnapshot(baseSettings(), baseState())).toBe(base);
  });

  const settingChanges: Array<[string, Partial<SnapshotSettings>]> = [
    ["autoSync", { autoSync: false }],
    ["pausedOnThisDevice", { pausedOnThisDevice: true }],
    ["debugLog", { debugLog: true }],
    ["sharingEnabled", { sharingEnabled: true }],
    ["sharingConfirmed", { sharingConfirmed: true }],
    ["sharingScopeBlocked", { sharingScopeBlocked: true }],
    ["sharingLastSeen.paused", { sharingLastSeen: { paused: true } }],
  ];
  for (const [name, change] of settingChanges) {
    it(`changes when ${name} changes`, () => {
      expect(computeSettingsSnapshot({ ...baseSettings(), ...change }, baseState())).not.toBe(base);
    });
  }

  const stateChanges: Array<[string, Partial<SnapshotState>]> = [
    ["connected", { connected: false }],
    ["authBroken", { authBroken: true }],
    ["triggerKey", { triggerKey: "other" }],
    ["hasService", { hasService: false }],
    ["hasSharing", { hasSharing: false }],
    ["shareBlockedByEncryption", { shareBlockedByEncryption: true }],
    ["sharingMarkerLost", { sharingMarkerLost: true }],
    ["pending batch count", { pendingShareBatches: [["a", 2]] }],
    ["pending batch key", { pendingShareBatches: [["b", 1]] }],
  ];
  for (const [name, change] of stateChanges) {
    it(`changes when ${name} changes`, () => {
      expect(computeSettingsSnapshot(baseSettings(), { ...baseState(), ...change })).not.toBe(base);
    });
  }

  it("ignores fields the page does not show", () => {
    const extra = { ...baseSettings(), somethingElse: 42, sharingLastSeen: { paused: false, x: 1 } };
    const extraState = { ...baseState(), noise: "y" };
    expect(computeSettingsSnapshot(extra, extraState)).toBe(base);
  });

  it("treats a missing sharingLastSeen as not paused", () => {
    expect(computeSettingsSnapshot({ ...baseSettings(), sharingLastSeen: null }, baseState())).toBe(
      base,
    );
  });
});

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
  return { timers, flush: () => pending.splice(0).forEach((f) => f()), pending };
}

function setup(open = true) {
  const f = fakeTimers();
  const state = { v: "a", open, rebuilds: 0 };
  const gate: SettingsRefreshGate = new SettingsRefreshGate(
    () => {
      state.rebuilds++;
      gate.noteDrawn();
    },
    () => state.v,
    () => state.open,
    0,
    f.timers,
  );
  gate.noteDrawn();
  return { f, state, gate };
}

describe("SettingsRefreshGate", () => {
  it("skips the rebuild when the visible state is unchanged", () => {
    const { f, state, gate } = setup();
    gate.request();
    f.flush();
    expect(state.rebuilds).toBe(0);
  });

  it("coalesces a burst of requests into one rebuild", () => {
    const { f, state, gate } = setup();
    state.v = "b";
    gate.request();
    gate.request();
    gate.request();
    expect(f.pending.length).toBe(1);
    f.flush();
    expect(state.rebuilds).toBe(1);
  });

  it("does not rebuild again for the same state", () => {
    const { f, state, gate } = setup();
    state.v = "b";
    gate.request();
    f.flush();
    gate.request();
    f.flush();
    expect(state.rebuilds).toBe(1);
  });

  it("skips while the page is not shown", () => {
    const { f, state, gate } = setup(false);
    state.v = "b";
    gate.request();
    f.flush();
    expect(state.rebuilds).toBe(0);
  });

  it("force rebuilds even when the page is closed or nothing changed (spec)", () => {
    const { state, gate } = setup(false);
    gate.force();
    expect(state.rebuilds).toBe(1);
    state.open = true;
    gate.force();
    expect(state.rebuilds).toBe(2);
  });

  it("does not rebuild when the state changed and came back while pending", () => {
    const { f, state, gate } = setup();
    state.v = "b";
    gate.request();
    state.v = "a";
    f.flush();
    expect(state.rebuilds).toBe(0);
  });

  it("recovers after a rebuild throws", () => {
    const f = fakeTimers();
    let v = "a";
    let fail = true;
    let rebuilds = 0;
    const gate: SettingsRefreshGate = new SettingsRefreshGate(
      () => {
        rebuilds++;
        if (fail) throw new Error("boom");
        gate.noteDrawn();
      },
      () => v,
      () => true,
      0,
      f.timers,
    );
    gate.noteDrawn();
    v = "b";
    gate.request();
    expect(() => f.flush()).toThrow("boom");
    fail = false;
    gate.request(); // not stuck behind the failed timer
    expect(f.pending.length).toBe(1);
    f.flush();
    expect(rebuilds).toBe(2);
    gate.request();
    f.flush();
    expect(rebuilds).toBe(2);
  });

  it("defaults to a 300 ms delay", () => {
    const delays: number[] = [];
    const gate = new SettingsRefreshGate(
      () => {},
      () => "x",
      () => true,
      undefined,
      {
        set: (_fn, ms) => {
          delays.push(ms);
          return 0;
        },
        clear: () => {},
      },
    );
    gate.request();
    expect(delays).toEqual([300]);
  });

  it("force rebuilds at once and drops a pending request", () => {
    const { f, state, gate } = setup();
    state.v = "b";
    gate.request();
    gate.force();
    expect(state.rebuilds).toBe(1);
    f.flush();
    expect(state.rebuilds).toBe(1);
  });
});
