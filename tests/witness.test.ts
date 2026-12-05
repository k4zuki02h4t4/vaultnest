import { describe, expect, it } from "vitest";
import {
  DeleteWitnessLog,
  MemoryWitnessPersistence,
  WITNESS_MAX_AGE_MS,
  WITNESS_MAX_ENTRIES,
  WITNESS_SAVE_RETRIES,
  type WitnessedData,
  type WitnessPersistence,
  type WitnessScheduler,
} from "../src/engine/witness";

const ALL = { existsLocally: () => false, inBase: () => true };

/** Never fires on its own; only flush() writes. */
const manual: WitnessScheduler = { set: () => ({}), clear: () => {} };

function make(now = { t: 1_000_000_000_000 }) {
  const persistence = new MemoryWitnessPersistence();
  const log = new DeleteWitnessLog(persistence, () => now.t);
  return { log, persistence, now };
}

describe("DeleteWitnessLog", () => {
  it("records only paths known to the base", async () => {
    const { log, persistence } = make();
    expect(await log.record("unknown.md", false)).toBe(false);
    expect(await log.record("known.md", true)).toBe(true);
    await log.flush();
    expect(Object.keys((persistence.data as WitnessedData).entries)).toEqual(["known.md"]);
    expect([...(await log.snapshot(ALL))]).toEqual(["known.md"]);
  });

  it("survives a restart through the persistence", async () => {
    const { log, persistence, now } = make();
    await log.record("a.md", true);
    await log.flush();
    const restarted = new DeleteWitnessLog(persistence, () => now.t);
    expect([...(await restarted.snapshot(ALL))]).toEqual(["a.md"]);
  });

  it("prunes on consume", async () => {
    const { log, persistence } = make();
    await log.record("a.md", true);
    await log.record("b.md", true);
    await log.consume(["a.md"]);
    await log.flush();
    expect(Object.keys((persistence.data as WitnessedData).entries)).toEqual(["b.md"]);
  });

  it("prunes on reappearance (forget, and a scan that finds the file)", async () => {
    const { log } = make();
    await log.record("a.md", true);
    await log.record("b.md", true);
    await log.forget("a.md");
    const got = await log.snapshot({ existsLocally: (p) => p === "b.md", inBase: () => true });
    expect(got.size).toBe(0);
  });

  it("prunes entries whose path left the base", async () => {
    const { log } = make();
    await log.record("a.md", true);
    expect((await log.snapshot({ existsLocally: () => false, inBase: () => false })).size).toBe(0);
    expect((await log.snapshot(ALL)).size).toBe(0);
  });

  it("prunes on staleness", async () => {
    const { log, now } = make();
    await log.record("a.md", true);
    now.t += WITNESS_MAX_AGE_MS - 1;
    expect((await log.snapshot(ALL)).size).toBe(1);
    now.t += 2;
    expect((await log.snapshot(ALL)).size).toBe(0);
  });

  it("drops stale and future-dated entries on load", async () => {
    const now = { t: 1_000_000_000_000 };
    const persistence = new MemoryWitnessPersistence();
    persistence.data = {
      formatVersion: 1,
      entries: {
        fresh: now.t - 1000,
        old: now.t - WITNESS_MAX_AGE_MS - 1,
        future: now.t + 10 * 24 * 60 * 60 * 1000,
        nan: Number.NaN,
        text: "yesterday",
      },
    };
    const log = new DeleteWitnessLog(persistence, () => now.t);
    expect([...(await log.snapshot(ALL))]).toEqual(["fresh"]);
    expect(log.unreadable).toBe(false);
  });

  it("coalesces a burst of events into few saves", async () => {
    let saves = 0;
    const persistence: WitnessPersistence = {
      load: async () => null,
      save: async () => {
        saves += 1;
      },
    };
    const log = new DeleteWitnessLog(persistence, () => 1, undefined, manual);
    for (let i = 0; i < 100; i++) await log.record(`f${i}.md`, true);
    expect(saves).toBe(0);
    await log.flush();
    expect(saves).toBe(1);
  });

  it("enforces the size cap, evicting the oldest", async () => {
    const now = { t: 1_000_000_000_000 };
    const log = new DeleteWitnessLog(new MemoryWitnessPersistence(), () => now.t, undefined, manual);
    for (let i = 0; i < WITNESS_MAX_ENTRIES + 3; i++) {
      now.t += 1;
      await log.record(`f${i}.md`, true);
    }
    const got = await log.snapshot(ALL);
    expect(got.size).toBe(WITNESS_MAX_ENTRIES);
    expect(got.has("f0.md")).toBe(false);
    expect(got.has("f2.md")).toBe(false);
    expect(got.has("f3.md")).toBe(true);
    expect(got.has(`f${WITNESS_MAX_ENTRIES + 2}.md`)).toBe(true);
  });

  it.each([
    ["wrong version", { formatVersion: 2, entries: {} }],
    ["entries not an object", { formatVersion: 1, entries: "x" }],
    ["entries null", { formatVersion: 1, entries: null }],
    ["entries an array", { formatVersion: 1, entries: [1] }],
    ["not an object", "garbage"],
  ])("a corrupt store (%s) makes everything unwitnessed", async (_name, data) => {
    const persistence = new MemoryWitnessPersistence();
    persistence.data = data;
    const log = new DeleteWitnessLog(persistence);
    expect((await log.snapshot(ALL)).size).toBe(0);
    expect(log.unreadable).toBe(true);
  });

  it("an unreadable store (load rejects) makes everything unwitnessed, and writes still work", async () => {
    const saved: WitnessedData[] = [];
    const persistence: WitnessPersistence = {
      load: async () => {
        throw new Error("IndexedDB down");
      },
      save: async (d) => {
        saved.push(d);
      },
    };
    const log = new DeleteWitnessLog(persistence);
    expect((await log.snapshot(ALL)).size).toBe(0);
    expect(log.unreadable).toBe(true);
    await log.record("a.md", true);
    expect((await log.snapshot(ALL)).size).toBe(1);
  });

  it("a failing save never throws and keeps the entry for this session", async () => {
    const persistence: WitnessPersistence = {
      load: async () => null,
      save: async () => {
        throw new Error("quota");
      },
    };
    const log = new DeleteWitnessLog(persistence);
    await log.record("a.md", true);
    await log.flush();
    expect([...(await log.snapshot(ALL))]).toEqual(["a.md"]);
  });
});

describe("DeleteWitnessLog failed-save recovery (SEC-12)", () => {
  /** Persistence whose save() fails the first `failures` times. */
  function flaky(failures: number) {
    const inner = new MemoryWitnessPersistence();
    const state = { left: failures, attempts: 0 };
    const persistence: WitnessPersistence = {
      load: () => inner.load(),
      save: async (d, isCurrent) => {
        state.attempts++;
        if (state.left-- > 0) throw new Error("quota");
        await inner.save(d, isCurrent);
      },
    };
    return { inner, persistence, state };
  }

  it("a forget whose save failed is retried, so a restart does not resurrect the entry", async () => {
    const { inner, persistence, state } = flaky(0);
    const now = { t: 1_000_000_000_000 };
    const log = new DeleteWitnessLog(persistence, () => now.t);
    await log.record("a.md", true);
    await log.flush(); // persisted: a.md
    state.left = 1; // the next save fails
    await log.forget("a.md");
    await log.flush();
    expect(state.attempts).toBeGreaterThanOrEqual(3);
    // A restart reads what reached the disk: the forget must be in it.
    const restarted = new DeleteWitnessLog(inner, () => now.t);
    expect([...(await restarted.snapshot(ALL))]).toEqual([]);
  });

  it("gives up after the bounded retries and a later mutation repairs the store", async () => {
    const { inner, persistence, state } = flaky(1000);
    const now = { t: 1_000_000_000_000 };
    const log = new DeleteWitnessLog(persistence, () => now.t);
    await log.record("a.md", true);
    await log.flush();
    expect(state.attempts).toBe(1 + WITNESS_SAVE_RETRIES);
    expect(inner.data).toBeNull(); // nothing persisted yet
    state.left = 0; // the store recovers
    await log.record("b.md", true);
    await log.flush();
    expect(Object.keys((inner.data as WitnessedData).entries).sort()).toEqual(["a.md", "b.md"]);
  });
});

describe("DeleteWitnessLog hardening (review fixes)", () => {
  /** A timer seam the test fires by hand. */
  function fakeTimers() {
    const pending = new Map<number, () => void>();
    let next = 1;
    const timers: WitnessScheduler = {
      set: (fn) => {
        const id = next++;
        pending.set(id, fn);
        return id;
      },
      clear: (h) => {
        pending.delete(h as number);
      },
    };
    return { timers, fire: () => [...pending.values()].forEach((f) => f()), count: () => pending.size };
  }

  it("a store that never answers the load falls back to the empty set once the timeout fires", async () => {
    const hang: WitnessPersistence = { load: () => new Promise(() => {}), save: async () => {} };
    const { timers, fire } = fakeTimers();
    const log = new DeleteWitnessLog(hang, () => 1_000_000_000_000, undefined, undefined, timers, 5000);
    const snap = log.snapshot(ALL);
    let settled = false;
    void snap.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false); // still waiting, not guessed
    fire(); // the explicit timeout
    expect(await snap).toEqual(new Set());
    expect(log.unreadable).toBe(true);
    // Later events work in memory; planning is not stalled again.
    await log.record("a.md", true);
    expect([...(await log.snapshot(ALL))]).toEqual(["a.md"]);
  });

  it("clears the timeout timer when the load answers in time", async () => {
    const { timers, count } = fakeTimers();
    const log = new DeleteWitnessLog(new MemoryWitnessPersistence(), () => 1, undefined, undefined, timers);
    await log.snapshot(ALL);
    expect(count()).toBe(0);
  });

  it("a save that never answers does not wedge later saves or flush", async () => {
    let saves = 0;
    const hangSave: WitnessPersistence = {
      load: async () => null,
      save: () => {
        saves++;
        return saves === 1 ? new Promise<void>(() => {}) : Promise.resolve();
      },
    };
    const { timers, fire } = fakeTimers();
    const log = new DeleteWitnessLog(hangSave, () => 1_000_000_000_000, undefined, manual, timers);
    await log.record("a.md", true);
    const first = log.flush();
    await Promise.resolve();
    await Promise.resolve();
    fire();
    await first;
    await log.record("b.md", true);
    await log.flush();
    // 1: the hung save; 2: its retry (SEC-12, flush waits for it); 3: b.md.
    expect(saves).toBe(3);
  });

  it("a timed-out save that completes late cannot overwrite a newer save (PER-16)", async () => {
    let stored: WitnessedData | null = null;
    const commits: Array<() => void> = [];
    const slowFirst: WitnessPersistence = {
      load: async () => null,
      save: (data, isCurrent) => {
        const commit = () => {
          if (isCurrent && !isCurrent()) return; // what a conforming store does
          stored = structuredClone(data);
        };
        if (commits.length === 0) {
          commits.push(commit);
          return new Promise<void>((resolve) => commits.push(() => (commit(), resolve())));
        }
        commit();
        return Promise.resolve();
      },
    };
    const { timers, fire } = fakeTimers();
    const log = new DeleteWitnessLog(slowFirst, () => 1_000_000_000_000, undefined, manual, timers);
    await log.record("a.md", true);
    const first = log.flush();
    await Promise.resolve();
    await Promise.resolve();
    fire(); // the first save times out
    await first;
    await log.record("b.md", true);
    await log.flush(); // the newer save lands
    expect(Object.keys(stored!.entries).sort()).toEqual(["a.md", "b.md"]);
    commits[1]!(); // the stale first save finally completes
    expect(Object.keys(stored!.entries).sort()).toEqual(["a.md", "b.md"]);
  });

  it("serializes mutations in call order: a consume queued after a record clears it", async () => {
    // The load is slow, so both calls wait on it; the order they were
    // made in must be the order they apply in.
    let release: (v: unknown) => void = () => {};
    const slow: WitnessPersistence = {
      load: () => new Promise((r) => (release = r)),
      save: async () => {},
    };
    const log = new DeleteWitnessLog(slow, () => 1_000_000_000_000);
    const recorded = log.record("a.md", true);
    const consumed = log.consume(["a.md"]);
    const recordedAgain = log.record("b.md", true);
    const forgotten = log.forget("b.md");
    await new Promise((r) => setTimeout(r, 0)); // the load has started by now
    release(null);
    await Promise.all([recorded, consumed, recordedAgain, forgotten]);
    expect(await log.snapshot(ALL)).toEqual(new Set());
  });

  it("a failing task does not poison the queue", async () => {
    const { log } = make();
    await expect(
      log.snapshot({
        existsLocally: () => {
          throw new Error("boom");
        },
        inBase: () => true,
      }),
    ).resolves.toBeDefined(); // no entries, callback never runs
    await log.record("a.md", true);
    await expect(
      log.snapshot({
        existsLocally: () => {
          throw new Error("boom");
        },
        inBase: () => true,
      }),
    ).rejects.toThrow("boom");
    await log.record("b.md", true);
    expect((await log.snapshot(ALL)).has("b.md")).toBe(true);
  });

  it("recordMany records a batch with one summary debug line and one save", async () => {
    const lines: string[] = [];
    const logger = { debug: (m: string) => lines.push(m), warn: () => {}, info: () => {}, error: () => {} };
    const persistence = new MemoryWitnessPersistence();
    let saves = 0;
    const counting: WitnessPersistence = {
      load: () => persistence.load(),
      save: (d) => {
        saves++;
        return persistence.save(d);
      },
    };
    const log = new DeleteWitnessLog(counting, () => 1_000_000_000_000, logger as never);
    expect(await log.recordMany(["d/a.md", "d/b.md", "d/c.md"])).toBe(3);
    await log.flush();
    expect(lines).toEqual(["witnessed local deletes: 3 files"]);
    expect(saves).toBe(1);
    expect([...(await log.snapshot(ALL))].sort()).toEqual(["d/a.md", "d/b.md", "d/c.md"]);
  });

  it("a stamp more than a few minutes in the future resolves to unwitnessed", async () => {
    const now = { t: 1_000_000_000_000 };
    const persistence = new MemoryWitnessPersistence();
    persistence.data = {
      formatVersion: 1,
      entries: {
        skew: now.t + 2 * 60 * 1000, // within the clock-skew allowance
        wrong: now.t + 10 * 60 * 1000, // beyond it
      },
    } satisfies WitnessedData;
    const log = new DeleteWitnessLog(persistence, () => now.t);
    expect([...(await log.snapshot(ALL))]).toEqual(["skew"]);
  });

  it("an entry recorded after the scan began survives the scan's 'still exists' answer", async () => {
    const now = { t: 1_000_000_000_000 };
    const { log } = make(now);
    await log.record("old.md", true); // before the scan
    now.t += 1000;
    const scanStartedAt = now.t;
    now.t += 1000;
    await log.record("raced.md", true); // deleted while the scan ran
    const got = await log.snapshot({ existsLocally: () => true, inBase: () => true, scanStartedAt });
    expect([...got]).toEqual(["raced.md"]);
  });
});
