import { describe, expect, it } from "vitest";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { SyncService, type SyncStatus } from "../src/app/sync-service";
import { executePlan } from "../src/engine/executor";
import { sha256Hex, utf8 } from "../src/engine/hash";
import { MemoryLocalAdapter } from "../src/engine/memory-local";
import { pairMoves, RenameJournal } from "../src/engine/move";
import type { FileTriplet, Operation } from "../src/engine/types";
import { Logger } from "../src/log/log";
import { MemoryProvider } from "../src/providers/memory";
import { ProviderError } from "../src/providers/provider";
import { emptyBase, MemoryBaseStore } from "../src/state/store";
import { passthroughTransform } from "../src/transform/transform";
import { mergeMarkdown } from "../src/merge/merge3";
import { FakeDataAdapter, fakeApp, testTimers } from "./fake-adapter";

const H = (s: string) => `hash-${s}`;

function del(path: string, hash: string, size = 5): FileTriplet {
  return {
    path,
    base: { hash, size, rev: `r-${path}` },
    local: null,
    remote: { hash, size, rev: `r-${path}` },
    baseContentAvailable: false,
  };
}
function add(path: string, hash: string, size = 5): FileTriplet {
  return { path, base: null, local: { hash, size }, remote: null, baseContentAvailable: false };
}
const delOp = (p: string): Operation => ({ type: "delete-remote", path: p, expectRev: `r-${p}` });
const addOp = (p: string): Operation => ({ type: "upload-new", path: p });

describe("MOVE-SPEC 3: pairing", () => {
  it("pairs a delete and an upload with the same unique hash", () => {
    const ops = pairMoves([delOp("a.md"), addOp("b.md")], [del("a.md", H("1")), add("b.md", H("1"))], {
      caseInsensitive: true,
    });
    expect(ops).toEqual([{ type: "move-remote", path: "b.md", from: "a.md", expectRev: "r-a.md" }]);
  });

  it("pairs by the rename journal even when the content changed after the rename", () => {
    const j = new RenameJournal();
    j.record("a.md", "b.md");
    const ops = pairMoves([delOp("a.md"), addOp("b.md")], [del("a.md", H("1")), add("b.md", H("2"))], {
      caseInsensitive: true,
      hints: j,
    });
    expect(ops).toEqual([{ type: "move-remote", path: "b.md", from: "a.md", expectRev: "r-a.md" }]);
  });

  it("does not pair when several candidates share the hash (duplicate, then rename)", () => {
    const ops = pairMoves(
      [delOp("a.md"), addOp("b.md"), addOp("c.md")],
      [del("a.md", H("1")), add("b.md", H("1")), add("c.md", H("1"))],
      { caseInsensitive: true },
    );
    expect(ops.map((o) => o.type)).toEqual(["delete-remote", "upload-new", "upload-new"]);
  });

  it("does not pair empty files by hash", () => {
    const ops = pairMoves([delOp("a.md"), addOp("b.md")], [del("a.md", H("e"), 0), add("b.md", H("e"), 0)], {
      caseInsensitive: true,
    });
    expect(ops.map((o) => o.type)).toEqual(["delete-remote", "upload-new"]);
  });

  it("never pairs a resurrection (upload-new with a base)", () => {
    const resurrect: FileTriplet = {
      path: "b.md",
      base: { hash: H("0"), size: 5, rev: "r" },
      local: { hash: H("1"), size: 5 },
      remote: null,
      baseContentAvailable: false,
    };
    const ops = pairMoves([delOp("a.md"), addOp("b.md")], [del("a.md", H("1")), resurrect], {
      caseInsensitive: true,
    });
    expect(ops.map((o) => o.type)).toEqual(["delete-remote", "upload-new"]);
  });

  it("pairs files under a renamed folder through the journal", () => {
    const j = new RenameJournal();
    j.record("old", "new", true);
    const ops = pairMoves(
      [delOp("old/x.md"), addOp("new/x.md")],
      [del("old/x.md", H("1")), add("new/x.md", H("9"))],
      { caseInsensitive: true, hints: j },
    );
    expect(ops).toEqual([{ type: "move-remote", path: "new/x.md", from: "old/x.md", expectRev: "r-old/x.md" }]);
  });
});

describe("MOVE-SPEC 3.3: rename journal", () => {
  it("collapses chains and cancels a rename back to the start", () => {
    const j = new RenameJournal();
    j.record("a.md", "b.md");
    j.record("b.md", "c.md");
    expect(j.renamedTo("a.md")).toBe("c.md");
    expect(j.size).toBe(1);
    j.record("c.md", "a.md");
    expect(j.renamedTo("a.md")).toBeNull();
    expect(j.size).toBe(0);
  });

  it("follows a folder rename for entries inside it", () => {
    const j = new RenameJournal();
    j.record("a.md", "dir/a.md");
    j.record("dir", "dir2", true);
    expect(j.renamedTo("a.md")).toBe("dir2/a.md");
  });

  it("prunes old entries the run had nothing for, keeps new ones", () => {
    const j = new RenameJournal();
    j.record("a.md", "b.md");
    const mark = j.mark();
    j.record("x.md", "y.md");
    j.prune(mark, []);
    expect(j.renamedTo("a.md")).toBeNull();
    expect(j.renamedTo("x.md")).toBe("y.md");
  });

  it("keeps an entry whose pair the planner turned into a move (it may need a replan)", () => {
    const j = new RenameJournal();
    j.record("a.md", "b.md");
    const mark = j.mark();
    j.prune(mark, [{ type: "move-remote", path: "b.md", from: "a.md", expectRev: "r" }]);
    expect(j.renamedTo("a.md")).toBe("b.md");
    j.prune(j.mark(), []);
    expect(j.renamedTo("a.md")).toBeNull();
  });
});

async function execSetup(content = "hello") {
  const provider = new MemoryProvider({ caseInsensitive: true });
  const local = new MemoryLocalAdapter();
  const bytes = utf8(content);
  const hash = await sha256Hex(bytes);
  const rev = provider.seed("a.md", bytes);
  await local.write("b.md", bytes);
  const base = emptyBase();
  base.entries["a.md"] = { hash, rev, size: bytes.byteLength };
  const triplets: FileTriplet[] = [
    { path: "a.md", base: { hash, size: bytes.byteLength, rev }, local: null, remote: { hash, size: bytes.byteLength, rev }, baseContentAvailable: false },
    { path: "b.md", base: null, local: { hash, size: bytes.byteLength }, remote: null, baseContentAvailable: false },
  ];
  const deps = {
    provider,
    local,
    transform: passthroughTransform,
    base,
    commitBase: async () => {},
    versions: { save: async () => {} },
    mergeText: mergeMarkdown,
    deviceName: "t",
    now: () => new Date(),
    logger: new Logger(() => false),
    mergeBaseCacheLimit: 1024 * 1024,
  };
  const op: Operation = { type: "move-remote", path: "b.md", from: "a.md", expectRev: rev };
  return { provider, local, base, triplets, deps, op, hash, rev };
}

describe("MOVE-SPEC 4: execution", () => {
  it("moves the remote file, keeping its identity, and re-points the base", async () => {
    const s = await execSetup();
    const id = s.provider.peek("a.md")!.id;
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.applied).toHaveLength(1);
    expect(s.provider.peek("a.md")).toBeNull();
    expect(s.provider.peek("b.md")!.id).toBe(id);
    expect(s.base.entries["a.md"]).toBeUndefined();
    expect(s.base.entries["b.md"]?.hash).toBe(s.hash);
  });

  it("replans when the source rev changed since planning", async () => {
    const s = await execSetup();
    s.provider.seed("a.md", utf8("changed elsewhere"));
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.needsReplan).toBe(true);
    expect(s.provider.moveCalls).toBe(0);
  });

  it("replans when the destination already exists", async () => {
    const s = await execSetup();
    s.provider.seed("b.md", utf8("someone else"));
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.needsReplan).toBe(true);
    expect(s.provider.peek("a.md")).not.toBeNull();
  });

  it("falls back to upload + delete on any other move failure", async () => {
    const s = await execSetup();
    const id = s.provider.peek("a.md")!.id;
    s.provider.moveFailure = new ProviderError("unknown", "case-only rename unsupported");
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.applied).toHaveLength(1);
    expect(s.provider.peek("a.md")).toBeNull();
    expect(s.provider.peek("b.md")!.id).not.toBe(id);
  });

  it.each([
    ["transient (5xx / too_many_write_operations)", new ProviderError("transient", "HTTP 503")],
    ["rate-limited", new ProviderError("rate-limited", "429", 1000)],
    ["network", new ProviderError("network", "offline")],
    ["auth", new ProviderError("auth", "expired")],
    ["a non-provider exception", new Error("socket hang up")],
  ])("a temporary move failure (%s) does not fall back; the next try moves (M2)", async (_label, failure) => {
    const s = await execSetup();
    const id = s.provider.peek("a.md")!.id;
    s.provider.moveFailure = failure as ProviderError;
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.applied).toHaveLength(0);
    expect(report.failed).toHaveLength(1);
    // Nothing uploaded, nothing deleted: identity (and link) intact.
    expect(s.provider.peek("a.md")!.id).toBe(id);
    expect(s.provider.peek("b.md")).toBeNull();
    expect(s.base.entries["a.md"]).toBeDefined();
    // Retry (the next run replans the same move): it now succeeds as a move.
    const again = await executePlan([s.op], s.triplets, s.deps);
    expect(again.applied).toHaveLength(1);
    expect(s.provider.peek("a.md")).toBeNull();
    expect(s.provider.peek("b.md")!.id).toBe(id);
  });

  it("without a provider move, the same op degrades to upload + delete", async () => {
    const s = await execSetup();
    const noMove = new MemoryProvider({ caseInsensitive: true, noMove: true });
    const rev = noMove.seed("a.md", utf8("hello"));
    s.base.entries["a.md"]!.rev = rev;
    const report = await executePlan([{ ...s.op, expectRev: rev }], s.triplets, { ...s.deps, provider: noMove });
    expect(report.applied).toHaveLength(1);
    expect(noMove.peek("a.md")).toBeNull();
    expect(noMove.peek("b.md")).not.toBeNull();
  });
});

describe("MOVE-SPEC: through the sync service", () => {
  function service(provider: MemoryProvider, adapter: FakeDataAdapter, journal?: RenameJournal) {
    const statuses: SyncStatus[] = [];
    const local = new ObsidianLocalAdapter(fakeApp(adapter));
    local.caseInsensitiveFolders = true;
    const svc = new SyncService({
    timers: testTimers,
      provider,
      local,
      baseStore: new MemoryBaseStore(),
      versions: { save: async () => {} },
      settings: () => ({ ...DEFAULT_SETTINGS }),
      events: { onStatus: (s) => statuses.push(s), onMassDeletionConfirm: async () => true, onHalt: () => {} },
      logger: new Logger(() => false),
      deviceName: "t",
      openFiles: () => [],
      flushOpenFile: async () => true,
      renameJournal: journal,
    });
    return { svc, statuses };
  }
  async function sync(svc: SyncService): Promise<void> {
    svc.requestSync("test");
    await svc.whenIdle();
  }

  it("a plain rename is carried as a move and the next run is quiet", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const adapter = new FakeDataAdapter();
    adapter.put("012.md", "content\n");
    const { svc } = service(provider, adapter);
    await sync(svc);
    const id = provider.peek("012.md")!.id;
    adapter.files.set("345.md", adapter.files.get("012.md")!);
    adapter.files.delete("012.md");
    await sync(svc);
    expect(provider.moveCalls).toBe(1);
    expect(provider.peek("012.md")).toBeNull();
    expect(provider.peek("345.md")!.id).toBe(id);
    const before = provider.peek("345.md")!.rev;
    await sync(svc);
    expect(provider.peek("345.md")!.rev).toBe(before);
  });

  it("rename then edit before the sync: journal pairs it, content is uploaded on top", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const adapter = new FakeDataAdapter();
    const journal = new RenameJournal();
    adapter.put("012.md", "content\n");
    const { svc } = service(provider, adapter, journal);
    await sync(svc);
    const id = provider.peek("012.md")!.id;
    adapter.files.delete("012.md");
    adapter.put("345.md", "content, edited\n");
    journal.record("012.md", "345.md");
    await sync(svc);
    expect(provider.moveCalls).toBe(1);
    expect(provider.peek("345.md")!.id).toBe(id);
    expect(new TextDecoder().decode(provider.peek("345.md")!.bytes)).toBe("content, edited\n");
  });
});

describe("audit run-3 C-1/C-2: move race", () => {
  const dec = (b: Uint8Array) => new TextDecoder().decode(b);

  it("a peer edit in the move window keeps the base untrusted and replans (local unchanged)", async () => {
    const s = await execSetup();
    s.provider.moveHook = async () => {
      s.provider.seed("a.md", utf8("peer edit"));
    };
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.applied).toHaveLength(0);
    expect(report.needsReplan).toBe(true);
    expect(s.base.entries["b.md"]).toBeDefined();
    expect(s.base.entries["b.md"]?.hash).toBe(s.hash);
    expect(s.base.entries["b.md"]?.rev).toBeUndefined();
    expect(s.base.entries["a.md"]).toBeUndefined();
    expect(dec(s.provider.peek("b.md")!.bytes)).toBe("peer edit");
  });

  it("a peer edit in the move window is not overwritten by the follow-up upload (local edited)", async () => {
    const s = await execSetup();
    const edited = utf8("renamed and edited");
    const editedHash = await sha256Hex(edited);
    await s.local.write("b.md", edited);
    s.triplets[1] = {
      path: "b.md",
      base: null,
      local: { hash: editedHash, size: edited.byteLength },
      remote: null,
      baseContentAvailable: false,
    };
    s.provider.moveHook = async () => {
      s.provider.seed("a.md", utf8("peer edit"));
    };
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.applied).toHaveLength(0);
    expect(report.needsReplan).toBe(true);
    expect(s.base.entries["b.md"]).toBeDefined();
    expect(s.base.entries["b.md"]?.hash).toBe(s.hash);
    expect(s.base.entries["b.md"]?.rev).toBeUndefined();
    expect(s.base.entries["a.md"]).toBeUndefined();
    expect(dec(s.provider.peek("b.md")!.bytes)).toBe("peer edit");
  });

  it("through the sync service: the raced peer edit is pulled or conflicted, never hidden", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const adapter = new FakeDataAdapter();
    adapter.put("012.md", "content\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));
    local.caseInsensitiveFolders = true;
    const svc = new SyncService({
    timers: testTimers,
      provider,
      local,
      baseStore: new MemoryBaseStore(),
      versions: { save: async () => {} },
      settings: () => ({ ...DEFAULT_SETTINGS }),
      events: { onStatus: () => {}, onMassDeletionConfirm: async () => true, onHalt: () => {} },
      logger: new Logger(() => false),
      deviceName: "t",
      openFiles: () => [],
      flushOpenFile: async () => true,
    });
    const sync = async () => {
      svc.requestSync("test");
      await svc.whenIdle();
    };
    await sync();
    adapter.files.set("345.md", adapter.files.get("012.md")!);
    adapter.files.delete("012.md");
    provider.moveHook = async () => {
      provider.moveHook = null;
      provider.seed("012.md", utf8("peer edit\n"));
    };
    await sync();
    await sync();
    const localTexts = [...adapter.files.entries()].map(([, f]) => dec(f.bytes));
    expect(localTexts.some((t) => t.includes("peer edit"))).toBe(true);
    // The peer edit survives settling: the conflict copy that preserved
    // it is itself synced, so the peer text ends up on the remote too —
    // under the copy's name, not silently overwritten at 345.md (whose
    // canonical content is the local side, per conflict resolution).
    await sync();
    const remoteTexts: string[] = [];
    for (const e of await provider.listAll()) {
      remoteTexts.push(dec((await provider.download(e.path)).bytes));
    }
    expect(remoteTexts.some((t) => t.includes("peer edit"))).toBe(true);
  });

  it("moved.rev missing: the executor re-reads the rev and completes normally", async () => {
    const s = await execSetup();
    const original = s.provider.move!.bind(s.provider);
    (s.provider as { move?: unknown }).move = async (from: string, to: string) => {
      await original(from, to);
      return {};
    };
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.applied).toHaveLength(1);
    expect(s.base.entries["b.md"]?.hash).toBe(s.hash);
    expect(s.base.entries["b.md"]?.rev).toBe(s.rev);
    expect(s.base.entries["b.md"]?.rev).toBe(s.provider.peek("b.md")!.rev);
  });

  it("moved.rev missing and rev unverifiable: base keeps the old hash with no rev", async () => {
    const s = await execSetup();
    const original = s.provider.move!.bind(s.provider);
    const origGetRev = s.provider.getRev.bind(s.provider);
    (s.provider as { move?: unknown }).move = async (from: string, to: string) => {
      await original(from, to);
      return {};
    };
    (s.provider as { getRev?: unknown }).getRev = async (p: string) =>
      p === "b.md" ? undefined : origGetRev(p);
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.applied).toHaveLength(1);
    expect(s.base.entries["b.md"]).toBeDefined();
    expect(s.base.entries["b.md"]?.rev).toBeUndefined();
    expect(s.base.entries["b.md"]?.hash).toBe(s.hash);
    expect(s.base.entries["a.md"]).toBeUndefined();
  });

  it("moved.rev missing, rev unverifiable, local edited: no upload on an unverified rev", async () => {
    const s = await execSetup();
    const edited = utf8("renamed and edited");
    const editedHash = await sha256Hex(edited);
    await s.local.write("b.md", edited);
    s.triplets[1] = {
      path: "b.md",
      base: null,
      local: { hash: editedHash, size: edited.byteLength },
      remote: null,
      baseContentAvailable: false,
    };
    const original = s.provider.move!.bind(s.provider);
    const origGetRev = s.provider.getRev.bind(s.provider);
    (s.provider as { move?: unknown }).move = async (from: string, to: string) => {
      await original(from, to);
      return {};
    };
    (s.provider as { getRev?: unknown }).getRev = async (p: string) =>
      p === "b.md" ? undefined : origGetRev(p);
    const report = await executePlan([s.op], s.triplets, s.deps);
    expect(report.needsReplan).toBe(true);
    expect(report.applied).toHaveLength(0);
    expect(s.base.entries["b.md"]).toBeDefined();
    expect(s.base.entries["b.md"]?.rev).toBeUndefined();
    expect(await sha256Hex(s.provider.peek("b.md")!.bytes)).toBe(s.hash);
  });
});
