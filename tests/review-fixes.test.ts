import { describe, expect, it } from "vitest";
import { executePlan, type LocalAdapter } from "../src/engine/executor";
import { assessSituation } from "../src/engine/guard";
import { fromUtf8, sha256Hex, utf8 } from "../src/engine/hash";
import { MemoryLocalAdapter } from "../src/engine/memory-local";
import { planSync } from "../src/engine/planner";
import { buildTriplets } from "../src/engine/session";
import { Logger } from "../src/log/log";
import { mergeMarkdown } from "../src/merge/merge3";
import { MemoryProvider } from "../src/providers/memory";
import { ProviderError } from "../src/providers/provider";
import { emptyBase, type BaseStoreData } from "../src/state/store";
import { passthroughTransform } from "../src/transform/transform";
import type { PresentFile } from "../src/engine/types";

const hashOf = async (text: string) => sha256Hex(utf8(text));
const present = async (text: string): Promise<PresentFile> => ({
  hash: await hashOf(text),
  size: utf8(text).byteLength,
});

describe("review round 1 fixes", () => {
  it("H1: NFD local name still matches the NFC remote file", async () => {
    const nfc = "データ.md".normalize("NFC");
    const nfd = "データ.md".normalize("NFD");
    expect(nfc).not.toBe(nfd);
    const content = await present("hello\n");
    const base: BaseStoreData = {
      ...emptyBase(),
      entries: { [nfc]: { hash: content.hash, size: content.size, rev: "r1" } },
    };
    const triplets = await buildTriplets({
      base,
      local: new Map([[nfd, content]]),
      remote: [{ path: nfc, rev: "r1", size: content.size }],
      hashRemote: async () => {
        throw new Error("must not download: rev matches base");
      },
    });
    expect(triplets).toHaveLength(1);
    expect(triplets[0]?.local).not.toBeNull();
    expect(planSync(triplets, "normal")).toEqual([]);
  });

  it("M10: case-variant paths are one file for case-insensitive providers", async () => {
    const content = await present("hello\n");
    const base: BaseStoreData = {
      ...emptyBase(),
      entries: { "Note.md": { hash: content.hash, size: content.size, rev: "r1" } },
    };
    const triplets = await buildTriplets({
      base,
      local: new Map([["NOTE.md", content]]),
      remote: [{ path: "note.md", rev: "r1", size: content.size }],
      caseInsensitive: true,
      hashRemote: async () => {
        throw new Error("must not download");
      },
    });
    expect(triplets).toHaveLength(1);
    expect(planSync(triplets, "normal")).toEqual([]);
  });

  it("M6: a blocked (oversized) local path produces no operations", async () => {
    const content = await present("big\n");
    const base: BaseStoreData = {
      ...emptyBase(),
      entries: { "big.bin": { hash: content.hash, size: content.size, rev: "r1" } },
    };
    const triplets = await buildTriplets({
      base,
      local: new Map(),
      remote: [{ path: "big.bin", rev: "r1", size: content.size }],
      blockedLocalPaths: new Set(["big.bin"]),
      hashRemote: async () => content.hash,
    });
    expect(triplets[0]?.localBlocked).toBe(true);
    // Without the flag this would be delete-remote.
    expect(planSync(triplets, "normal")).toEqual([]);
  });

  it("M5: remote emptied with marker present halts; local shrunk halts", () => {
    const baseInput = {
      hasState: true,
      stateFileCount: 10,
      localCount: 10,
      remoteCount: 10,
      markerVaultId: "A",
      expectedVaultId: "A",
    };
    expect(assessSituation({ ...baseInput, remoteCount: 0 }).kind).toBe("halt-remote-emptied");
    expect(assessSituation({ ...baseInput, localCount: 4 }).kind).toBe("halt-local-shrunk");
    expect(assessSituation({ ...baseInput, localCount: 5 }).kind).toBe("ok");
  });

  it("M8: memory provider match on a missing file is not-found", async () => {
    const provider = new MemoryProvider();
    await expect(
      provider.upload("x.md", utf8("x"), { mode: "match", rev: "r1" }),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("H2: a second conflict on the same day gets a numbered copy, nothing overwritten", async () => {
    const provider = new MemoryProvider();
    const local = new MemoryLocalAdapter();
    const base: BaseStoreData = emptyBase();
    await local.write("note.md", utf8("local v1\n"));
    const rev = provider.seed("note.md", utf8("remote v1\n"));

    const runConflict = async (localText: string, remoteText: string) => {
      await local.write("note.md", utf8(localText));
      const remoteRev = provider.seed("note.md", utf8(remoteText));
      const triplets = [
        {
          path: "note.md",
          base: null,
          local: await present(localText),
          remote: { ...(await present(remoteText)), rev: remoteRev },
          baseContentAvailable: false,
        },
      ];
      const ops = planSync(triplets, "normal");
      expect(ops.map((o) => o.type)).toEqual(["conflict"]);
      const report = await executePlan(ops, triplets, {
        provider,
        local,
        transform: passthroughTransform,
        base,
        commitBase: async () => {},
        versions: { save: async () => {} },
        mergeText: mergeMarkdown,
        deviceName: "PhoneB",
        now: () => new Date(2026, 11, 2),
        logger: new Logger(() => false),
        mergeBaseCacheLimit: 1024,
      });
      expect(report.failed).toEqual([]);
      void rev;
    };

    await runConflict("local v1\n", "remote v1\n");
    await runConflict("local v2\n", "remote v2\n");

    const first = await local.read("note (conflict 2026-12-02 PhoneB).md");
    const second = await local.read("note (conflict 2026-12-02 PhoneB) 2.md");
    expect(first && fromUtf8(first)).toBe("remote v1\n");
    expect(second && fromUtf8(second)).toBe("remote v2\n");
  });

  it("H4: typing during a download stops the overwrite", async () => {
    const inner = new MemoryLocalAdapter();
    await inner.write("note.md", utf8("old\n"));
    const innerProvider = new MemoryProvider();
    innerProvider.seed("note.md", utf8("remote new\n"));
    // The user types while the network download is in flight.
    const provider: MemoryProvider = Object.create(innerProvider) as MemoryProvider;
    const realDownload = innerProvider.download.bind(innerProvider);
    provider.download = async (p: string) => {
      const got = await realDownload(p);
      await inner.write("note.md", utf8("typed meanwhile\n"));
      return got;
    };
    const racingLocal: LocalAdapter = inner;
    const base: BaseStoreData = {
      ...emptyBase(),
      entries: { "note.md": { hash: await hashOf("old\n"), size: 4, rev: "r0" } },
    };
    const triplets = [
      {
        path: "note.md",
        base: { hash: await hashOf("old\n"), size: 4, rev: "r0" },
        local: await present("old\n"),
        remote: { ...(await present("remote new\n")), rev: "r1" },
        baseContentAvailable: false,
      },
    ];
    const ops = planSync(triplets, "normal");
    expect(ops.map((o) => o.type)).toEqual(["download"]);
    const report = await executePlan(ops, triplets, {
      provider,
      local: racingLocal,
      transform: passthroughTransform,
      base,
      commitBase: async () => {},
      versions: { save: async () => {} },
      mergeText: mergeMarkdown,
      deviceName: "PhoneB",
      now: () => new Date(),
      logger: new Logger(() => false),
      mergeBaseCacheLimit: 1024,
    });
    expect(report.applied).toEqual([]);
    expect(report.needsReplan).toBe(true);
    expect(await inner.read("note.md").then((b) => b && fromUtf8(b))).toBe("typed meanwhile\n");
  });

  it("I4: an interruption mid-plan keeps confirmed progress and resumes cleanly", async () => {
    const provider = new MemoryProvider();
    const local = new MemoryLocalAdapter();
    await local.write("a.md", utf8("a\n"));
    await local.write("b.md", utf8("b\n"));
    const base: BaseStoreData = emptyBase();
    const persisted: BaseStoreData[] = [];
    const deps = {
      provider,
      local,
      transform: passthroughTransform,
      base,
      commitBase: async (b: BaseStoreData) => {
        persisted.push(structuredClone(b));
      },
      versions: { save: async () => {} },
      mergeText: mergeMarkdown,
      deviceName: "PhoneB",
      now: () => new Date(),
      logger: new Logger(() => false),
      mergeBaseCacheLimit: 1024,
    };
    const mkTriplets = async () => [
      { path: "a.md", base: null, local: await present("a\n"), remote: null, baseContentAvailable: false },
      { path: "b.md", base: null, local: await present("b\n"), remote: null, baseContentAvailable: false },
    ];

    // Fail the second provider call: a.md's upload commits, b.md's fails
    // mid-plan. The persisted base must already contain a.md (I4).
    provider.failOnCall(2, new ProviderError("network", "boom"));
    const t1 = await mkTriplets();
    const r1 = await executePlan(planSync(t1, "normal"), t1, deps);
    expect(r1.applied.map((o) => o.path)).toEqual(["a.md"]);
    expect(r1.failed.map((f) => f.op.path)).toEqual(["b.md"]);
    const lastPersisted = persisted[persisted.length - 1];
    expect(lastPersisted?.entries["a.md"]).toBeDefined();
    expect(lastPersisted?.entries["b.md"]).toBeUndefined();

    // Resume against the real remote state: only b.md is still missing,
    // so only b.md may be uploaded (a.md must not be sent again).
    const remoteList = await provider.listAll();
    const resumed = await buildTriplets({
      base,
      local: await local.listWithHashes(),
      remote: remoteList,
      hashRemote: async (e) => sha256Hex((await provider.download(e.path)).bytes),
    });
    const resumeOps = planSync(resumed, "normal");
    expect(resumeOps.map((o) => `${o.type}:${o.path}`)).toEqual(["upload-new:b.md"]);
    const r2 = await executePlan(resumeOps, resumed, deps);
    expect(r2.failed).toEqual([]);
    expect(r2.applied.map((o) => o.path)).toEqual(["b.md"]);
    expect(provider.peek("a.md")).not.toBeNull();
    expect(provider.peek("b.md")).not.toBeNull();
  });

  it("M9: with a trash-less provider the remote body is saved before delete", async () => {
    const provider = new MemoryProvider({ trash: false });
    const rev = provider.seed("gone.md", utf8("precious\n"));
    const local = new MemoryLocalAdapter();
    const base: BaseStoreData = {
      ...emptyBase(),
      entries: { "gone.md": { hash: await hashOf("precious\n"), size: 9, rev } },
    };
    const saved: string[] = [];
    const triplets = [
      {
        path: "gone.md",
        base: { hash: await hashOf("precious\n"), size: 9, rev },
        local: null,
        remote: { ...(await present("precious\n")), rev },
        baseContentAvailable: false,
      },
    ];
    const ops = planSync(triplets, "normal");
    expect(ops.map((o) => o.type)).toEqual(["delete-remote"]);
    const report = await executePlan(ops, triplets, {
      provider,
      local,
      transform: passthroughTransform,
      base,
      commitBase: async () => {},
      versions: {
        save: async (path, side, bytes) => {
          saved.push(`${path}:${side}:${fromUtf8(bytes)}`);
        },
      },
      mergeText: mergeMarkdown,
      deviceName: "PhoneB",
      now: () => new Date(),
      logger: new Logger(() => false),
      mergeBaseCacheLimit: 1024,
    });
    expect(report.failed).toEqual([]);
    expect(saved).toEqual(["gone.md:remote:precious\n"]);
    expect(provider.peek("gone.md")).toBeNull();
  });
});

describe("merge refinements", () => {
  it("M11: far-apart additions of the same frontmatter key do not duplicate it", () => {
    const base = "---\ntitle: a\ntags: [x]\nauthor: me\n---\nbody\n";
    const local = "---\ntitle: a\nstatus: done\ntags: [x]\nauthor: me\n---\nbody\n";
    const remote = "---\ntitle: a\ntags: [x]\nauthor: me\nstatus: draft\n---\nbody\n";
    const out = mergeMarkdown(base, local, remote);
    // Two different values for one key cannot both win: must conflict
    // rather than emit a duplicate key.
    expect(out.clean).toBe(false);
  });

  it("L14: flow-list values set-merge (deletion sticks, additions combine)", () => {
    const base = "---\ntags: [a, b]\n---\nbody\n";
    const local = "---\ntags: [a, c]\n---\nbody\n";
    const remote = "---\ntags: [a, b, d]\n---\nbody\n";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toContain("tags: [a, c, d]");
  });

  it("L14: block-list values set-merge", () => {
    const base = "---\ntags:\n  - a\n  - b\n---\nbody\n";
    const local = "---\ntags:\n  - a\n  - c\n---\nbody\n";
    const remote = "---\ntags:\n  - a\n  - b\n  - d\n---\nbody\n";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toContain("- a");
    expect(out.text).toContain("- c");
    expect(out.text).toContain("- d");
    expect(out.text).not.toContain("- b");
  });

  it("CRLF line endings survive a clean merge", () => {
    const base = "l1\r\nl2\r\nl3\r\nl4\r\nl5\r\n";
    const local = "L1\r\nl2\r\nl3\r\nl4\r\nl5\r\n";
    const remote = "l1\r\nl2\r\nl3\r\nl4\r\nL5\r\n";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toBe("L1\r\nl2\r\nl3\r\nl4\r\nL5\r\n");
  });

  it("frontmatter closing '...' is preserved", () => {
    const base = "---\ntitle: a\n...\nbody\n";
    const local = "---\ntitle: b\n...\nbody\n";
    const remote = "---\ntitle: a\n...\nBODY\n";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toContain("\n...\n");
    expect(out.text).toContain("title: b");
  });
});
