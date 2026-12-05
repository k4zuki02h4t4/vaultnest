import { describe, expect, it } from "vitest";
import { executePlan, type VersionSink } from "../src/engine/executor";
import { checkMassDeletion } from "../src/engine/guard";
import { sha256Hex, utf8 } from "../src/engine/hash";
import { MemoryLocalAdapter } from "../src/engine/memory-local";
import { explainedDeletes, planWithGuards } from "../src/engine/pipeline";
import type { FileSnapshot, FileTriplet } from "../src/engine/types";
import { Logger } from "../src/log/log";
import { mergeMarkdown } from "../src/merge/merge3";
import { MemoryProvider } from "../src/providers/memory";
import { emptyBase } from "../src/state/store";
import { passthroughTransform } from "../src/transform/transform";

const snap = (hash: string): FileSnapshot => ({ hash, size: hash.length, rev: "r1" });
const triplet = (path: string, o: Partial<FileTriplet>): FileTriplet => ({
  path,
  base: null,
  local: null,
  remote: null,
  baseContentAvailable: false,
  ...o,
});

/** A vault of `total` synced files; the first `deleted` are gone locally. */
function vault(total: number, deleted: number): FileTriplet[] {
  return Array.from({ length: total }, (_, i) =>
    triplet(`f${i}.md`, {
      base: snap("h"),
      remote: snap("h"),
      local: i < deleted ? null : snap("h"),
    }),
  );
}
const names = (n: number, from = 0): Set<string> =>
  new Set(Array.from({ length: n }, (_, i) => `f${from + i}.md`));

describe("planWithGuards: witnessed deletions", () => {
  it("1 of 9 deleted locally with a witness: no confirmation", () => {
    const { ops, safety } = planWithGuards(vault(9, 1), "normal", { localTotal: 8, remoteTotal: 9 }, undefined, undefined, names(1));
    expect(ops.map((o) => o.type)).toEqual(["delete-remote"]);
    expect(safety.requiresConfirmation).toBe(false);
    expect(safety.witnessedDeleteRemoteCount).toBe(1);
  });

  it("1 of 9 deleted locally WITHOUT a witness: confirmation (today's behavior)", () => {
    const { safety } = planWithGuards(vault(9, 1), "normal", { localTotal: 8, remoteTotal: 9 });
    expect(safety.requiresConfirmation).toBe(true);
    expect(safety.deleteRemoteFlagged).toBe(true);
  });

  it("a witness for a path with no base entry explains nothing", () => {
    // Without a base entry the planner plans no delete at all. (The
    // pipeline's own re-check of the triplet shape is exercised on forged
    // ops in "explainedDeletes" below, where it is reachable.)
    const noBase = vault(9, 1).map((x, i) => (i === 0 ? { ...x, base: null } : x));
    const r = planWithGuards(noBase, "normal", { localTotal: 8, remoteTotal: 9 }, undefined, undefined, names(1));
    expect(r.ops.map((o) => o.type)).not.toContain("delete-remote");
    expect(r.safety.witnessedDeleteRemoteCount).toBe(0);
  });

  it("a witness for a path whose file is blocked from the scan explains nothing", () => {
    const ts = vault(9, 1).map((x, i) => (i === 0 ? { ...x, localBlocked: true } : x));
    const r = planWithGuards(ts, "normal", { localTotal: 8, remoteTotal: 9 }, undefined, undefined, names(1));
    expect(r.ops).toEqual([]);
    expect(r.safety.witnessedDeleteRemoteCount).toBe(0);
  });

  it("mixed: 25 witnessed + 1 unwitnessed deletions of 100 trips on the unwitnessed one only when over the ratio", () => {
    // 100 files, 26 deleted locally, 25 witnessed: unwitnessed = 1 (1%) -> passes.
    const pass = planWithGuards(vault(100, 26), "normal", { localTotal: 74, remoteTotal: 100 }, undefined, undefined, names(25));
    expect(pass.safety.requiresConfirmation).toBe(false);
    // 12 unwitnessed (12% > 10%) -> trips.
    const trip = planWithGuards(vault(100, 37), "normal", { localTotal: 63, remoteTotal: 100 }, undefined, undefined, names(25));
    expect(trip.safety.requiresConfirmation).toBe(true);
    expect(trip.safety.deleteRemoteCount).toBe(12);
    expect(trip.safety.witnessedDeleteRemoteCount).toBe(25);
  });

  it("delete-local is never witnessed: 1 of 9 trips the ratio rule even with the path in the set", () => {
    const ts = vault(9, 0).map((x, i) => (i === 0 ? { ...x, remote: null } : x));
    const r = planWithGuards(ts, "normal", { localTotal: 9, remoteTotal: 8 }, undefined, undefined, names(1));
    expect(r.ops.map((o) => o.type)).toEqual(["delete-local"]);
    expect(r.safety.requiresConfirmation).toBe(true);
    expect(r.safety.deleteLocalCount).toBe(1);
  });

  it("content emptying keeps its own semantics next to witnessed deletions", () => {
    // 9 files; one emptied locally (non-empty at base, size 0 now).
    const ts = vault(9, 0).map((x, i) =>
      i === 0 ? { ...x, local: { hash: "e", size: 0 } } : x,
    );
    const r = planWithGuards(ts, "normal", { localTotal: 9, remoteTotal: 9 }, undefined, undefined, names(9));
    expect(r.safety.emptiedCount).toBe(1);
    expect(r.safety.emptiedLocalCount).toBe(1);
    expect(r.safety.emptiedRemoteCount).toBe(0);
    expect(r.safety.requiresConfirmation).toBe(true);
    expect(r.safety.deleteRemoteFlagged).toBe(false);
  });
});

describe("executor: soft delete before delete-local", () => {
  async function setup() {
    const provider = new MemoryProvider();
    const local = new MemoryLocalAdapter();
    const bytes = utf8("precious\n");
    const hash = await sha256Hex(bytes);
    await local.write("note.md", bytes);
    const base = emptyBase();
    base.entries["note.md"] = { hash, size: bytes.byteLength, rev: "r1" };
    const t = triplet("note.md", {
      base: { hash, size: bytes.byteLength, rev: "r1" },
      local: { hash, size: bytes.byteLength },
      remote: null,
    });
    const log: string[] = [];
    const origTrash = local.trash.bind(local);
    local.trash = async (p: string) => {
      log.push(`trash:${p}`);
      await origTrash(p);
    };
    return { provider, local, base, t, log, bytes };
  }

  const deps = (s: Awaited<ReturnType<typeof setup>>, versions: VersionSink) => ({
    provider: s.provider,
    local: s.local,
    transform: passthroughTransform,
    base: s.base,
    commitBase: async () => {},
    versions,
    mergeText: mergeMarkdown,
    deviceName: "t",
    now: () => new Date(),
    logger: new Logger(() => false),
    mergeBaseCacheLimit: 1024,
  });

  it("every delete-local from planWithGuards is saved (side local, right path/bytes) BEFORE the unlink", async () => {
    const s = await setup();
    const { ops } = planWithGuards([s.t], "normal", { localTotal: 1, remoteTotal: 0 });
    expect(ops).toEqual([{ type: "delete-local", path: "note.md" }]);
    const saved: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(ops, [s.t], deps(s, {
      save: async (path, side, bytes) => {
        s.log.push(`save:${side}:${path}`);
        saved.push({ path, side, text: new TextDecoder().decode(bytes) });
      },
    }));
    expect(report.applied).toHaveLength(1);
    expect(s.log).toEqual(["save:local:note.md", "trash:note.md"]);
    expect(saved).toEqual([{ path: "note.md", side: "local", text: "precious\n" }]);
    expect(await s.local.exists("note.md")).toBe(false);
    expect(s.base.entries["note.md"]).toBeUndefined();
  });

  it("a failing copy blocks the unlink: op reported failed, file and base entry kept", async () => {
    const s = await setup();
    const { ops } = planWithGuards([s.t], "normal", { localTotal: 1, remoteTotal: 0 });
    const report = await executePlan(ops, [s.t], deps(s, {
      save: async () => {
        throw new Error("disk full");
      },
    }));
    expect(report.applied).toEqual([]);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]!.error.message).toContain("disk full");
    expect(s.log).toEqual([]);
    expect(await s.local.exists("note.md")).toBe(true);
    expect(s.base.entries["note.md"]).toBeDefined();
  });

  it("no copy is made when the local file changed since planning (nothing deleted either)", async () => {
    const s = await setup();
    await s.local.write("note.md", utf8("edited meanwhile\n"));
    let saves = 0;
    const report = await executePlan([{ type: "delete-local", path: "note.md" }], [s.t], deps(s, {
      save: async () => {
        saves += 1;
      },
    }));
    expect(report.needsReplan).toBe(true);
    expect(saves).toBe(0);
    expect(await s.local.exists("note.md")).toBe(true);
  });

  it("delete-remote makes no local copy", async () => {
    const s = await setup();
    const t = triplet("note.md", { base: snap("h"), remote: snap("h"), local: null });
    s.provider.seed("note.md", s.bytes);
    let saves = 0;
    const { ops } = planWithGuards([t], "normal", { localTotal: 0, remoteTotal: 1 }, undefined, undefined, names(0));
    expect(ops.map((o) => o.type)).toEqual(["delete-remote"]);
    await executePlan(ops, [t], deps(s, {
      save: async () => {
        saves += 1;
      },
    }));
    expect(saves).toBe(0);
  });
});

describe("explainedDeletes: the triplet re-check, against ops the planner never makes", () => {
  const del = (path: string) => ({ type: "delete-remote" as const, path });
  it("explains a delete-remote only when base is present, local absent and not blocked", () => {
    const triplets = [
      triplet("real.md", { base: snap("h"), remote: snap("h"), local: null }),
      triplet("nobase.md", { base: null, remote: snap("h"), local: null }),
      triplet("present.md", { base: snap("h"), remote: snap("h"), local: snap("h") }),
      triplet("blocked.md", { base: snap("h"), remote: snap("h"), local: null, localBlocked: true }),
    ];
    const forged = ["real.md", "nobase.md", "present.md", "blocked.md", "missing.md"].map(del);
    const witnessed = new Set(["real.md", "nobase.md", "present.md", "blocked.md", "missing.md"]);
    expect([...explainedDeletes(forged, triplets, witnessed)]).toEqual(["real.md"]);
  });

  it("ignores ops that are not delete-remote and paths outside the witness set", () => {
    const triplets = [triplet("a.md", { base: snap("h"), remote: snap("h"), local: null })];
    expect(explainedDeletes([{ type: "delete-local", path: "a.md" }], triplets, new Set(["a.md"])).size).toBe(0);
    expect(explainedDeletes([del("a.md")], triplets, new Set()).size).toBe(0);
  });

  it("builds no triplet map without a delete-remote op or a witness", () => {
    let mapped = 0;
    const trip = triplet("a.md", { base: snap("h"), remote: snap("h"), local: null });
    const spy = new Proxy([trip], {
      get(target, prop, recv) {
        if (prop === Symbol.iterator || prop === "map") mapped++;
        return Reflect.get(target, prop, recv) as unknown;
      },
    });
    explainedDeletes([del("a.md")], spy, new Set());
    explainedDeletes([{ type: "delete-local", path: "a.md" }], spy, new Set(["a.md"]));
    expect(mapped).toBe(0);
    explainedDeletes([del("a.md")], spy, new Set(["a.md"]));
    expect(mapped).toBeGreaterThan(0);
  });

  it("checkMassDeletion trusts the set it is given: only the pipeline's re-check protects it", () => {
    const ops = [del("a.md"), del("b.md")];
    const explained = explainedDeletes(ops, [triplet("a.md", { base: snap("h"), remote: snap("h"), local: null })], new Set(["a.md", "b.md"]));
    const r = checkMassDeletion(ops, { localTotal: 5, remoteTotal: 5 }, undefined, explained);
    expect(r.witnessedDeleteRemoteCount).toBe(1);
    expect(r.deleteRemoteCount).toBe(1);
  });
});
