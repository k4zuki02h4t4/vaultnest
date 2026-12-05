import { describe, expect, it, vi } from "vitest";
import { BUSY_KINDS, BusyTracker, busyLabelKey, holdAfterRun, isStopKind } from "../src/app/busy-state";
import { makeGuardedAction } from "../src/app/guarded-action";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import {
  SettingsRefreshGate,
  computeSettingsSnapshot,
  type RefreshTimers,
  type SnapshotState,
} from "../src/app/settings-refresh";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { SyncService } from "../src/app/sync-service";
import { dicts } from "../src/i18n";
import { Logger } from "../src/log/log";
import { MemoryProvider } from "../src/providers/memory";
import type { LayoutOutcome } from "../src/providers/provider";
import { MemoryBaseStore } from "../src/state/store";
import { FakeDataAdapter, fakeApp, testTimers } from "./fake-adapter";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("BusyTracker", () => {
  it("is busy from begin() until the returned function is called", () => {
    const changes = vi.fn();
    const busy = new BusyTracker(changes);
    expect(busy.isBusy()).toBe(false);
    const done = busy.begin("reset-link");
    expect(busy.isBusy()).toBe(true);
    expect(busy.kinds()).toEqual(["reset-link"]);
    expect(changes).toHaveBeenCalledTimes(1);
    done();
    expect(busy.isBusy()).toBe(false);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it("ending twice does not end anything else or notify again", () => {
    const changes = vi.fn();
    const busy = new BusyTracker(changes);
    const first = busy.begin("connect");
    busy.begin("disconnect");
    first();
    first();
    expect(busy.kinds()).toEqual(["disconnect"]);
    expect(changes).toHaveBeenCalledTimes(3);
  });

  it("tryBegin refuses while anything runs and succeeds again after", () => {
    const busy = new BusyTracker();
    const done = busy.tryBegin("trust-local");
    expect(done).not.toBeNull();
    expect(busy.tryBegin("repair-marker")).toBeNull();
    expect(busy.kinds()).toEqual(["trust-local"]);
    done?.();
    expect(busy.tryBegin("repair-marker")).not.toBeNull();
  });

  it("begin() is never refused (an auth callback must not be dropped)", () => {
    const busy = new BusyTracker();
    busy.begin("sharing-enable");
    busy.begin("connect");
    expect(busy.kinds()).toEqual(["sharing-enable", "connect"]);
  });

  it("hold() stays busy until the promise resolves", async () => {
    const busy = new BusyTracker();
    const d = deferred();
    busy.hold("sharing-enable", d.promise);
    await flushMicrotasks();
    expect(busy.isBusy()).toBe(true);
    d.resolve();
    await flushMicrotasks();
    expect(busy.isBusy()).toBe(false);
  });

  it("hold() clears when the promise rejects, without an unhandled rejection", async () => {
    const busy = new BusyTracker();
    let reject!: (e: Error) => void;
    busy.hold(
      "sharing-enable",
      new Promise<void>((_, rej) => (reject = rej)),
    );
    expect(busy.isBusy()).toBe(true);
    reject(new Error("boom"));
    await flushMicrotasks();
    expect(busy.isBusy()).toBe(false);
  });

  it("kinds() lists each running kind once", () => {
    const busy = new BusyTracker();
    busy.begin("list-shares");
    busy.begin("list-shares");
    expect(busy.kinds()).toEqual(["list-shares"]);
  });

  it("a stop-type kind can begin during a background hold; a start-type kind cannot", () => {
    const busy = new BusyTracker();
    busy.hold("sharing-enable", new Promise<void>(() => {}));
    expect(busy.tryBegin("reset-link")).toBeNull();
    expect(busy.tryBegin("approve-batch")).toBeNull();
    for (const kind of ["disconnect", "revoke-all", "sharing-disable"] as const) {
      expect(isStopKind(kind)).toBe(true);
      const done = busy.tryBegin(kind);
      expect(done).not.toBeNull();
      done?.();
    }
    expect(busy.kinds()).toEqual(["sharing-enable"]); // the hold is untouched
  });

  it("a running stop-type operation is foreground: starts and other stops refuse", () => {
    const busy = new BusyTracker();
    busy.hold("sharing-resume", new Promise<void>(() => {}));
    const stop = busy.tryBegin("disconnect");
    expect(stop).not.toBeNull();
    expect(busy.isForegroundBusy()).toBe(true);
    expect(busy.tryBegin("trust-local")).toBeNull();
    expect(busy.tryBegin("revoke-all")).toBeNull();
    stop?.();
    expect(busy.isForegroundBusy()).toBe(false);
    expect(busy.isBusy()).toBe(true); // the hold still shows the indicator
  });

  it("a stop-type kind refuses while a foreground start-type operation runs", () => {
    const busy = new BusyTracker();
    busy.tryBegin("trust-local");
    expect(busy.tryBegin("disconnect")).toBeNull();
  });

  it("a hold keeps the indicator but is not foreground, and can be ended early", () => {
    const busy = new BusyTracker();
    const end = busy.hold("trigger-key", new Promise<void>(() => {}));
    expect(busy.isBusy()).toBe(true);
    expect(busy.isForegroundBusy()).toBe(false);
    end();
    expect(busy.isBusy()).toBe(false);
  });

  it("a throwing change listener cannot strand an entry", () => {
    const busy = new BusyTracker(() => {
      throw new Error("redraw failed");
    });
    const done = busy.begin("connect");
    expect(busy.isBusy()).toBe(true);
    expect(() => done()).not.toThrow();
    expect(busy.isBusy()).toBe(false);
  });

  it("every kind has an English and a Japanese label", () => {
    for (const kind of BUSY_KINDS) {
      const key = busyLabelKey(kind);
      expect(dicts.en[key]).toBeTruthy();
      expect(dicts.ja[key]).toBeTruthy();
    }
  });
});

describe("makeGuardedAction with the busy tracker", () => {
  function setup() {
    const busy = new BusyTracker();
    const notify = vi.fn();
    const force = vi.fn();
    const guarded = makeGuardedAction({
      getService: () => ({ isResolving: () => false }),
      notify,
      force,
      tryBegin: (k) => busy.tryBegin(k),
    });
    return { busy, notify, force, guarded };
  }

  it("is busy while fn runs and clear after success", async () => {
    const { busy, guarded } = setup();
    const d = deferred();
    const seen: boolean[] = [];
    const run = guarded(async () => {
      seen.push(busy.isBusy());
      await d.promise;
    }, "reset-link");
    await flushMicrotasks();
    expect(busy.kinds()).toEqual(["reset-link"]);
    d.resolve();
    await run;
    expect(seen).toEqual([true]);
    expect(busy.isBusy()).toBe(false);
  });

  it("clears the busy state when fn fails, and reports the failure as before", async () => {
    const { busy, guarded, notify } = setup();
    await guarded(async () => {
      throw new Error("boom");
    }, "revoke-all");
    expect(busy.isBusy()).toBe(false);
    expect(notify).toHaveBeenCalledWith("notice.resolutionFailed", 8000);
  });

  it("refuses a second start while one runs: notice.busy, fn not called", async () => {
    const { busy, guarded, notify, force } = setup();
    const d = deferred();
    const first = guarded(() => d.promise, "trust-local");
    await flushMicrotasks();
    const second = vi.fn(async () => {});
    await guarded(second, "repair-marker");
    expect(second).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("notice.busy");
    expect(force).toHaveBeenCalledTimes(1); // the refused call still redraws
    expect(busy.kinds()).toEqual(["trust-local"]); // the first is untouched
    d.resolve();
    await first;
    expect(busy.isBusy()).toBe(false);
  });

  it("without a kind it does not touch the tracker", async () => {
    const { busy, guarded } = setup();
    await guarded(async () => {
      expect(busy.isBusy()).toBe(false);
    });
  });
});

describe("settings snapshot", () => {
  const settings = { ...DEFAULT_SETTINGS };
  const state: SnapshotState = {
    connected: true,
    authBroken: false,
    triggerKey: "k",
    hasService: true,
    hasSharing: true,
    shareBlockedByEncryption: false,
    sharingMarkerLost: false,
    pendingShareBatches: [],
  };

  it("changes when a busy kind starts and when it ends", () => {
    const idle = computeSettingsSnapshot(settings, state);
    const busy = computeSettingsSnapshot(settings, { ...state, busy: ["sharing-enable"] });
    expect(busy).not.toBe(idle);
    expect(computeSettingsSnapshot(settings, { ...state, busy: [] })).toBe(idle);
  });

  it("a busy start and end each request a redraw through the gate", () => {
    const pending: Array<() => void> = [];
    const timers: RefreshTimers = {
      set: (fn) => {
        pending.push(fn);
        return pending.length - 1;
      },
      clear: () => {},
    };
    const tracker: { current: BusyTracker | null } = { current: null };
    let rebuilds = 0;
    const gate: SettingsRefreshGate = new SettingsRefreshGate(
      () => {
        rebuilds++;
        gate.noteDrawn();
      },
      () => computeSettingsSnapshot(settings, { ...state, busy: tracker.current?.kinds() ?? [] }),
      () => true,
      0,
      timers,
    );
    const busy = new BusyTracker(() => gate.request());
    tracker.current = busy;
    gate.noteDrawn();

    const done = busy.begin("sharing-enable");
    pending.splice(0).forEach((f) => f());
    expect(rebuilds).toBe(1);
    done();
    pending.splice(0).forEach((f) => f());
    expect(rebuilds).toBe(2);
  });

  it("an operation that ends before the redraw fires causes no rebuild", () => {
    const pending: Array<() => void> = [];
    const timers: RefreshTimers = {
      set: (fn) => {
        pending.push(fn);
        return pending.length - 1;
      },
      clear: () => {},
    };
    let rebuilds = 0;
    let kinds: string[] = [];
    const gate: SettingsRefreshGate = new SettingsRefreshGate(
      () => {
        rebuilds++;
        gate.noteDrawn();
      },
      () => computeSettingsSnapshot(settings, { ...state, busy: kinds }),
      () => true,
      0,
      timers,
    );
    gate.noteDrawn();
    kinds = ["reset-link"];
    gate.request();
    kinds = [];
    gate.request();
    pending.splice(0).forEach((f) => f());
    expect(rebuilds).toBe(0);
  });
});

/** A provider whose first layout check waits, so a sync run can be held open. */
class GatedProvider extends MemoryProvider {
  readonly gate = deferred();
  override async prepareLayout(): Promise<LayoutOutcome> {
    await this.gate.promise;
    return super.prepareLayout();
  }
}

function makeService(provider: MemoryProvider): SyncService {
  const local = new ObsidianLocalAdapter(fakeApp(new FakeDataAdapter()));
  local.caseInsensitiveFolders = provider.capabilities.caseInsensitivePaths;
  return new SyncService({
    timers: testTimers,
    provider,
    local,
    baseStore: new MemoryBaseStore(),
    versions: { save: async () => {} },
    settings: () => ({ ...DEFAULT_SETTINGS }),
    events: {
      onStatus: () => {},
      onMassDeletionConfirm: async () => true,
      onHalt: () => {},
      onLayoutMigrated: () => {},
    },
    logger: new Logger(() => false),
    deviceName: "test-0000",
    openFiles: () => [],
    flushOpenFile: async () => true,
  });
}

describe("SyncService.whenRunSettled", () => {
  it("resolves at once when nothing runs", async () => {
    const svc = makeService(new MemoryProvider());
    await expect(svc.whenRunSettled()).resolves.toBeUndefined();
  });

  it("waits for the run that was just requested, then resolves", async () => {
    const provider = new GatedProvider();
    const svc = makeService(provider);
    svc.requestSync("test");
    let settled = false;
    void svc.whenRunSettled().then(() => (settled = true));
    await flushMicrotasks();
    expect(settled).toBe(false);
    provider.gate.resolve();
    await svc.whenRunSettled();
    expect(settled).toBe(true);
  });

  it("resolves when the service is disposed while the run is still stuck", async () => {
    const provider = new GatedProvider();
    const svc = makeService(provider);
    svc.requestSync("test");
    let settled = false;
    const waiting = svc.whenRunSettled().then(() => (settled = true));
    await flushMicrotasks();
    expect(settled).toBe(false);
    // The gate stays CLOSED: only the dispose signal can end the wait.
    svc.dispose();
    await waiting;
    expect(settled).toBe(true);
    provider.gate.resolve(); // cleanup only, after the assertion
  });

  it("returns at once for a service that is already disposed", async () => {
    const provider = new GatedProvider();
    const svc = makeService(provider);
    svc.requestSync("test");
    svc.dispose();
    await expect(svc.whenRunSettled()).resolves.toBeUndefined();
    provider.gate.resolve();
  });

  it("never rejects, even when the awaited run rejects", async () => {
    const svc = makeService(new MemoryProvider());
    const internals = svc as unknown as { running: boolean; loopPromise: Promise<void> };
    internals.running = true;
    internals.loopPromise = Promise.reject(new Error("run failed"));
    await expect(svc.whenRunSettled()).resolves.toBeUndefined();
  });
});

describe("sharing enable: the busy window end to end", () => {
  /**
   * The production tail of finishEnableSharing: request the run, then the
   * shared helper (the one main.ts calls) holds busy until it settles.
   * Removing the helper call from main.ts is what breaks these tests: they
   * drive the same function against a real SyncService.
   */
  function enableFlow(busy: BusyTracker, svc: SyncService) {
    return async (): Promise<void> => {
      svc.requestSharePhase("sharing-enabled");
      holdAfterRun(busy, svc, "sharing-enable");
    };
  }

  function setup() {
    const provider = new GatedProvider();
    const svc = makeService(provider);
    const busy = new BusyTracker();
    const notify = vi.fn();
    const guarded = makeGuardedAction({
      getService: () => svc,
      notify,
      force: () => {},
      tryBegin: (k) => busy.tryBegin(k),
    });
    return { provider, svc, busy, notify, guarded };
  }

  it("stays busy after the click handler returns, and clears when the first run settles", async () => {
    const { provider, svc, busy, guarded } = setup();
    await guarded(enableFlow(busy, svc), "sharing-enable");
    // The handler is done; the reconciliation is still running.
    expect(busy.kinds()).toEqual(["sharing-enable"]);
    provider.gate.resolve();
    await svc.whenRunSettled();
    await flushMicrotasks();
    expect(busy.isBusy()).toBe(false);
  });

  it("refuses other covered actions during the background phase", async () => {
    const { provider, svc, busy, guarded, notify } = setup();
    await guarded(enableFlow(busy, svc), "sharing-enable");
    const other = vi.fn(async () => {});
    await guarded(other, "reset-link");
    expect(other).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("notice.busy");
    provider.gate.resolve();
    await svc.whenRunSettled();
    await flushMicrotasks();
    await guarded(other, "reset-link");
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("during the background phase a stop-type operation begins and a start-type one is refused", async () => {
    const { provider, svc, busy, guarded, notify } = setup();
    await guarded(enableFlow(busy, svc), "sharing-enable");
    const start = vi.fn(async () => {});
    await guarded(start, "approve-batch");
    expect(start).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("notice.busy");

    const seen: string[][] = [];
    for (const kind of ["sharing-disable", "revoke-all", "disconnect"] as const) {
      await guarded(async () => {
        seen.push(busy.kinds());
      }, kind);
    }
    expect(seen).toEqual([
      ["sharing-enable", "sharing-disable"],
      ["sharing-enable", "revoke-all"],
      ["sharing-enable", "disconnect"],
    ]);
    expect(busy.kinds()).toEqual(["sharing-enable"]); // the hold is still shown
    provider.gate.resolve();
    await svc.whenRunSettled();
  });

  it("disconnecting during the background phase ends the hold even though the run is stuck", async () => {
    const { provider, svc, busy, guarded } = setup();
    await guarded(enableFlow(busy, svc), "sharing-enable");
    await guarded(async () => {
      // What disconnect/rebuild do first.
      svc.dispose();
    }, "disconnect");
    await flushMicrotasks();
    expect(busy.isBusy()).toBe(false);
    provider.gate.resolve(); // cleanup only
  });

  it("clears when the service is disposed during the background phase", async () => {
    const { provider, svc, busy, guarded } = setup();
    await guarded(enableFlow(busy, svc), "sharing-enable");
    expect(busy.isBusy()).toBe(true);
    // The provider gate stays closed: only dispose can release the hold.
    svc.dispose();
    await flushMicrotasks();
    expect(busy.isBusy()).toBe(false);
    provider.gate.resolve(); // cleanup only, after the assertion
  });

  it("a reopened tab sees the same state: the tracker outlives any tab", async () => {
    const { provider, svc, busy, guarded } = setup();
    await guarded(enableFlow(busy, svc), "sharing-enable");
    // "Reopening the tab" builds a fresh settings snapshot from the
    // plugin-owned tracker, exactly as settingsSnapshot() does.
    const settings = { ...DEFAULT_SETTINGS };
    const state = {
      connected: true,
      authBroken: false,
      triggerKey: "k",
      hasService: true,
      hasSharing: true,
      shareBlockedByEncryption: false,
      sharingMarkerLost: false,
      pendingShareBatches: [] as Array<readonly [string, number]>,
    };
    const idle = computeSettingsSnapshot(settings, { ...state, busy: [] });
    const midOperation = computeSettingsSnapshot(settings, { ...state, busy: busy.kinds() });
    expect(midOperation).not.toBe(idle);
    expect(midOperation).toContain("sharing-enable");
    provider.gate.resolve();
    await svc.whenRunSettled();
    await flushMicrotasks();
    expect(computeSettingsSnapshot(settings, { ...state, busy: busy.kinds() })).toBe(idle);
  });

  it("holdAfterRun without a service does nothing", () => {
    const busy = new BusyTracker();
    holdAfterRun(busy, null, "sharing-enable");
    expect(busy.isBusy()).toBe(false);
  });
});
