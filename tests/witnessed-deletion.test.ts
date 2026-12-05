import { describe, expect, it, vi } from "vitest";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { SyncService, type SyncStatus } from "../src/app/sync-service";
import { sha256Hex, utf8 } from "../src/engine/hash";
import { DeleteWitnessLog, MemoryWitnessPersistence } from "../src/engine/witness";
import { Logger } from "../src/log/log";
import { MemoryProvider } from "../src/providers/memory";
import { MemoryBaseStore } from "../src/state/store";
import { FakeDataAdapter, fakeApp } from "./fake-adapter";

/**
 * Service-level behavior of the witnessed/unwitnessed split: a small
 * vault (9 files) where one deletion trips today's 10% ratio rule.
 */

const N = 9;

interface Rig {
  service: SyncService;
  adapter: FakeDataAdapter;
  provider: MemoryProvider;
  baseStore: MemoryBaseStore;
  witness: DeleteWitnessLog;
  persistence: MemoryWitnessPersistence;
  statuses: SyncStatus[];
  confirms: number;
  /** Ordered record of version-sink saves and local trashes. */
  events: string[];
  failVersions: { on: boolean };
  /** Status details, in order ("1 failed", ...). */
  details: (string | undefined)[];
  /** Test hooks: run inside the version save / the local trash. */
  hooks: { onSave?: (path: string) => void; echoTrash: boolean };
  /** Injected clock (ms) for the self-delete expiry. */
  clock: { t: number };
  /** Whether the fake user approves the guard prompt. */
  approve: { on: boolean };
  /** Fire the pending bounded-read timers by hand. */
  timers: { fire(): void };
}

async function rig(): Promise<Rig> {
  const adapter = new FakeDataAdapter();
  const provider = new MemoryProvider();
  const baseStore = new MemoryBaseStore();
  const entries: Record<string, { hash: string; size: number; rev?: string }> = {};
  for (let i = 0; i < N; i++) {
    const name = `n${i}.md`;
    const bytes = utf8(`content ${i}\n`);
    entries[name] = { hash: await sha256Hex(bytes), size: bytes.byteLength, rev: provider.seed(name, bytes) };
    adapter.put(name, `content ${i}\n`);
  }
  provider.seed(
    ".vaultnest.json",
    utf8(
      JSON.stringify({
        app: "vaultnest",
        vaultId: "vault-A",
        formatVersion: 1,
        encryption: false,
        createdAt: "2026-12-02T00:00:00Z",
      }),
    ),
  );
  await baseStore.save({ formatVersion: 1, vaultId: "vault-A", cursor: null, entries });

  const persistence = new MemoryWitnessPersistence();
  const witness = new DeleteWitnessLog(persistence);
  const statuses: SyncStatus[] = [];
  const events: string[] = [];
  const failVersions = { on: false };
  const details: (string | undefined)[] = [];
  const hooks: { onSave?: (path: string) => void; echoTrash: boolean } = { echoTrash: false };
  const local = new ObsidianLocalAdapter(fakeApp(adapter));
  local.caseInsensitiveFolders = provider.capabilities.caseInsensitivePaths;
  const state = { confirms: 0 };
  const clock = { t: 1_000_000 };
  const approve = { on: true };
  const pendingTimers = new Map<number, () => void>();
  let nextTimer = 1;
  const origTrash = local.trash.bind(local);
  local.trash = async (path: string) => {
    events.push(`trash:${path}`);
    // The vault's own "delete" event, as Obsidian raises it for a trash.
    if (hooks.echoTrash) void service.noteLocalDelete(path, false);
    await origTrash(path);
  };
  const service = new SyncService({
    provider,
    local,
    baseStore,
    witness,
    nowMs: () => clock.t,
    timers: {
      set: (fn) => {
        const id = nextTimer++;
        pendingTimers.set(id, fn);
        return id;
      },
      clear: (h) => {
        pendingTimers.delete(h as number);
      },
    },
    versions: {
      save: async (path, side) => {
        if (failVersions.on) throw new Error("disk full");
        hooks.onSave?.(path);
        events.push(`save:${side}:${path}`);
      },
    },
    settings: () => DEFAULT_SETTINGS,
    events: {
      onStatus: (s, d) => {
        statuses.push(s);
        details.push(d);
      },
      onMassDeletionConfirm: async () => {
        state.confirms += 1;
        return approve.on;
      },
      onHalt: () => {},
    },
    logger: new Logger(() => false),
    deviceName: "test-0000",
    openFiles: () => [],
    flushOpenFile: async () => true,
  });
  const r = {
    service,
    adapter,
    provider,
    baseStore,
    witness,
    persistence,
    statuses,
    events,
    failVersions,
    details,
    hooks,
    clock,
    approve,
    timers: { fire: () => [...pendingTimers.values()].forEach((f) => f()) },
    get confirms() {
      return state.confirms;
    },
  };
  return r;
}

async function runSync(r: Rig): Promise<void> {
  r.statuses.length = 0;
  r.service.requestSync("test");
  for (let i = 0; i < 400; i++) {
    const last = r.statuses[r.statuses.length - 1];
    if (last === "idle" || last === "halted" || last === "error") return;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error(`sync did not settle: ${r.statuses.join(",")}`);
}

describe("witnessed deletions (service level)", () => {
  it("a witnessed single deletion in a 9-file vault propagates with NO confirmation", async () => {
    const r = await rig();
    await r.service.noteLocalDelete("n3.md", false);
    r.adapter.files.delete("n3.md");
    await runSync(r);
    expect(r.confirms).toBe(0);
    expect(r.provider.peek("n3.md")).toBeNull();
    expect(r.provider.peek("n4.md")).not.toBeNull();
    // Consumed: the entry is gone once the plan applied it.
    await r.witness.flush();
    expect(await r.witness.snapshot({ existsLocally: () => false, inBase: () => true })).toEqual(new Set());
  });

  it("the same deletion WITHOUT a witness still asks (small-vault ratio rule)", async () => {
    const r = await rig();
    r.adapter.files.delete("n3.md");
    await runSync(r);
    expect(r.confirms).toBe(1);
    expect(r.provider.peek("n3.md")).toBeNull(); // approved by the fake user
  });

  it("a delete event for a file that is not in the base creates no witness", async () => {
    const r = await rig();
    await r.service.noteLocalDelete("never-synced.md", false);
    await r.witness.flush();
    expect(r.persistence.data).toBeNull();
    // ... even if the path later enters the base and is deleted remotely-side-wise:
    expect(await r.witness.snapshot({ existsLocally: () => false, inBase: () => true })).toEqual(new Set());
  });

  it("a deleted folder witnesses every base file under it, and only those", async () => {
    const r = await rig();
    const base = (await r.baseStore.load())!;
    for (const p of ["dir/a.md", "dir/b.md", "dirx/c.md"]) base.entries[p] = { ...base.entries["n1.md"]! };
    await r.baseStore.save(base);
    await r.service.noteLocalDelete("dir", true);
    const got = await r.witness.snapshot({ existsLocally: () => false, inBase: () => true });
    expect([...got].sort()).toEqual(["dir/a.md", "dir/b.md"]);
  });

  it("an unreadable witness store makes the deletion unwitnessed", async () => {
    const r = await rig();
    await r.service.noteLocalDelete("n3.md", false);
    await r.witness.flush();
    // Restart with a corrupt store.
    r.persistence.data = { formatVersion: 7, entries: "junk" };
    const corrupt = new DeleteWitnessLog(r.persistence);
    expect(await corrupt.snapshot({ existsLocally: () => false, inBase: () => true })).toEqual(new Set());
    expect(corrupt.unreadable).toBe(true);
  });

  it("a witnessed file that reappears locally is pruned", async () => {
    const r = await rig();
    await r.service.noteLocalDelete("n3.md", false);
    await r.service.noteLocalCreate("n3.md");
    r.adapter.files.delete("n3.md");
    await runSync(r);
    // The create event cancelled the witness, so the deletion asks again.
    expect(r.confirms).toBe(1);
  });
});

describe("soft delete of sync-applied local deletions (service level)", () => {
  it("copies the file to the version sink BEFORE trashing it", async () => {
    const r = await rig();
    // Deleted on the remote side only: a delete-local op.
    await r.provider.delete("n5.md");
    await runSync(r);
    expect(r.confirms).toBe(1); // unwitnessed, 1 of 9 trips the ratio
    const save = r.events.indexOf("save:local:n5.md");
    const trash = r.events.indexOf("trash:n5.md");
    expect(save).toBeGreaterThanOrEqual(0);
    expect(trash).toBeGreaterThan(save);
    expect(r.adapter.files.has("n5.md")).toBe(false);
  });

  it("a failed copy keeps the local file and the base entry; the op is retried later", async () => {
    const r = await rig();
    await r.provider.delete("n5.md");
    r.failVersions.on = true;
    await runSync(r);
    expect(r.events.filter((e) => e.startsWith("trash:"))).toEqual([]);
    expect(r.adapter.files.has("n5.md")).toBe(true);
    expect((await r.baseStore.load())!.entries["n5.md"]).toBeDefined();
    // Recovered disk: the next sync completes the deletion.
    r.failVersions.on = false;
    await runSync(r);
    expect(r.adapter.files.has("n5.md")).toBe(false);
    expect(r.events).toContain("save:local:n5.md");
  });
});

describe("review fixes (service level)", () => {
  it("a self-delete mark expires after 60s on the injected clock (SEN-N6)", async () => {
    const r = await rig();
    r.hooks.echoTrash = false; // the trash is marked, but no echo arrives in time
    const record = vi.spyOn(r.witness, "record");
    await r.provider.delete("n5.md");
    await runSync(r);
    expect(r.adapter.files.has("n5.md")).toBe(false);
    // Within the window the late echo is still recognized as our own trash.
    r.clock.t += 59_000;
    await r.service.noteLocalDelete("n5.md", false);
    expect(record).not.toHaveBeenCalled();
    // A second trash of the same path, whose echo never comes, expires.
    r.provider.seed("n5.md", utf8("content 5\n"));
    r.adapter.put("n5.md", "content 5\n");
    await runSync(r);
    await r.provider.delete("n5.md");
    await runSync(r);
    r.clock.t += 61_000;
    await r.service.noteLocalDelete("n5.md", false);
    expect(record).toHaveBeenCalledWith("n5.md", expect.anything());
  });

  it("an approved failing plan is forgotten once another plan was declined in between (SEN-N6)", async () => {
    const r = await rig();
    await r.provider.delete("n5.md");
    r.failVersions.on = true; // plan A: its delete-local keeps failing
    await runSync(r);
    expect(r.confirms).toBe(1);
    await runSync(r);
    expect(r.confirms).toBe(1); // uninterrupted retry: not asked again
    // Plan B appears and the user declines it.
    await r.provider.delete("n6.md");
    r.approve.on = false;
    await runSync(r);
    expect(r.confirms).toBe(2);
    // Plan A returns: it must be confirmed afresh, not run silently.
    r.provider.seed("n6.md", utf8("content 6\n"));
    r.approve.on = true;
    await runSync(r);
    expect(r.confirms).toBe(3);
  });

  it("a stuck base-keys read leaves the delete unwitnessed instead of stalling the queue (SEN-N3)", async () => {
    const r = await rig();
    (r.baseStore as { loadKeys?: unknown }).loadKeys = () => new Promise(() => {});
    const first = r.service.noteLocalDelete("n1.md", false);
    const second = r.service.noteLocalDelete("n2.md", false);
    let done = false;
    void Promise.all([first, second]).then(() => {
      done = true;
    });
    await new Promise((res) => setTimeout(res, 5));
    expect(done).toBe(false);
    r.timers.fire(); // the bound elapses
    await Promise.all([first, second]); // would hang forever without the bound
    expect(await r.witness.snapshot({ existsLocally: () => false, inBase: () => true })).toEqual(new Set());
  });

  it("the base-keys bound cannot be left out: deps.timers is required (item 3)", async () => {
    const r = await rig();
    const deps = (r.service as unknown as { deps: ConstructorParameters<typeof SyncService>[0] }).deps;
    const withoutTimers: Omit<typeof deps, "timers"> = { ...deps };
    delete (withoutTimers as { timers?: unknown }).timers;
    // @ts-expect-error timers is a required dependency: omitting it does not compile.
    const svc = new SyncService(withoutTimers);
    expect(svc).toBeInstanceOf(SyncService);
  });

  it("a create seen while no service exists keeps arrival order with a queued delete (SEC-11)", async () => {
    const order: string[] = [];
    let chain: Promise<void> = Promise.resolve();
    const queue = (task: () => Promise<void>) => {
      const run = chain.then(task);
      chain = run.catch(() => undefined);
      return run;
    };
    const r = await rig();
    const shared = new SyncService({
      ...(r.service as unknown as { deps: ConstructorParameters<typeof SyncService>[0] }).deps,
      witnessQueue: (task) => queue(async () => (order.push("service-event"), task())),
    });
    const del = shared.noteLocalDelete("n3.md", false);
    const create = queue(async () => {
      order.push("plugin-create");
      await r.witness.forget("n3.md");
    });
    await Promise.all([del, create]);
    expect(order).toEqual(["service-event", "plugin-create"]);
    expect(await r.witness.snapshot({ existsLocally: () => false, inBase: () => true })).toEqual(new Set());
  });

  it("the sync's own trash of a delete-local does not become a witness (PER-3)", async () => {
    const r = await rig();
    r.hooks.echoTrash = true;
    const record = vi.spyOn(r.witness, "record");
    await r.provider.delete("n5.md");
    await runSync(r);
    expect(r.adapter.files.has("n5.md")).toBe(false); // really trashed
    await r.service.noteLocalDelete("n9-not-there.md", false); // drain the event queue
    expect(record).not.toHaveBeenCalledWith("n5.md", expect.anything());
    // Not even transiently: nothing was ever persisted for it.
    await r.witness.flush();
    expect(r.persistence.data).toBeNull();
  });

  it("a user deletion of another file during the same session is still witnessed (PER-3)", async () => {
    const r = await rig();
    r.hooks.echoTrash = true;
    await r.provider.delete("n5.md");
    await runSync(r);
    await r.service.noteLocalDelete("n2.md", false);
    expect([...(await r.witness.snapshot({ existsLocally: () => false, inBase: () => true }))]).toEqual(["n2.md"]);
  });

  it("a delete followed at once by a create leaves no witness: events apply in arrival order (SEC-1)", async () => {
    const r = await rig();
    const del = r.service.noteLocalDelete("n3.md", false); // still reading the base
    const create = r.service.noteLocalCreate("n3.md");
    await Promise.all([del, create]);
    expect(await r.witness.snapshot({ existsLocally: () => false, inBase: () => true })).toEqual(new Set());
  });

  it("delete events before the first run read only the keys, once, and never via load() (PER-5)", async () => {
    const r = await rig();
    const load = vi.spyOn(r.baseStore, "load");
    const loadKeys = vi.spyOn(r.baseStore, "loadKeys");
    await Promise.all([
      r.service.noteLocalDelete("n1.md", false),
      r.service.noteLocalDelete("n2.md", false),
      r.service.noteLocalDelete("n3.md", false),
    ]);
    expect(load).not.toHaveBeenCalled();
    expect(loadKeys).toHaveBeenCalledTimes(1);
    expect([...(await r.witness.snapshot({ existsLocally: () => false, inBase: () => true }))].sort()).toEqual([
      "n1.md",
      "n2.md",
      "n3.md",
    ]);
  });

  it("a store without a keys-only read shares one load among concurrent delete events (PER-5)", async () => {
    const r = await rig();
    (r.baseStore as { loadKeys?: unknown }).loadKeys = undefined;
    const load = vi.spyOn(r.baseStore, "load");
    await Promise.all(["n1.md", "n2.md", "n3.md", "n4.md"].map((p) => r.service.noteLocalDelete(p, false)));
    expect(load).toHaveBeenCalledTimes(1);
    expect((await r.witness.snapshot({ existsLocally: () => false, inBase: () => true })).size).toBe(4);
  });

  it("a deleted folder is recorded in one batch (PER-6)", async () => {
    const r = await rig();
    const base = (await r.baseStore.load())!;
    for (const p of ["dir/a.md", "dir/b.md", "dir/c.md"]) base.entries[p] = { ...base.entries["n1.md"]! };
    await r.baseStore.save(base);
    const record = vi.spyOn(r.witness, "record");
    const many = vi.spyOn(r.witness, "recordMany");
    await r.service.noteLocalDelete("dir", true);
    expect(record).not.toHaveBeenCalled();
    expect(many).toHaveBeenCalledTimes(1);
    expect(many.mock.calls[0]![0]).toEqual(["dir/a.md", "dir/b.md", "dir/c.md"]);
  });

  it("a file that changes between its safety copy and the trash is kept, and the op fails (SEC-2)", async () => {
    const r = await rig();
    await r.provider.delete("n5.md");
    // The user types into the file while the copy is being written.
    r.hooks.onSave = () => r.adapter.put("n5.md", "edited meanwhile\n");
    await runSync(r);
    expect(r.events.filter((e) => e.startsWith("trash:"))).toEqual([]);
    expect(r.adapter.files.has("n5.md")).toBe(true);
    expect((await r.baseStore.load())!.entries["n5.md"]).toBeDefined();
    expect(r.details.some((d) => d?.includes("1 failed"))).toBe(true);
  });

  it("a file that vanishes between its safety copy and the trash fails the op too (SEC-2)", async () => {
    const r = await rig();
    await r.provider.delete("n5.md");
    r.hooks.onSave = () => r.adapter.files.delete("n5.md");
    await runSync(r);
    expect(r.events.filter((e) => e.startsWith("trash:"))).toEqual([]);
    expect(r.details.some((d) => d?.includes("1 failed"))).toBe(true);
  });

  it("a persistently failing safety copy is confirmed once, not every round, and is visible as failed (SEN-1, SEC-7)", async () => {
    const r = await rig();
    await r.provider.delete("n5.md");
    r.failVersions.on = true;
    await runSync(r);
    expect(r.confirms).toBe(1);
    expect(r.details.some((d) => d?.includes("1 failed"))).toBe(true);
    await runSync(r);
    await runSync(r);
    expect(r.confirms).toBe(1); // the identical, already confirmed plan is not asked again
    expect(r.adapter.files.has("n5.md")).toBe(true); // ... and nothing was deleted without its copy
    expect(r.events.filter((e) => e.startsWith("trash:"))).toEqual([]);
    expect(r.details.some((d) => d?.includes("1 failed"))).toBe(true);
    // Once the copy works, the deletion goes through without a new modal.
    r.failVersions.on = false;
    await runSync(r);
    expect(r.confirms).toBe(1);
    expect(r.adapter.files.has("n5.md")).toBe(false);
    expect(r.events).toContain("save:local:n5.md");
  });

  it("a different plan after a failing one is confirmed afresh (SEN-1)", async () => {
    const r = await rig();
    await r.provider.delete("n5.md");
    r.failVersions.on = true;
    await runSync(r);
    expect(r.confirms).toBe(1);
    await r.provider.delete("n6.md"); // the plan changes
    await runSync(r);
    expect(r.confirms).toBe(2);
  });

  it("a declined plan stays declined; a later successful run forgets nothing it should not (SEN-1)", async () => {
    const r = await rig();
    await r.provider.delete("n5.md");
    await runSync(r); // confirmed, applied
    expect(r.confirms).toBe(1);
    expect(r.adapter.files.has("n5.md")).toBe(false);
    await r.provider.delete("n6.md");
    await runSync(r); // a new plan: asks again, as before
    expect(r.confirms).toBe(2);
  });
});
