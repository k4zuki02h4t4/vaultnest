import { describe, expect, it } from "vitest";
import { executePlan } from "../src/engine/executor";
import { assessSituation } from "../src/engine/guard";
import { fromUtf8, sha256Hex, utf8 } from "../src/engine/hash";
import { MemoryLocalAdapter } from "../src/engine/memory-local";
import { planWithGuards } from "../src/engine/pipeline";
import { buildTriplets } from "../src/engine/session";
import { Logger } from "../src/log/log";
import { mergeMarkdown } from "../src/merge/merge3";
import { MemoryProvider } from "../src/providers/memory";
import { emptyBase, type BaseStoreData } from "../src/state/store";
import { passthroughTransform } from "../src/transform/transform";
import type { PlanMode } from "../src/engine/types";

class Device {
  readonly local = new MemoryLocalAdapter();
  baseData: BaseStoreData = emptyBase();
  hasSynced = false;
  guardFired = false;
  readonly savedVersions: { path: string; side: string; text: string }[] = [];

  constructor(
    readonly name: string,
    readonly provider: MemoryProvider,
  ) {}

  async write(path: string, text: string): Promise<void> {
    await this.local.write(path, utf8(text));
  }

  async read(path: string): Promise<string | null> {
    const bytes = await this.local.read(path);
    return bytes ? fromUtf8(bytes) : null;
  }

  async sync(): Promise<void> {
    const localList = await this.local.listWithHashes();
    const remoteList = await this.provider.listAll();
    const situation = assessSituation({
      hasState: this.hasSynced,
      stateFileCount: Object.keys(this.baseData.entries).length,
      localCount: localList.size,
      remoteCount: remoteList.length,
      markerVaultId: "vault-1",
      expectedVaultId: "vault-1",
    });
    if (situation.kind.startsWith("halt")) {
      throw new Error(`sync halted: ${situation.kind}`);
    }
    const mode: PlanMode =
      situation.kind === "initial-integration" ? "initial-integration" : "normal";

    const triplets = await buildTriplets({
      base: this.baseData,
      local: localList,
      remote: remoteList,
      caseInsensitive: this.provider.capabilities.caseInsensitivePaths,
      hashRemote: async (entry) => {
        const got = await this.provider.download(entry.path);
        return sha256Hex(await passthroughTransform.decode(got.bytes));
      },
    });
    const { ops, safety } = planWithGuards(triplets, mode, {
      localTotal: localList.size,
      remoteTotal: remoteList.length,
    });
    if (safety.requiresConfirmation) this.guardFired = true; // tests auto-approve
    const report = await executePlan(ops, triplets, {
      provider: this.provider,
      local: this.local,
      transform: passthroughTransform,
      base: this.baseData,
      commitBase: async () => {},
      versions: {
        save: async (path, side, bytes) => {
          this.savedVersions.push({ path, side, text: fromUtf8(bytes) });
        },
      },
      mergeText: mergeMarkdown,
      deviceName: this.name,
      now: () => new Date("2026-12-02T00:00:00Z"),
      logger: new Logger(() => false),
      mergeBaseCacheLimit: 1024 * 1024,
    });
    expect(report.failed).toEqual([]);
    this.hasSynced = true;
    if (report.needsReplan) await this.sync();
  }
}

function setup() {
  const provider = new MemoryProvider();
  const a = new Device("PhoneA", provider);
  const b = new Device("PhoneB", provider);
  return { provider, a, b };
}

describe("two-device sync over the memory provider", () => {
  it("uploads from A and downloads to B", async () => {
    const { a, b } = setup();
    await a.write("note.md", "hello\n");
    await a.sync();
    await b.sync();
    expect(await b.read("note.md")).toBe("hello\n");
  });

  it("propagates edits both ways", async () => {
    const { a, b } = setup();
    await a.write("note.md", "v1\n");
    await a.sync();
    await b.sync();
    await b.write("note.md", "v2\n");
    await b.sync();
    await a.sync();
    expect(await a.read("note.md")).toBe("v2\n");
  });

  it("auto-merges edits in different regions and keeps pre-merge versions", async () => {
    const { a, b } = setup();
    await a.write("note.md", "l1\nl2\nl3\nl4\nl5\n");
    await a.sync();
    await b.sync();

    await a.write("note.md", "A1\nl2\nl3\nl4\nl5\n");
    await b.write("note.md", "l1\nl2\nl3\nl4\nB5\n");
    await a.sync();
    await b.sync(); // merges here
    await a.sync();

    expect(await a.read("note.md")).toBe("A1\nl2\nl3\nl4\nB5\n");
    expect(await b.read("note.md")).toBe("A1\nl2\nl3\nl4\nB5\n");
    expect(b.savedVersions.map((v) => v.side).sort()).toEqual(["local", "remote"]);
  });

  it("same-region edits keep both versions via a conflict copy", async () => {
    const { a, b } = setup();
    await a.write("note.md", "one\ntwo\nthree\n");
    await a.sync();
    await b.sync();

    await a.write("note.md", "one\nA-two\nthree\n");
    await b.write("note.md", "one\nB-two\nthree\n");
    await a.sync();
    await b.sync();
    await b.sync(); // upload the conflict copy
    await a.sync();

    const aMain = await a.read("note.md");
    const bMain = await b.read("note.md");
    expect(aMain).toBe(bMain);
    const all = [aMain];
    for (const name of ["note (conflict 2026-12-02 PhoneB).md"]) {
      all.push(await a.read(name));
      expect(await b.read(name)).toBe(await a.read(name));
    }
    expect(all.join("")).toContain("A-two");
    expect(all.join("")).toContain("B-two");
  });

  it("propagates deletions", async () => {
    const { a, b } = setup();
    await a.write("note.md", "x\n");
    await a.write("keep.md", "y\n");
    await a.sync();
    await b.sync();
    await a.local.trash("note.md");
    await a.sync();
    await b.sync();
    expect(await b.read("note.md")).toBeNull();
    expect(b.local.trashed).toContain("note.md");
    expect(await b.read("keep.md")).toBe("y\n");
  });

  it("delete x edit keeps the edited file", async () => {
    const { a, b } = setup();
    await a.write("note.md", "x\n");
    await a.write("keep.md", "y\n");
    await a.sync();
    await b.sync();
    await a.local.trash("note.md");
    await b.write("note.md", "edited\n");
    await a.sync();
    await b.sync();
    await a.sync();
    expect(await a.read("note.md")).toBe("edited\n");
    expect(await b.read("note.md")).toBe("edited\n");
  });

  it("initial integration never deletes: same path, different content conflicts", async () => {
    const { a, b } = setup();
    await a.write("shared.md", "from A\n");
    await a.write("only-a.md", "a\n");
    await b.write("shared.md", "from B\n");
    await b.write("only-b.md", "b\n");
    await a.sync(); // initial upload
    await b.sync(); // initial integration for B
    await b.sync();
    await a.sync();

    expect(await a.read("only-b.md")).toBe("b\n");
    expect(await b.read("only-a.md")).toBe("a\n");
    const aShared = await a.read("shared.md");
    const bShared = await b.read("shared.md");
    expect(aShared).toBe(bShared);
    const copies = ["shared (conflict 2026-12-02 PhoneB).md"];
    let combined = aShared ?? "";
    for (const c of copies) combined += (await a.read(c)) ?? "";
    expect(combined).toContain("from A");
    expect(combined).toContain("from B");
  });
});
