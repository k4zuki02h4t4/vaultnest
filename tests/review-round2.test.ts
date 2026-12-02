import { describe, expect, it } from "vitest";
import { executePlan } from "../src/engine/executor";
import { fromUtf8, sha256Hex, utf8 } from "../src/engine/hash";
import { MemoryLocalAdapter } from "../src/engine/memory-local";
import { planSync } from "../src/engine/planner";
import { buildTriplets } from "../src/engine/session";
import { Logger } from "../src/log/log";
import { mergeMarkdown } from "../src/merge/merge3";
import { MemoryProvider } from "../src/providers/memory";
import { emptyBase, type BaseStoreData } from "../src/state/store";
import { passthroughTransform } from "../src/transform/transform";
import type { PresentFile } from "../src/engine/types";

const hashOf = async (text: string) => sha256Hex(utf8(text));
const present = async (text: string): Promise<PresentFile> => ({
  hash: await hashOf(text),
  size: utf8(text).byteLength,
});

describe("review round 2 fixes", () => {
  it("N5: duplicate-cased base entries are pruned to the canonical one", async () => {
    const content = await present("hello\n");
    const base: BaseStoreData = {
      ...emptyBase(),
      entries: {
        "Note.md": { hash: "stale-hash", size: 999, rev: "r0" },
        "note.md": { hash: content.hash, size: content.size, rev: "r1" },
      },
    };
    const triplets = await buildTriplets({
      base,
      local: new Map([["note.md", content]]),
      remote: [{ path: "note.md", rev: "r1", size: content.size }],
      caseInsensitive: true,
      hashRemote: async () => {
        throw new Error("must not download");
      },
    });
    expect(triplets).toHaveLength(1);
    expect(triplets[0]?.base?.hash).toBe(content.hash);
    expect(Object.keys(base.entries)).toEqual(["note.md"]);
    expect(planSync(triplets, "normal")).toEqual([]);
  });

  it("N19: two local files differing only in case are blocked, not dropped", async () => {
    const a = await present("a\n");
    const A = await present("A\n");
    const triplets = await buildTriplets({
      base: emptyBase(),
      local: new Map([
        ["a.md", a],
        ["A.md", A],
      ]),
      remote: [],
      caseInsensitive: true,
      hashRemote: async () => "",
    });
    expect(triplets).toHaveLength(1);
    expect(triplets[0]?.localBlocked).toBe(true);
    expect(planSync(triplets, "normal")).toEqual([]);
  });

  it("N6: CRLF frontmatter still gets the duplicate-key check", () => {
    const base = "---\r\ntitle: a\r\ntags: [x]\r\nauthor: me\r\n---\r\nbody\r\n";
    const local = "---\r\ntitle: a\r\nstatus: done\r\ntags: [x]\r\nauthor: me\r\n---\r\nbody\r\n";
    const remote = "---\r\ntitle: a\r\ntags: [x]\r\nauthor: me\r\nstatus: draft\r\n---\r\nbody\r\n";
    expect(mergeMarkdown(base, local, remote).clean).toBe(false);
  });

  it("NL3: a CRLF frontmatter merge keeps CRLF endings throughout", () => {
    const base = "---\r\ntitle: a\r\nauthor: me\r\n---\r\nbody\r\n";
    const local = "---\r\ntitle: b\r\nauthor: me\r\n---\r\nbody\r\n";
    const remote = "---\r\ntitle: a\r\nauthor: z\r\n---\r\nbody\r\n";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toContain("title: b\r\n");
    expect(out.text).toContain("author: z\r\n");
    expect(out.text.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("N18: a file ending at the closing marker gains no trailing newline", () => {
    const base = "---\ntitle: a\nauthor: me\n---";
    const local = "---\ntitle: b\nauthor: me\n---";
    const remote = "---\ntitle: a\nauthor: z\n---";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toBe("---\ntitle: b\nauthor: z\n---");
  });

  it("N15: quoted commas inside flow lists survive the set merge", () => {
    const base = '---\ntags: [a, "b, c"]\n---\nbody\n';
    const local = '---\ntags: [a, "b, c", d]\n---\nbody\n';
    const remote = '---\ntags: ["b, c"]\n---\nbody\n';
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toContain('"b, c"');
    expect(out.text).toContain("d");
    expect(out.text).not.toContain("[a,");
  });

  it("L22: typing during a merge aborts it and keeps the typed text", async () => {
    const baseText = "---\ntitle: a\n---\nl1\nl2\nl3\n";
    const localText = "---\ntitle: b\n---\nl1\nl2\nl3\n";
    const remoteText = "---\ntitle: a\n---\nl1\nl2\nL3\n";
    const provider = new MemoryProvider();
    const rev = provider.seed("note.md", utf8(remoteText));
    const local = new MemoryLocalAdapter();
    await local.write("note.md", utf8(localText));
    const base: BaseStoreData = {
      ...emptyBase(),
      entries: {
        "note.md": {
          hash: await hashOf(baseText),
          size: utf8(baseText).byteLength,
          rev: "r0",
          cachedBody: utf8(baseText),
        },
      },
    };
    // The user types while the remote body is being downloaded.
    const realDownload = provider.download.bind(provider);
    provider.download = async (p: string) => {
      const got = await realDownload(p);
      await local.write("note.md", utf8("typed meanwhile\n"));
      return got;
    };
    const triplets = [
      {
        path: "note.md",
        base: { hash: await hashOf(baseText), size: utf8(baseText).byteLength, rev: "r0" },
        local: await present(localText),
        remote: { ...(await present(remoteText)), rev },
        baseContentAvailable: true,
      },
    ];
    const ops = planSync(triplets, "normal");
    expect(ops.map((o) => o.type)).toEqual(["merge"]);
    const report = await executePlan(ops, triplets, {
      provider,
      local,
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
    expect(await local.read("note.md").then((b) => b && fromUtf8(b))).toBe("typed meanwhile\n");
  });
});
