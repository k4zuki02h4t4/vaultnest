import { describe, expect, it } from "vitest";
import { pauseGeneration, readMarker, updateMarkerSharing, type SharingMarker } from "../src/app/marker";
import { MARKER_FILE, ObsidianLocalAdapter } from "../src/app/obsidian-local";
import {
  clearSharingDeviceState,
  DEFAULT_SETTINGS,
  sanitizeSettings,
  type VaultNestSettings,
} from "../src/app/settings";
import { SyncService, type ShareNotice } from "../src/app/sync-service";
import { fromUtf8 } from "../src/engine/hash";
import { pathKey } from "../src/engine/paths";
import { RenameJournal } from "../src/engine/move";
import { Logger } from "../src/log/log";
import { MemoryProvider } from "../src/providers/memory";
import { linksAtPath, ProviderError, type ShareLink, type ShareLinks } from "../src/providers/provider";
import { SharePhase, type SharePropsChange } from "../src/share/phase";
import { approvalKey } from "../src/share/plan";
import { MemoryBaseStore } from "../src/state/store";
import { FakeDataAdapter, fakeApp, testTimers } from "./fake-adapter";
import { fakePropsWriter, frontmatterOf, miniYaml, note, textOf, utf8 } from "./share-helpers";

// ---------------------------------------------------------------------------
// Harness: one device = one vault (FakeDataAdapter) + one SyncService with
// the share host wired to the test YAML parser and processFrontMatter fake.
// ---------------------------------------------------------------------------

interface Device {
  adapter: FakeDataAdapter;
  svc: SyncService;
  settings: VaultNestSettings;
  notices: ShareNotice[];
  defer: Set<string>;
  journal: RenameJournal;
  baseStore: MemoryBaseStore;
}

function device(
  provider: MemoryProvider,
  opts: {
    name?: string;
    enabled?: boolean;
    settings?: Partial<VaultNestSettings>;
    /** Reuse a vault and its settings object (a plugin restart). */
    restartOf?: Device;
  } = {},
): Device {
  opts.restartOf?.svc.dispose();
  const adapter = opts.restartOf?.adapter ?? new FakeDataAdapter();
  const baseStore = opts.restartOf?.baseStore ?? new MemoryBaseStore();
  const enabled = opts.enabled ?? true;
  const settings: VaultNestSettings = opts.restartOf?.settings ?? {
    ...DEFAULT_SETTINGS,
    sharingEnabled: enabled,
    sharingConfirmed: enabled,
    ...opts.settings,
  };
  const notices: ShareNotice[] = [];
  const defer = new Set<string>();
  const journal = new RenameJournal();
  const local = new ObsidianLocalAdapter(fakeApp(adapter));
  local.caseInsensitiveFolders = true;
  const svc = new SyncService({
    timers: testTimers,
    provider,
    local,
    baseStore,
    versions: { save: async () => {} },
    settings: () => settings,
    events: { onStatus: () => {}, onMassDeletionConfirm: async () => true, onHalt: () => {} },
    logger: new Logger(() => false),
    deviceName: opts.name ?? "dev",
    openFiles: () => [],
    flushOpenFile: async () => true,
    renameJournal: journal,
    share: {
      parseYaml: miniYaml,
      writeProps: fakePropsWriter(adapter, defer),
      notify: (n) => notices.push(n),
      saveSettings: async () => {},
    },
  });
  return { adapter, svc, settings, notices, defer, journal, baseStore };
}

/** One sync run with the share phase forced (no 10-minute wait). */
async function sync(d: Device): Promise<void> {
  d.svc.requestSharePhase("test");
  await d.svc.whenIdle();
}

const fm = (d: Device, path: string): Record<string, unknown> => frontmatterOf(textOf(d.adapter, path));
const remoteText = (p: MemoryProvider, path: string): string => fromUtf8(p.peek(path)!.bytes);
const ofType = (d: Device, type: ShareNotice["type"]): ShareNotice[] =>
  d.notices.filter((n) => n.type === type);
const keyOf = (p: MemoryProvider, url: string): string | null => p.sharing!.linkKeyOf(url);

/** A device with one published, linked, synced note "n.md". */
async function publishedNote(path = "n.md"): Promise<{ provider: MemoryProvider; d: Device; url: string }> {
  const provider = new MemoryProvider({ caseInsensitive: true });
  const d = device(provider);
  d.adapter.put("keep.md", "unrelated\n");
  d.adapter.put(path, note({ publish: true }));
  await sync(d);
  const url = fm(d, path)["sharelink"] as string;
  expect(typeof url).toBe("string");
  d.notices.length = 0;
  return { provider, d, url };
}

// ---------------------------------------------------------------------------

describe("MemoryProvider sharing fake reproduces the verified Dropbox behavior (SHARE-SPEC 11.1)", () => {
  it("V1: a move keeps the link; only the URL's name segment follows", async () => {
    const p = new MemoryProvider({ caseInsensitive: true });
    p.seed("012.md", utf8("x"));
    const a = await p.sharing!.ensureLink("012.md");
    await p.move!("012.md", "345.md");
    const [b] = p.linksOf("345.md");
    expect(b!.key).toBe(a.key);
    expect(b!.url).toContain("345.md");
    expect(a.url).toContain("012.md");
    expect(p.sharing!.linkKeyOf(a.url)).toBe(p.sharing!.linkKeyOf(b!.url));
  });

  it("V2: a deleted file shows no link; V3: restoring brings the same link back", async () => {
    const p = new MemoryProvider({ caseInsensitive: true });
    p.seed("n.md", utf8("x"));
    const a = await p.sharing!.ensureLink("n.md");
    p.trashFile("n.md");
    expect(await p.sharing!.listLinks()).toEqual([]);
    expect(await p.sharing!.listLinksForFile("n.md")).toEqual([]);
    p.restore("n.md");
    expect((await p.sharing!.listLinks()).map((l) => l.url)).toEqual([a.url]);
  });

  it("V5: ensureLink on a linked file returns the existing link", async () => {
    const p = new MemoryProvider({ caseInsensitive: true });
    p.seed("n.md", utf8("x"));
    const a = await p.sharing!.ensureLink("n.md");
    const b = await p.sharing!.ensureLink("n.md");
    expect(b.key).toBe(a.key);
    expect(p.linksOf("n.md")).toHaveLength(1);
  });

  it("U1: re-uploading a deleted file's content does not bring the link back", async () => {
    const p = new MemoryProvider({ caseInsensitive: true });
    p.seed("n.md", utf8("x"));
    await p.sharing!.ensureLink("n.md");
    await p.delete("n.md");
    await p.upload("n.md", utf8("x"), { mode: "create" });
    expect(p.linksOf("n.md")).toEqual([]);
  });

  it("edit links are never returned", async () => {
    const p = new MemoryProvider({ caseInsensitive: true });
    p.seed("n.md", utf8("x"));
    p.addLink("n.md", { access: "editor" });
    expect(await p.sharing!.listLinks()).toEqual([]);
  });

  it("a link added on the Dropbox side shows up in the listings like any other", async () => {
    const p = new MemoryProvider({ caseInsensitive: true });
    p.seed("dir/n.md", utf8("x"));
    const added = p.addLink("dir/n.md");
    expect(await p.sharing!.listLinks()).toEqual([added]);
    expect(await p.sharing!.listLinksForFile("DIR/N.md")).toEqual([added]);
    expect(p.sharingCalls["ensureLink"] ?? 0).toBe(0);
  });

  it("listLinksForFile returns only links whose path matches the query (SHARE-SPEC 8)", async () => {
    const p = new MemoryProvider({ caseInsensitive: false });
    p.seed("a.md", utf8("x"));
    p.seed("A.md", utf8("y"));
    const a = p.addLink("a.md");
    p.addLink("A.md");
    expect(await p.sharing!.listLinksForFile("a.md")).toEqual([a]);
    expect(await p.sharing!.listLinksForFile("nope.md")).toEqual([]);
  });

  it("linksAtPath compares per case sensitivity and drops other paths", () => {
    const l = (path: string): ShareLink => ({ url: `u/${path}`, key: path, path, audience: "public" });
    const all = [l("dir"), l("dir/a.md"), l("dir/A.md"), l("dir/b.md"), l("dir/a.md.bak")];
    expect(linksAtPath(all, "dir/a.md", false).map((x) => x.path)).toEqual(["dir/a.md"]);
    expect(linksAtPath(all, "Dir//a.md", true).map((x) => x.path)).toEqual(["dir/a.md", "dir/A.md"]);
    expect(linksAtPath(all, "dir", true).map((x) => x.path)).toEqual(["dir"]);
    expect(linksAtPath(all, "", true)).toEqual([]);
  });
});

describe("the owner's cases through the sync service", () => {
  it("case 1: publish true -> a link is created, sharelink written, and pushed out at once", async () => {
    const { provider, d, url } = await publishedNote();
    expect(provider.linksOf("n.md").map((l) => l.key)).toEqual([keyOf(provider, url)]);
    // The receipt reached the remote in the same sync (6.2 step 7, L3).
    expect(remoteText(provider, "n.md")).toContain("sharelink");
    // Convergence: the next run does nothing.
    await sync(d);
    expect(provider.sharingCalls["ensureLink"]).toBe(1);
    expect(d.notices).toEqual([]);
  });

  it("case 1 notice: created is aggregated with the file name", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("a.md", note({ publish: true }));
    d.adapter.put("b.md", note({ publish: true }));
    await sync(d);
    const created = ofType(d, "created");
    expect(created).toHaveLength(1);
    expect(created[0]).toEqual({ type: "created", paths: expect.arrayContaining(["a.md", "b.md"]) as string[] });
  });

  it("case 0: an empty publish does nothing", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: undefined }));
    await sync(d);
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
    expect(fm(d, "n.md")).toEqual({ publish: null });
  });

  it.each([
    ["false", false],
    ["empty", undefined],
  ])("case 2: publish %s -> the link is revoked, sharelink removed, publish left as written", async (_l, value) => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: value, "sharelink": url }));
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: value === undefined ? null : false });
    expect(ofType(d, "revoked")).toEqual([{ type: "revoked", paths: ["n.md"] }]);
  });

  // Owner's decision 2026-12-04 (SHARE-SPEC 4.1): 1 and the strings
  // true/yes/on/1 publish.
  it.each([
    ["1", 1],
    ['"yes"', "yes"],
    ['"Yes"', "Yes"],
    ['"TRUE"', "TRUE"],
    ['"on"', "on"],
    ['"On"', "On"],
    ['string "1"', "1"],
  ])("case 1 with publish %s: a link is created, publish left as written", async (_l, value) => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: value }));
    await sync(d);
    const links = provider.linksOf("n.md");
    expect(links).toHaveLength(1);
    expect(fm(d, "n.md")).toEqual({ publish: value, "sharelink": links[0]!.url });
    expect(ofType(d, "invalid")).toEqual([]);
  });

  // Owner's decision 2026-12-04 (SHARE-SPEC 4.1): 0 and the strings
  // false/no/off/0 do not.
  it.each([
    ["0", 0],
    ['"no"', "no"],
    ['"false"', "false"],
    ['"No"', "No"],
    ['"off"', "off"],
    ['"OFF"', "OFF"],
    ['string "0"', "0"],
  ])("case 2 with publish %s: the link is revoked, publish left as written", async (_l, value) => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: value, "sharelink": url }));
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: value });
    expect(ofType(d, "invalid")).toEqual([]);
  });

  it.each([
    ["2", 2],
    ["0.5", 0.5],
    ['"enabled"', "enabled"],
    ['" on" (not trimmed)', " on"],
  ])("publish %s stays a wrong type: no link, a notice (R2)", async (_l, value) => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: value }));
    await sync(d);
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
    expect(ofType(d, "invalid")).toEqual([{ type: "invalid", path: "n.md", reason: "type" }]);
  });

  it("case 3: link deleted in Dropbox -> publish false, sharelink removed, nothing recreated", async () => {
    const { provider, d } = await publishedNote();
    provider.removeLinks("n.md");
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: false });
    expect(ofType(d, "unpublished")).toEqual([{ type: "unpublished", paths: ["n.md"] }]);
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(provider.sharingCalls["ensureLink"]).toBe(1);
    expect(remoteText(provider, "n.md")).not.toContain("sharelink");
  });

  it("case 4: trashed and restored before any sync -> nothing changes", async () => {
    const { provider, d, url } = await publishedNote();
    provider.trashFile("n.md");
    provider.restore("n.md");
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": url });
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(d.notices).toEqual([]);
  });

  it("case 4: a sync while trashed removes the local note; after restoring, the result is the same", async () => {
    const { provider, d, url } = await publishedNote();
    provider.trashFile("n.md");
    await sync(d);
    expect(d.adapter.files.has("n.md")).toBe(false);
    expect(d.notices).toEqual([]);
    provider.restore("n.md");
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": url });
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(ofType(d, "unpublished")).toEqual([]);
    expect(provider.sharingCalls["ensureLink"]).toBe(1);
  });

  it("case 5: renamed in Obsidian -> the engine moves the file and sharelink stays as written", async () => {
    const { provider, d, url } = await publishedNote("012.md");
    const before = provider.linksOf("012.md")[0]!;
    const f = d.adapter.files.get("012.md")!;
    d.adapter.files.delete("012.md");
    d.adapter.files.set("345.md", f);
    d.journal.record("012.md", "345.md");
    await sync(d);
    expect(provider.moveCalls).toBe(1);
    const after = provider.linksOf("345.md");
    expect(after.map((l) => l.key)).toEqual([before.key]);
    expect(after[0]!.url).toContain("345.md");
    // Not rewritten even though the URL's name segment differs now.
    expect(fm(d, "345.md")).toEqual({ publish: true, "sharelink": url });
    expect(url).toContain("012.md");
    expect(d.notices).toEqual([]);
  });

  it("renamed in Dropbox -> nothing changes", async () => {
    const { provider, d, url } = await publishedNote("012.md");
    provider.rename("012.md", "345.md");
    await sync(d);
    expect(fm(d, "345.md")).toEqual({ publish: true, "sharelink": url });
    expect(d.notices).toEqual([]);
  });
});

describe("the receipt model's other rows through the sync service", () => {
  it("D1: a rename that could not become a move -> publish false, with the notice", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true, noMove: true });
    const d = device(provider);
    d.adapter.put("012.md", note({ publish: true }));
    await sync(d);
    d.notices.length = 0;
    const f = d.adapter.files.get("012.md")!;
    d.adapter.files.delete("012.md");
    d.adapter.files.set("345.md", f);
    await sync(d);
    expect(fm(d, "345.md")).toEqual({ publish: false });
    expect(ofType(d, "unpublished")).toEqual([{ type: "unpublished", paths: ["345.md"] }]);
  });

  it("D4: a duplicate with sharelink is unpublished; the original's link stays", async () => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("copy.md", note({ publish: true, "sharelink": url }, "a copy\n"));
    await sync(d);
    expect(fm(d, "copy.md")).toEqual({ publish: false });
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": url });
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(provider.sharingCalls["revokeLink"] ?? 0).toBe(0);
  });

  it("D5: X is gone and another link Y exists -> Y is adopted", async () => {
    const { provider, d } = await publishedNote();
    provider.removeLinks("n.md");
    const y = provider.addLink("n.md");
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": y.url });
    expect(ofType(d, "unpublished")).toEqual([]);
  });

  it("D3: edit links are neither adopted nor revoked", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d); // uploaded and linked
    const url = fm(d, "n.md")["sharelink"] as string;
    const id = provider.peek("n.md")!.id;
    provider.addLink("n.md", { access: "editor" });
    d.adapter.put("n.md", note({ publish: false, "sharelink": url }));
    await sync(d);
    const remaining = provider.links.get(id) ?? [];
    expect(remaining.map((l) => l.access)).toEqual(["editor"]);
  });

  it("an edit link only counts as no link: a new view link is created", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({}));
    await sync(d);
    provider.addLink("n.md", { access: "editor" });
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(provider.linksOf("n.md")).toHaveLength(1);
    expect(keyOf(provider, fm(d, "n.md")["sharelink"] as string)).toBe(provider.linksOf("n.md")[0]!.key);
  });

  it("an unmanaged note's link added in Dropbox is adopted (case 6, R8; was: left alone)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ title: "x" }));
    await sync(d);
    const added = provider.addLink("n.md");
    await sync(d);
    expect(provider.linksOf("n.md")).toHaveLength(1);
    expect(fm(d, "n.md")).toEqual({ title: "x", publish: true, "sharelink": added.url });
  });

  it("R2: a wrong-typed publish is reported once and left alone", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: "enabled" }));
    await sync(d);
    await sync(d);
    expect(ofType(d, "invalid")).toEqual([{ type: "invalid", path: "n.md", reason: "type" }]);
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
  });

  it("R2 notices survive a restart, and come back after the state ended and returned (Low 5)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: "enabled" }));
    await sync(d);
    expect(ofType(d, "invalid")).toHaveLength(1);

    const restarted = device(provider, { restartOf: d });
    await sync(restarted);
    expect(ofType(restarted, "invalid")).toEqual([]);

    // Fixed, then broken again: a new state, reported again.
    restarted.adapter.put("n.md", note({ publish: false }));
    await sync(restarted);
    expect(d.settings.sharingNotified.filter((k) => k.startsWith("invalid|"))).toEqual([]);
    restarted.adapter.put("n.md", note({ publish: ["yes"] }));
    await sync(restarted);
    expect(ofType(restarted, "invalid")).toHaveLength(1);
  });

  it("a non-public link is reported once, also after a restart (Low 5)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({}));
    await sync(d);
    provider.addLink("n.md", { audience: "team-only" });
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(ofType(d, "non-public")).toHaveLength(1);
    // Losing the receipt makes the note adopt the same link again.
    d.adapter.put("n.md", note({ publish: true }));
    const restarted = device(provider, { restartOf: d });
    await sync(restarted);
    expect(typeof fm(restarted, "n.md")["sharelink"]).toBe("string");
    expect(ofType(restarted, "non-public")).toEqual([]);
  });

  it("turning sharing off forgets the remembered notices", () => {
    const s = { ...DEFAULT_SETTINGS, sharingEnabled: true, sharingNotified: ["invalid|n.md|type"] };
    clearSharingDeviceState(s);
    expect(s.sharingNotified).toEqual([]);
  });

  it("conflict copies are never acted on (SHARE-SPEC 5)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n (conflict 2026-12-04 phone).md", note({ publish: true }));
    await sync(d);
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
  });

  it("a non-public link is adopted and reported once", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({}));
    await sync(d);
    const team = provider.addLink("n.md", { audience: "team-only" });
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    await sync(d);
    expect(fm(d, "n.md")["sharelink"]).toBe(team.url);
    expect(ofType(d, "non-public")).toEqual([{ type: "non-public", path: "n.md" }]);
  });

  it("a lone sharelink case variant is read as the receipt; no write-back happens without a change", async () => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: true, "ShareLink": url }));
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "ShareLink": url });
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
  });

  it("case variants are removed on the next write-back (SHARE-SPEC 4.2)", async () => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: false, "sharelink": url, "ShareLink": url }));
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: false });
  });
});

describe("carry-over and retries (SHARE-SPEC 6.5)", () => {
  it("a failed creation is retried on the next run", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    provider.sharingFailures.ensureLink = [new ProviderError("unknown", "boom")];
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(fm(d, "n.md")["sharelink"]).toBeUndefined();
    await sync(d);
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("a rate-limited creation is carried over", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider, { settings: { autoSync: false } });
    provider.sharingFailures.ensureLink = [new ProviderError("rate-limited", "slow", 5000)];
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(fm(d, "n.md")["sharelink"]).toBeUndefined();
    await sync(d);
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("creation is capped at 20 per run; approved leftovers follow on the next run", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const paths = Array.from({ length: 25 }, (_, i) => `n${String(i).padStart(2, "0")}.md`);
    const d = device(provider, {
      settings: {
        autoSync: false,
        sharingFirstRun: true,
        sharingApproved: paths.map((p) => approvalKey("create", pathKey(p))),
      },
    });
    for (const p of paths) d.adapter.put(p, note({ publish: true }));
    await sync(d);
    expect(provider.sharingCalls["ensureLink"]).toBe(20);
    await sync(d);
    expect(provider.sharingCalls["ensureLink"]).toBe(25);
    for (const p of paths) expect(typeof fm(d, p)["sharelink"]).toBe("string");
    expect(d.settings.sharingApproved).toEqual([]);
    expect(d.settings.sharingFirstRun).toBe(false);
  });

  it("a write-back deferred after creation is adopted on the next run", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: true }));
    d.defer.add("n.md");
    await sync(d);
    expect(provider.linksOf("n.md")).toHaveLength(1);
    expect(fm(d, "n.md")["sharelink"]).toBeUndefined();
    d.defer.clear();
    await sync(d);
    expect(fm(d, "n.md")["sharelink"]).toBe(provider.linksOf("n.md")[0]!.url);
    expect(provider.sharingCalls["ensureLink"]).toBe(1);
  });

  it("a creation that keeps failing is reported once, also after a restart (Low 5)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    const err = () => new ProviderError("unknown", "policy");
    provider.sharingFailures.ensureLink = Array.from({ length: 8 }, err);
    d.adapter.put("n.md", note({ publish: true }));
    for (let i = 0; i < 4; i++) await sync(d);
    expect(ofType(d, "failing")).toHaveLength(1);
    const again = device(provider, { restartOf: d });
    for (let i = 0; i < 4; i++) await sync(again);
    expect(ofType(again, "failing")).toEqual([]);
  });

  it("a creation that keeps failing is reported once", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    const err = () => new ProviderError("unknown", "policy");
    provider.sharingFailures.ensureLink = [err(), err(), err(), err()];
    d.adapter.put("n.md", note({ publish: true }));
    for (let i = 0; i < 4; i++) await sync(d);
    expect(ofType(d, "failing")).toEqual([{ type: "failing", path: "n.md" }]);
  });
});

describe("guards and approval (SHARE-SPEC 6.5)", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `g${String(i).padStart(2, "0")}.md`);

  it("more than 20 creations wait for approval; approval re-evaluates each note", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    const paths = names(21);
    for (const p of paths) d.adapter.put(p, note({ publish: true }));
    await sync(d);
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
    expect(d.svc.pendingShareBatches.get("create")).toHaveLength(21);
    await sync(d);
    // Same batch: notified once.
    expect(ofType(d, "pending")).toEqual([{ type: "pending", kind: "create", count: 21 }]);

    // One note changes its mind before the approval.
    d.adapter.put("g00.md", note({ publish: false }));
    expect(await d.svc.approveShareBatch("create")).toBe(true);
    await d.svc.whenIdle();
    expect(provider.sharingCalls["ensureLink"]).toBe(20);
    expect(provider.linksOf("g00.md")).toEqual([]);
    for (const p of paths.slice(1)) expect(provider.linksOf(p)).toHaveLength(1);
  });

  it("the first run after enabling is exempt from the create guard", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider, { settings: { sharingFirstRun: true } });
    for (const p of names(20)) d.adapter.put(p, note({ publish: true }));
    // 20 of 20 is 100% of the population, which would trip the ratio.
    await sync(d);
    expect(provider.sharingCalls["ensureLink"]).toBe(20);
  });

  it("R7 rewrites count toward the revoke guard: a short listing cannot unpublish everything", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const paths = names(21);
    const d = device(provider, {
      settings: {
        sharingFirstRun: true,
        sharingApproved: paths.map((p) => approvalKey("create", pathKey(p))),
      },
    });
    for (const p of paths) d.adapter.put(p, note({ publish: true }));
    await sync(d); // 20 + 1 created across two chained runs
    expect(provider.sharingCalls["ensureLink"]).toBe(21);
    for (const p of paths) provider.removeLinks(p);
    await sync(d);
    for (const p of paths) expect(fm(d, p)["publish"]).toBe(true);
    expect(d.svc.pendingShareBatches.get("destructive")).toHaveLength(21);
    await d.svc.approveShareBatch("destructive");
    await d.svc.whenIdle();
    for (const p of paths) expect(fm(d, p)).toEqual({ publish: false });
  });

  /** n published notes, each with a live link and a sharelink, synced. */
  async function linkedNotes(n: number): Promise<{ provider: MemoryProvider; d: Device; paths: string[] }> {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const paths = names(n);
    const d = device(provider, {
      settings: {
        sharingFirstRun: true,
        sharingApproved: paths.map((p) => approvalKey("create", pathKey(p))),
      },
    });
    for (const p of paths) d.adapter.put(p, note({ publish: true }));
    await sync(d); // chained runs past the per-run cap
    expect(provider.sharingCalls["ensureLink"]).toBe(n);
    for (const p of paths) expect(typeof fm(d, p)["sharelink"]).toBe("string");
    d.notices.length = 0;
    return { provider, d, paths };
  }

  it("Low 2: a listing that wrongly comes back empty cannot unpublish 20 notes (population = notes with sharelink)", async () => {
    const { provider, d, paths } = await linkedNotes(20);
    const before = new Map(paths.map((p) => [p, textOf(d.adapter, p)]));
    // The listing misses every link; the links themselves are still there.
    // 20 R7 candidates do not exceed the count of 20, so only the ratio
    // can stop them: 20 of 20 notes with a sharelink is over 10%.
    const realList = provider.sharing!.listLinks.bind(provider.sharing);
    provider.sharing!.listLinks = async () => [];
    await sync(d);
    expect(d.svc.pendingShareBatches.get("destructive")).toHaveLength(20);
    expect(ofType(d, "pending")).toEqual([{ type: "pending", kind: "destructive", count: 20 }]);
    expect(ofType(d, "unpublished")).toEqual([]);
    for (const p of paths) expect(textOf(d.adapter, p)).toBe(before.get(p));
    for (const p of paths) expect(provider.linksOf(p)).toHaveLength(1);

    // The listing recovers: nothing to do, the pending batch clears.
    provider.sharing!.listLinks = realList;
    await sync(d);
    expect(d.svc.pendingShareBatches.get("destructive")).toBeUndefined();
    for (const p of paths) expect(textOf(d.adapter, p)).toBe(before.get(p));
  });

  it("ratio boundary: 4 of 40 notes with sharelink (exactly 10%) are rewritten; 5 of 40 wait", async () => {
    const a = await linkedNotes(40);
    const four = a.paths.slice(0, 4);
    for (const p of four) a.provider.removeLinks(p);
    await sync(a.d);
    expect(a.d.svc.pendingShareBatches.get("destructive")).toBeUndefined();
    for (const p of four) expect(fm(a.d, p)).toEqual({ publish: false });
    for (const p of a.paths.slice(4)) expect(fm(a.d, p)["publish"]).toBe(true);

    const b = await linkedNotes(40);
    const five = b.paths.slice(0, 5);
    for (const p of five) b.provider.removeLinks(p);
    await sync(b.d);
    expect(b.d.svc.pendingShareBatches.get("destructive")).toHaveLength(5);
    for (const p of b.paths) expect(fm(b.d, p)["publish"]).toBe(true);
    for (const p of five) expect(typeof fm(b.d, p)["sharelink"]).toBe("string");
  });

  it("the population shrinks with the sharelinks: after 4 of 40 are rewritten, 4 of the remaining 36 wait", async () => {
    const { provider, d, paths } = await linkedNotes(40);
    for (const p of paths.slice(0, 4)) provider.removeLinks(p);
    await sync(d);
    for (const p of paths.slice(0, 4)) expect(fm(d, p)).toEqual({ publish: false });
    // 36 notes keep a sharelink; 4 is over 3.6.
    const next = paths.slice(4, 8);
    for (const p of next) provider.removeLinks(p);
    await sync(d);
    expect(d.svc.pendingShareBatches.get("destructive")).toHaveLength(4);
    for (const p of next) expect(fm(d, p)["publish"]).toBe(true);
  });

  it("below a population of 20 the ratio never stops: 19 of 19 rewrites run", async () => {
    const { provider, d, paths } = await linkedNotes(19);
    for (const p of paths) provider.removeLinks(p);
    await sync(d);
    expect(d.svc.pendingShareBatches.get("destructive")).toBeUndefined();
    for (const p of paths) expect(fm(d, p)).toEqual({ publish: false });
  });
});

describe("pause and revoke-all (R4, SHARE-SPEC 12.3)", () => {
  it("R4: while paused, receipt links are revoked and sharelink removed; publish stays", async () => {
    const { provider, d } = await publishedNote();
    await updateMarkerSharing(provider, { paused: true });
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: true });
    await sync(d);
    expect(provider.sharingCalls["ensureLink"]).toBe(1);
  });

  it("revoke-all writes the pause flag first and aborts when it cannot", async () => {
    const { provider, d, url } = await publishedNote();
    provider.injectFailure(new ProviderError("network", "offline"));
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r).toEqual({ status: "marker-failed" });
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(d.settings.sharingEnabled).toBe(true);
  });

  it("revoke-all pauses the vault, revokes, turns this device off; other devices follow", async () => {
    const { provider, d } = await publishedNote();
    const other = device(provider, { name: "other" });
    other.adapter.put("o.md", note({ publish: true }));

    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r).toEqual({ status: "done", revoked: 1, deferred: 0 });
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: true });
    expect(d.settings.sharingEnabled).toBe(false);
    expect((await readMarker(provider))?.sharing).toEqual({
      triggerKey: "publish",
      paused: true,
      pauseId: expect.any(String) as string,
    });

    // The other device must not create links while the vault is paused.
    const before = provider.sharingCalls["ensureLink"];
    await sync(other);
    expect(provider.sharingCalls["ensureLink"]).toBe(before);
    expect(fm(other, "o.md")).toEqual({ publish: true });
  });

  // H1: a phase that stops or fails part-way must not be reported as done.
  it("revoke-all with a failed listing is incomplete: device state kept, pause kept, retried later", async () => {
    const { provider, d } = await publishedNote();
    provider.sharingFailures.listLinks = [new ProviderError("network", "down")];
    const r = await d.svc.revokeAllShares();
    expect(r).toEqual({ status: "incomplete", revoked: 0, remaining: null, reason: "list-failed" });
    expect(provider.sharingCalls["revokeLink"] ?? 0).toBe(0);
    await d.svc.whenIdle();
    expect(d.settings.sharingEnabled).toBe(true);
    expect(d.settings.sharingConfirmed).toBe(true);
    expect((await readMarker(provider))?.sharing?.paused).toBe(true);
    // The device still runs the paused phase (carried over), which
    // finishes the job (R4).
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: true });
  });

  it("revoke-all with a per-link revoke failure is incomplete and counts what is left", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("a.md", note({ publish: true }));
    d.adapter.put("b.md", note({ publish: true }));
    await sync(d);
    provider.sharingFailures.revokeLink = [new ProviderError("transient", "HTTP 503")];
    const r = await d.svc.revokeAllShares();
    expect(r).toEqual({ status: "incomplete", revoked: 1, remaining: 1, reason: "failed" });
    await d.svc.whenIdle();
    expect(d.settings.sharingEnabled).toBe(true);
    await sync(d);
    expect(provider.linksOf("a.md")).toEqual([]);
    expect(provider.linksOf("b.md")).toEqual([]);
  });

  it.each([
    ["missing-scope", new ProviderError("missing-scope", "no scope")],
    ["auth", new ProviderError("auth", "expired")],
  ])("revoke-all stopped by %s mid-way is incomplete", async (reason, failure) => {
    const { provider, d, url } = await publishedNote();
    provider.sharingFailures.revokeLink = [failure];
    const r = await d.svc.revokeAllShares();
    expect(r).toEqual({ status: "incomplete", revoked: 0, remaining: null, reason });
    await d.svc.whenIdle();
    expect(d.settings.sharingEnabled).toBe(true);
    if (reason === "missing-scope") {
      // Stopped until a scoped token is stored: the link stays for now.
      expect(d.settings.sharingScopeBlocked).toBe(true);
      expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    }
  });

  it("revoke-all rate-limited mid-way is incomplete", async () => {
    const { provider, d } = await publishedNote();
    provider.sharingFailures.revokeLink = [new ProviderError("rate-limited", "429", 1000)];
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r).toMatchObject({ status: "incomplete", revoked: 0, remaining: null, reason: "rate-limited" });
    expect(d.settings.sharingEnabled).toBe(true);
  });

  // M1: a stale pending "resume" must not lower a pause raised later.
  it("a pending paused:false applied after another device's revoke-all keeps the pause", async () => {
    const { provider, d: a } = await publishedNote();
    const b = device(provider, { name: "B" });
    await sync(b);
    // A resumed while offline: the change sits pending on A, made
    // against a marker that was not paused.
    a.settings.sharingPendingMarker = { paused: false, resumes: "-" };
    // B then revokes everything (pause raised).
    const r = await b.svc.revokeAllShares();
    await b.svc.whenIdle();
    expect(r).toMatchObject({ status: "done" });
    // A comes online: its pending change is applied against the latest marker.
    await sync(a);
    expect(a.settings.sharingPendingMarker).toBeNull();
    expect((await readMarker(provider))?.sharing?.paused).toBe(true);
    expect(a.settings.sharingLastSeen?.paused).toBe(true);
    expect(ofType(a, "pause-kept")).toHaveLength(1);
    // A follows the pause: no link is recreated.
    const before = provider.sharingCalls["ensureLink"];
    await sync(a);
    expect(provider.sharingCalls["ensureLink"]).toBe(before);
    expect(provider.linksOf("n.md")).toEqual([]);
  });

  it("a later settings write does not carry a stale pending paused:false either", async () => {
    const { provider, d } = await publishedNote();
    d.settings.sharingPendingMarker = { paused: false };
    await updateMarkerSharing(provider, { paused: true }); // another device paused
    expect(await d.svc.setSharingMarker({ triggerKey: "share" })).toBe("written");
    await d.svc.whenIdle();
    expect((await readMarker(provider))?.sharing).toMatchObject({ triggerKey: "share", paused: true });
    expect(ofType(d, "pause-kept")).toHaveLength(1);
  });

  it("an explicit resume (confirmation flow) still lowers the pause", async () => {
    const { provider, d } = await publishedNote();
    await updateMarkerSharing(provider, { paused: true });
    expect(await d.svc.setSharingMarker({ paused: false })).toBe("written");
    await d.svc.whenIdle();
    expect((await readMarker(provider))?.sharing?.paused).toBe(false);
  });

  it("revoke-all drops a pending paused:false on this device", async () => {
    const { d } = await publishedNote();
    d.settings.sharingPendingMarker = { paused: false, triggerKey: "share" };
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r).toMatchObject({ status: "done" });
    // Only the stale paused:false is dropped; the rest stays pending.
    expect(d.settings.sharingPendingMarker).toEqual({ triggerKey: "share" });
  });

  // N1 (owner's decision 2026-12-04): while paused, R4 goes before R2.
  it("while paused, a wrong-type publish with a sharelink is revoked and revoke-all is done", async () => {
    const { provider, d, url } = await publishedNote();
    // The publish value is broken after sharing (string "enabled": not
    // judged; "true", "yes", "on" and "1" are read as T since the
    // 2026-12-04 decision).
    d.adapter.put("n.md", note({ publish: "enabled", "sharelink": url }));
    // A normal run keeps R2 first: nothing is done to the link or the note.
    await sync(d);
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(fm(d, "n.md")).toEqual({ publish: "enabled", "sharelink": url });
    expect(ofType(d, "invalid").length).toBeGreaterThan(0);

    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r).toEqual({ status: "done", revoked: 1, deferred: 0 });
    expect(provider.linksOf("n.md")).toEqual([]);
    // sharelink removed; publish left as it was.
    expect(fm(d, "n.md")).toEqual({ publish: "enabled" });
  });

  // N2: a resume kept pending carries the generation of the pause it lowers.
  function markerOffline(provider: MemoryProvider): { set(v: boolean): void } {
    const realUpload = provider.upload.bind(provider);
    let offline = true;
    provider.upload = async (path, bytes, expectation) => {
      if (offline && path === MARKER_FILE) throw new ProviderError("network", "offline");
      return realUpload(path, bytes, expectation);
    };
    return { set: (v) => { offline = v; } };
  }

  async function pausedByRevokeAll(): Promise<{ provider: MemoryProvider; d: Device; seen: SharingMarker }> {
    const { provider, d } = await publishedNote();
    expect(await d.svc.revokeAllShares()).toMatchObject({ status: "done" });
    await d.svc.whenIdle();
    // "Resume sharing" on this device turns sharing back on (12.2).
    d.settings.sharingEnabled = true;
    d.settings.sharingConfirmed = true;
    const seen = (await readMarker(provider))!.sharing!;
    expect(seen.paused).toBe(true);
    expect(typeof seen.pauseId).toBe("string");
    d.notices.length = 0;
    return { provider, d, seen };
  }

  it("a pending resume of this device's own pause is applied on the next run", async () => {
    const { provider, d, seen } = await pausedByRevokeAll();
    const net = markerOffline(provider);
    expect(await d.svc.setSharingMarker({ paused: false, triggerKey: seen.triggerKey }, seen)).toBe("pending");
    await d.svc.whenIdle();
    expect(d.settings.sharingPendingMarker).toEqual({
      paused: false,
      triggerKey: "publish",
      resumes: pauseGeneration(seen),
    });
    net.set(false);
    await sync(d);
    expect(d.settings.sharingPendingMarker).toBeNull();
    expect((await readMarker(provider))?.sharing).toEqual({ triggerKey: "publish", paused: false });
    expect(d.settings.sharingLastSeen).toEqual({ triggerKey: "publish", paused: false });
    expect(ofType(d, "pause-kept")).toHaveLength(0);
    // Sharing is back: the note gets a link again (R6).
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("without the confirmed state, a pending resume records the last-seen pause", async () => {
    const { provider, d, seen } = await pausedByRevokeAll();
    markerOffline(provider);
    expect(await d.svc.setSharingMarker({ paused: false })).toBe("pending");
    await d.svc.whenIdle();
    expect(d.settings.sharingPendingMarker).toEqual({ paused: false, resumes: pauseGeneration(seen) });
  });

  it.each([
    ["re-raised while still paused", async (p: MemoryProvider) => {
      await updateMarkerSharing(p, { paused: true });
    }],
    ["resumed and paused again", async (p: MemoryProvider) => {
      await updateMarkerSharing(p, { paused: false });
      await updateMarkerSharing(p, { paused: true });
    }],
  ])("a pending resume does not lower a pause another device %s", async (_scene, otherDevice) => {
    const { provider, d, seen } = await pausedByRevokeAll();
    const net = markerOffline(provider);
    expect(await d.svc.setSharingMarker({ paused: false, triggerKey: "share" }, seen)).toBe("pending");
    await d.svc.whenIdle();
    net.set(false);
    await otherDevice(provider);
    const now = (await readMarker(provider))!.sharing!;
    expect(now.paused).toBe(true);
    expect(now.pauseId).not.toBe(seen.pauseId);

    await sync(d);
    expect(d.settings.sharingPendingMarker).toBeNull();
    // The rest of the pending change is applied; the new pause is kept.
    expect((await readMarker(provider))?.sharing).toEqual({ ...now, triggerKey: "share" });
    expect(ofType(d, "pause-kept")).toHaveLength(1);
    const before = provider.sharingCalls["ensureLink"];
    await sync(d);
    expect(provider.sharingCalls["ensureLink"]).toBe(before);
    expect(provider.linksOf("n.md")).toEqual([]);
  });

  // L2: an online resume checks the generation read before the dialog.
  it.each([
    ["re-raised while still paused", async (p: MemoryProvider) => {
      await updateMarkerSharing(p, { paused: true });
    }],
    ["resumed and paused again", async (p: MemoryProvider) => {
      await updateMarkerSharing(p, { paused: false });
      await updateMarkerSharing(p, { paused: true });
    }],
  ])("an online resume does not lower a pause another device %s while the dialog was open", async (_scene, otherDevice) => {
    const { provider, d, seen } = await pausedByRevokeAll();
    // The dialog is open; meanwhile another device pauses again.
    await otherDevice(provider);
    const now = (await readMarker(provider))!.sharing!;
    expect(now.paused).toBe(true);
    expect(now.pauseId).not.toBe(seen.pauseId);

    // OK pressed: the write goes through, but the new pause stays.
    expect(await d.svc.setSharingMarker({ paused: false, triggerKey: "share" }, seen)).toBe("kept");
    await d.svc.whenIdle();
    expect((await readMarker(provider))?.sharing).toEqual({ ...now, triggerKey: "share" });
    expect(d.settings.sharingPendingMarker).toBeNull();
    expect(d.settings.sharingLastSeen).toEqual({ ...now, triggerKey: "share" });
    expect(ofType(d, "pause-kept")).toHaveLength(1);
    const before = provider.sharingCalls["ensureLink"];
    await sync(d);
    expect(provider.sharingCalls["ensureLink"]).toBe(before);
    expect(provider.linksOf("n.md")).toEqual([]);
  });

  it("an online enable does not lower a pause raised while the dialog was open", async () => {
    const { provider, d } = await publishedNote();
    // As the enable flow reads it (no sharing object yet: the default).
    const seen: SharingMarker = (await readMarker(provider))?.sharing ?? { triggerKey: "publish", paused: false };
    expect(seen.paused).toBe(false);
    await updateMarkerSharing(provider, { paused: true }); // another device: "revoke all"
    const now = (await readMarker(provider))!.sharing!;
    expect(await d.svc.setSharingMarker({ paused: false, triggerKey: seen.triggerKey }, seen)).toBe("kept");
    await d.svc.whenIdle();
    expect((await readMarker(provider))?.sharing).toEqual(now);
    expect(ofType(d, "pause-kept")).toHaveLength(1);
  });

  it("an online resume of the same generation lowers the pause as usual", async () => {
    const { provider, d, seen } = await pausedByRevokeAll();
    expect(await d.svc.setSharingMarker({ paused: false, triggerKey: seen.triggerKey }, seen)).toBe("written");
    await d.svc.whenIdle();
    expect((await readMarker(provider))?.sharing).toEqual({ triggerKey: "publish", paused: false });
    expect(d.settings.sharingLastSeen).toEqual({ triggerKey: "publish", paused: false });
    expect(ofType(d, "pause-kept")).toHaveLength(0);
    // Sharing is back: the note gets a link again (R6).
    await sync(d);
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("an online resume checks the generation again after a rev mismatch", async () => {
    const { provider, d, seen } = await pausedByRevokeAll();
    // Another device pauses again between this device's read and its
    // write: the first upload hits a rev mismatch and the marker is re-read.
    const realUpload = provider.upload.bind(provider);
    let raced = false;
    provider.upload = async (path, bytes, expectation) => {
      if (!raced && path === MARKER_FILE) {
        raced = true;
        await updateMarkerSharing(provider, { paused: true });
      }
      return realUpload(path, bytes, expectation);
    };
    expect(await d.svc.setSharingMarker({ paused: false, triggerKey: seen.triggerKey }, seen)).toBe("kept");
    await d.svc.whenIdle();
    expect(raced).toBe(true);
    const now = (await readMarker(provider))!.sharing!;
    expect(now.paused).toBe(true);
    expect(now.pauseId).not.toBe(seen.pauseId);
    expect(ofType(d, "pause-kept")).toHaveLength(1);
  });

  it("settings keep a pending resume's generation only with paused:false", () => {
    expect(
      sanitizeSettings({ sharingPendingMarker: { paused: false, resumes: "p:abc" } }).sharingPendingMarker,
    ).toEqual({ paused: false, resumes: "p:abc" });
    expect(
      sanitizeSettings({ sharingPendingMarker: { paused: true, resumes: "p:abc" } }).sharingPendingMarker,
    ).toEqual({ paused: true });
  });
});

describe("whole-phase stops and re-checks", () => {
  it("R0: a failed listing stops the whole phase", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    provider.sharingFailures.listLinks = [new ProviderError("network", "down")];
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
    expect(fm(d, "n.md")).toEqual({ publish: true });
    await sync(d);
    expect(provider.linksOf("n.md")).toHaveLength(1);
  });

  it("a re-check that disagrees with the plan leaves the note alone this run", async () => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: false, "sharelink": url }));
    const sharing = provider.sharing!;
    const original = sharing.listLinksForFile.bind(sharing);
    sharing.listLinksForFile = async () => []; // the fresh view says: no link
    await sync(d);
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(fm(d, "n.md")).toEqual({ publish: false, "sharelink": url });
    sharing.listLinksForFile = original;
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: false });
  });

  it("missing-scope stops the phase until a token with the scopes is stored", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    provider.sharingFailures.listLinks = [new ProviderError("missing-scope", "no scope")];
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(d.settings.sharingScopeBlocked).toBe(true);
    expect(ofType(d, "missing-scope")).toHaveLength(1);
    await sync(d);
    expect(provider.sharingCalls["listLinks"]).toBe(1);
    expect(ofType(d, "missing-scope")).toHaveLength(1);
  });

  it("a run whose ops hit an auth error skips the share phase (SHARE-SPEC 6.1, Low 11)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider, { settings: { autoSync: false } });
    await sync(d); // marker and first run
    const before = provider.sharingCalls["listLinks"] ?? 0;
    const realUpload = provider.upload.bind(provider);
    let expired = true;
    provider.upload = async (path, bytes, expectation) => {
      if (expired && path === "n.md") throw new ProviderError("auth", "token expired");
      return realUpload(path, bytes, expectation);
    };
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(provider.sharingCalls["listLinks"] ?? 0).toBe(before);
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);

    expired = false;
    await sync(d);
    expect(provider.sharingCalls["listLinks"]).toBe(before + 1);
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("creation and adoption re-read the note right before acting (Low 8)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    provider.seed("c.md", utf8("x"));
    provider.seed("a.md", utf8("x"));
    const linked = provider.addLink("a.md");
    // Planned with publish true; by the time of acting, the user has
    // turned it off. The plan's view must not win.
    const reads = new Map<string, number>();
    const writes: { path: string; change: SharePropsChange }[] = [];
    const phase = new SharePhase({
      sharing: provider.sharing!,
      caseInsensitive: true,
      readLocal: async (path) => {
        const n = (reads.get(path) ?? 0) + 1;
        reads.set(path, n);
        return utf8(note({ publish: n === 1 }));
      },
      fileExists: async () => true,
      writeProps: async (path, change) => {
        writes.push({ path, change });
        return "done";
      },
      parseYaml: miniYaml,
      logger: new Logger(() => false),
      now: () => new Date(),
    });
    const result = await phase.run({
      notes: [{ path: "c.md" }, { path: "a.md" }],
      remoteKeys: new Set(["c.md", "a.md"]),
      triggerKey: "publish",
      paused: false,
      approved: new Set(),
      firstRun: true,
      shouldStop: () => false,
    });
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
    expect(writes).toEqual([]);
    expect(result.created).toEqual([]);
    expect(result.adopted).toEqual([]);
    expect(provider.linksOf("a.md").map((l) => l.url)).toEqual([linked.url]);
    expect(reads.get("c.md")).toBe(2);
    expect(reads.get("a.md")).toBe(2);
  });

  it("the phase does not run on a device that has not confirmed", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider, { settings: { sharingConfirmed: false } });
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(provider.sharingCalls["listLinks"] ?? 0).toBe(0);
  });

  it("the phase does not run while encryption is on (SHARE-SPEC 10.3)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const adapter = new FakeDataAdapter();
    const local = new ObsidianLocalAdapter(fakeApp(adapter));
    const settings = { ...DEFAULT_SETTINGS, sharingEnabled: true, sharingConfirmed: true };
    const svc = new SyncService({
    timers: testTimers,
      provider,
      local,
      baseStore: new MemoryBaseStore(),
      versions: { save: async () => {} },
      settings: () => settings,
      events: { onStatus: () => {}, onMassDeletionConfirm: async () => true, onHalt: () => {} },
      logger: new Logger(() => false),
      deviceName: "dev",
      openFiles: () => [],
      flushOpenFile: async () => true,
      share: {
        parseYaml: miniYaml,
        writeProps: fakePropsWriter(adapter),
        notify: () => {},
        saveSettings: async () => {},
        encryptionEnabled: () => true,
      },
    });
    adapter.put("n.md", note({ publish: true }));
    svc.requestSharePhase("test");
    await svc.whenIdle();
    expect(svc.shareBlockedByEncryption()).toBe(true);
    expect(provider.sharingCalls["listLinks"] ?? 0).toBe(0);
  });

  it("R3 at the phase level: a note whose file is not on the provider is left alone", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const writes: { path: string; change: SharePropsChange }[] = [];
    const text = note({ publish: true, "sharelink": "https://www.dropbox.com/scl/fi/X1/n.md?rlkey=kx" });
    const phase = new SharePhase({
      sharing: provider.sharing!,
      caseInsensitive: true,
      readLocal: async () => utf8(text),
      fileExists: async () => false,
      writeProps: async (path, change) => {
        writes.push({ path, change });
        return "done";
      },
      parseYaml: miniYaml,
      logger: new Logger(() => false),
      now: () => new Date(),
    });
    const result = await phase.run({
      notes: [{ path: "n.md" }],
      remoteKeys: new Set(),
      triggerKey: "publish",
      paused: false,
      approved: new Set(),
      firstRun: false,
      shouldStop: () => false,
    });
    expect(writes).toEqual([]);
    expect(result.unpublished).toEqual([]);
  });
});

describe("the vault marker's sharing object (SHARE-SPEC 12.1)", () => {
  it("read-modify-write keeps unknown fields and never raises formatVersion", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    provider.seed(
      MARKER_FILE,
      utf8(JSON.stringify({ app: "vaultnest", vaultId: "v1", formatVersion: 1, encryption: false, createdAt: "", future: { x: 1 } })),
    );
    await updateMarkerSharing(provider, { triggerKey: "share" });
    await updateMarkerSharing(provider, { paused: true });
    const raw = JSON.parse(fromUtf8(provider.peek(MARKER_FILE)!.bytes)) as Record<string, unknown>;
    expect(raw["future"]).toEqual({ x: 1 });
    expect(raw["formatVersion"]).toBe(1);
    expect(raw["vaultId"]).toBe("v1");
    const id = (raw["sharing"] as { pauseId?: unknown }).pauseId;
    expect(typeof id).toBe("string");
    expect(raw["sharing"]).toEqual({ triggerKey: "share", paused: true, pauseId: id });
    expect((await readMarker(provider))?.sharing).toEqual({ triggerKey: "share", paused: true, pauseId: id });
    // Lowering the pause drops its generation.
    await updateMarkerSharing(provider, { paused: false });
    const after = JSON.parse(fromUtf8(provider.peek(MARKER_FILE)!.bytes)) as Record<string, unknown>;
    expect(after["sharing"]).toEqual({ triggerKey: "share", paused: false });
  });

  it("the trigger key from the marker is used for judging", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ share: true, publish: false }));
    await sync(d); // creates the marker
    await updateMarkerSharing(provider, { triggerKey: "share" });
    await sync(d);
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("a lost sharing object stops the phase until it is restored", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider, { settings: { sharingLastSeen: { triggerKey: "publish", paused: false } } });
    d.adapter.put("n.md", note({ publish: true }));
    await sync(d);
    expect(d.svc.sharingMarkerLost).toBe(true);
    expect(ofType(d, "marker-lost")).toHaveLength(1);
    expect(provider.sharingCalls["listLinks"] ?? 0).toBe(0);
    await sync(d);
    expect(ofType(d, "marker-lost")).toHaveLength(1);

    expect(await d.svc.restoreSharingMarker()).toBe("written");
    await sync(d);
    expect(d.svc.sharingMarkerLost).toBe(false);
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("a pending marker change blocks the phase until it is written", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: true }));
    d.settings.sharingEnabled = false; // first run: just sync
    await sync(d);
    d.settings.sharingEnabled = true;
    d.settings.sharingPendingMarker = { triggerKey: "publish", paused: false };
    const realUpload = provider.upload.bind(provider);
    let offline = true;
    provider.upload = async (path, bytes, expectation) => {
      if (offline && path === MARKER_FILE) throw new ProviderError("network", "offline");
      return realUpload(path, bytes, expectation);
    };
    await sync(d);
    expect(provider.sharingCalls["listLinks"] ?? 0).toBe(0);
    expect(d.settings.sharingPendingMarker).not.toBeNull();
    offline = false;
    await sync(d);
    expect(d.settings.sharingPendingMarker).toBeNull();
    expect((await readMarker(provider))?.sharing).toEqual({ triggerKey: "publish", paused: false });
    expect(typeof fm(d, "n.md")["sharelink"]).toBe("string");
  });

  it("a settings change while offline is kept pending on the device", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    await sync(d);
    provider.injectFailure(new ProviderError("network", "offline"));
    expect(await d.svc.setSharingMarker({ triggerKey: "share" })).toBe("pending");
    await d.svc.whenIdle();
    // The kicked sync already applied it before the share phase.
    expect((await readMarker(provider))?.sharing?.triggerKey).toBe("share");
    expect(d.settings.sharingPendingMarker).toBeNull();
  });
});

describe("multiple devices", () => {
  it("both devices make the same R7 rewrite; the sync converges without conflict copies", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const a = device(provider, { name: "A" });
    const b = device(provider, { name: "B" });
    a.adapter.put("n.md", note({ publish: true }));
    await sync(a);
    await sync(b);
    const url = fm(b, "n.md")["sharelink"];
    expect(typeof url).toBe("string");
    expect(provider.sharingCalls["ensureLink"]).toBe(1);

    provider.removeLinks("n.md");
    await sync(a); // A rewrites locally
    await sync(b); // B, before seeing A's upload, rewrites the same way
    await sync(a);
    await sync(b);
    await sync(a);
    expect(fm(a, "n.md")).toEqual({ publish: false });
    expect(fm(b, "n.md")).toEqual({ publish: false });
    expect(textOf(a.adapter, "n.md")).toBe(textOf(b.adapter, "n.md"));
    expect(remoteText(provider, "n.md")).toBe(textOf(a.adapter, "n.md"));
    const all = [...a.adapter.files.keys(), ...b.adapter.files.keys()];
    expect(all.filter((p) => p.includes("(conflict "))).toEqual([]);
    expect(provider.sharingCalls["ensureLink"]).toBe(1);
  });
});

describe("device settings (SHARE-SPEC 12.1)", () => {
  it("a confirmation without enablement is never trusted", () => {
    const s = sanitizeSettings({ sharingEnabled: false, sharingConfirmed: true });
    expect(s.sharingConfirmed).toBe(false);
  });

  it("an invalid pending marker change is dropped", () => {
    const s = sanitizeSettings({ sharingPendingMarker: { triggerKey: "a b", paused: "yes" } });
    expect(s.sharingPendingMarker).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Case 6 (R8, SHARE-SPEC 6.7): links added in Dropbox are adopted.
// ---------------------------------------------------------------------------

type Adopted = { type: "adopted-published"; paths: string[] };

/** The share phase on its own, over a vault and a provider that share paths. */
function phaseRig() {
  const provider = new MemoryProvider({ caseInsensitive: true });
  const adapter = new FakeDataAdapter();
  const writes: { path: string; change: SharePropsChange }[] = [];
  const writer = fakePropsWriter(adapter, new Set(), writes);
  const phase = (
    sharing: ShareLinks = provider.sharing!,
    write = writer,
    flushNote?: (path: string) => Promise<boolean>,
  ): SharePhase =>
    new SharePhase({
      sharing,
      ...(flushNote ? { flushNote } : {}),
      caseInsensitive: true,
      readLocal: async (p) => adapter.files.get(p)?.bytes ?? null,
      fileExists: async (p) => provider.peek(p) !== null,
      writeProps: write,
      parseYaml: miniYaml,
      logger: new Logger(() => false),
      now: () => new Date(),
    });
  /** A note in the vault and on the provider, optionally with a link added in Dropbox. */
  const addNote = (path: string, props: Record<string, unknown> | null, withLink = false) => {
    adapter.put(path, note(props));
    provider.seed(path, utf8(note(props)));
    return withLink ? provider.addLink(path) : null;
  };
  const run = (
    ph: SharePhase,
    paths: string[],
    extra: Partial<Parameters<SharePhase["run"]>[0]> = {},
  ) =>
    ph.run({
      notes: paths.map((path) => ({ path })),
      remoteKeys: new Set(paths),
      triggerKey: "publish",
      paused: false,
      approved: new Set(),
      firstRun: true,
      shouldStop: () => false,
      ...extra,
    });
  return { provider, adapter, writes, phase, addNote, run };
}

const padded = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1).padStart(2, "0")}.md`);

describe("case 6 through the sync service (R8)", () => {
  it("publish false, empty, or missing: the link is adopted, publish becomes true, sharelink is written", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("f.md", note({ publish: false }));
    d.adapter.put("e.md", note({ publish: undefined }));
    d.adapter.put("m.md", note({ title: "t" }));
    await sync(d);
    const links = ["f.md", "e.md", "m.md"].map((p) => provider.addLink(p));
    d.notices.length = 0;
    await sync(d);
    expect(fm(d, "f.md")).toEqual({ publish: true, "sharelink": links[0]!.url });
    expect(fm(d, "e.md")).toEqual({ publish: true, "sharelink": links[1]!.url });
    // The key is added when it was missing; the other properties stay.
    expect(fm(d, "m.md")).toEqual({ title: "t", publish: true, "sharelink": links[2]!.url });
    // No new link was created: Dropbox's own links were adopted.
    expect(provider.sharingCalls["ensureLink"] ?? 0).toBe(0);
    const [notice] = ofType(d, "adopted-published") as Adopted[];
    expect([...notice!.paths].sort()).toEqual(["e.md", "f.md", "m.md"]);
  });

  it("the adopted note is stable: the next runs do nothing (no flip back to false)", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: false }));
    await sync(d);
    const added = provider.addLink("n.md");
    await sync(d);
    d.notices.length = 0;
    await sync(d);
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": added.url });
    expect(d.notices).toEqual([]);
    expect(provider.linksOf("n.md")).toHaveLength(1);
  });

  it("case 2 is told from case 6 by the receipt: with sharelink the link is revoked, publish stays false", async () => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: false, "sharelink": url }));
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: false });
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: false });
    expect(ofType(d, "adopted-published")).toEqual([]);
    // A link Y added afterwards is case 6 again.
    const y = provider.addLink("n.md");
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": y.url });
  });

  it("deleting only sharelink on a publish:false note does not stop sharing: the link is adopted again (L4)", async () => {
    const { d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: false }));
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": url });
  });

  it("a wrong-typed publish wins: nothing is written, the note is only reported", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: "enabled" }));
    await sync(d);
    provider.addLink("n.md");
    d.notices.length = 0;
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: "enabled" });
    expect(ofType(d, "adopted-published")).toEqual([]);
    expect(provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
  });

  it("while paused nothing is adopted; after the pause is lifted it is", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ publish: false }));
    await sync(d);
    await updateMarkerSharing(provider, { paused: true });
    const added = provider.addLink("n.md");
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: false });
    expect(provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
    await updateMarkerSharing(provider, { paused: false });
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: true, "sharelink": added.url });
  });

  it("expired links and edit-only links are not adopted", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("old.md", note({ publish: false }));
    d.adapter.put("edit.md", note({ publish: false }));
    await sync(d);
    provider.addLink("old.md", { expires: "2020-01-01T00:00:00Z" });
    provider.addLink("edit.md", { access: "editor" });
    d.notices.length = 0;
    await sync(d);
    await sync(d);
    expect(fm(d, "old.md")).toEqual({ publish: false });
    expect(fm(d, "edit.md")).toEqual({ publish: false });
    expect(provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
    expect(d.notices).toEqual([]);
  });

  it("an unmanaged note without a link is left alone", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("n.md", note({ title: "x" }));
    await sync(d);
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ title: "x" });
    expect(provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
  });

  it("revoke failure keeps sharelink, so R8 cannot flip publish back; the retry revokes cleanly", async () => {
    const { provider, d, url } = await publishedNote();
    d.adapter.put("n.md", note({ publish: false, "sharelink": url }));
    provider.sharingFailures["revokeLink"] = [new ProviderError("unknown", "boom")];
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: false, "sharelink": url });
    expect(provider.linksOf("n.md")).toHaveLength(1);
    expect(ofType(d, "adopted-published")).toEqual([]);
    await sync(d);
    expect(provider.linksOf("n.md")).toEqual([]);
    expect(fm(d, "n.md")).toEqual({ publish: false });
    await sync(d);
    expect(fm(d, "n.md")).toEqual({ publish: false });
    expect(ofType(d, "adopted-published")).toEqual([]);
  });

  it("the notice counts only successful writes; a deferred write is reported in the run that finally writes it, once", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    for (const p of ["a.md", "b.md", "c.md"]) d.adapter.put(p, note({ publish: false }));
    await sync(d);
    for (const p of ["a.md", "b.md", "c.md"]) provider.addLink(p);
    d.notices.length = 0;
    d.defer.add("b.md");
    await sync(d);
    const first = ofType(d, "adopted-published") as Adopted[];
    expect(first).toHaveLength(1);
    expect([...first[0]!.paths].sort()).toEqual(["a.md", "c.md"]);
    expect(fm(d, "b.md")).toEqual({ publish: false });
    d.defer.delete("b.md");
    await sync(d);
    const all = ofType(d, "adopted-published") as Adopted[];
    expect(all).toHaveLength(2);
    expect(all[1]!.paths).toEqual(["b.md"]);
    await sync(d);
    await sync(d);
    expect(ofType(d, "adopted-published")).toHaveLength(2);
    // No dedup record is involved.
    expect(d.settings.sharingNotified).toEqual([]);
  });

  it("over the budget: the surplus waits silently for the next run; 22 notes are adopted and reported exactly once", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    const paths = padded("n", 22);
    for (const p of paths) d.adapter.put(p, note({ publish: false }));
    await sync(d);
    for (const p of paths) provider.addLink(p);
    d.notices.length = 0;
    await sync(d);
    await sync(d);
    const notices = ofType(d, "adopted-published") as Adopted[];
    const counts = notices.map((n) => n.paths.length);
    expect(Math.max(...counts)).toBeLessThanOrEqual(20);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(22);
    expect(new Set(notices.flatMap((n) => n.paths)).size).toBe(22);
    expect(d.notices.filter((n) => n.type !== "adopted-published")).toEqual([]);
    for (const p of paths) expect(fm(d, p)["publish"]).toBe(true);
  });
});

describe("case 6 in the share phase (R8)", () => {
  it("creations take the shared budget of 20 first, then adoptions; the rest is deferred silently", async () => {
    const rig = phaseRig();
    const adopt = padded("a", 10);
    const create = padded("c", 15);
    for (const p of adopt) rig.addNote(p, { publish: false }, true);
    for (const p of create) rig.addNote(p, { publish: true });
    const phase = rig.phase();
    // Adoptions are listed first on purpose: creations still go first.
    const all = [...adopt, ...create];
    const r1 = await rig.run(phase, all);
    expect(r1.created).toHaveLength(15);
    expect(r1.adoptedPublished).toEqual(adopt.slice(0, 5));
    expect(r1.carryOver).toBe(true);
    expect(r1.failed).toEqual([]);
    expect(r1.invalid).toEqual([]);
    const r2 = await rig.run(phase, all, { firstRun: false });
    expect(r2.created).toEqual([]);
    expect(r2.adoptedPublished).toEqual(adopt.slice(5));
    expect(r2.carryOver).toBe(false);
  });

  it("20 creations leave no budget: every adoption is deferred", async () => {
    const rig = phaseRig();
    for (const p of padded("c", 20)) rig.addNote(p, { publish: true });
    for (const p of padded("a", 3)) rig.addNote(p, { publish: false }, true);
    const r = await rig.run(rig.phase(), [...padded("a", 3), ...padded("c", 20)]);
    expect(r.created).toHaveLength(20);
    expect(r.adoptedPublished).toEqual([]);
    expect(r.carryOver).toBe(true);
    expect(rig.provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
  });

  it("R8 has no approval gate and is not counted by the create or revoke guards", async () => {
    const rig = phaseRig();
    const adopt = padded("a", 25);
    for (const p of adopt) rig.addNote(p, { publish: false }, true);
    const r = await rig.run(rig.phase(), adopt, { firstRun: false });
    expect(r.adoptedPublished).toEqual(adopt.slice(0, 20));
    expect(r.pendingCreate).toEqual([]);
    expect(r.pendingDestructive).toEqual([]);
    expect(r.carryOver).toBe(true);
  });

  it("a lone deferred write does not ask for another run by itself", async () => {
    const rig = phaseRig();
    rig.addNote("a.md", { publish: false }, true);
    const ph = rig.phase(rig.provider.sharing, fakePropsWriter(rig.adapter, new Set(["a.md"])));
    const r = await rig.run(ph, ["a.md"]);
    expect(r.deferredWrites).toEqual(["a.md"]);
    expect(r.adoptedPublished).toEqual([]);
    expect(r.carryOver).toBe(false);
  });

  it("the provider side is re-checked right before writing: a vanished link is not adopted", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const asked: string[] = [];
    const sharing: ShareLinks = {
      ...rig.provider.sharing!,
      listLinksForFile: async (p) => {
        asked.push(p);
        return [];
      },
    };
    const r = await rig.run(rig.phase(sharing), ["n.md"]);
    expect(asked).toEqual(["n.md"]);
    expect(rig.writes).toEqual([]);
    expect(r.adoptedPublished).toEqual([]);
  });

  it("a different link on the fresh look is not adopted either", async () => {
    const rig = phaseRig();
    const added = rig.addNote("n.md", { publish: false }, true)!;
    const sharing: ShareLinks = {
      ...rig.provider.sharing!,
      listLinksForFile: async () => [{ ...added, key: "Z9:kz" }],
    };
    const r = await rig.run(rig.phase(sharing), ["n.md"]);
    expect(rig.writes).toEqual([]);
    expect(r.adoptedPublished).toEqual([]);
  });

  it("a note edited after planning is left alone (sharelink pasted, publish turned on, type broken)", async () => {
    for (const edited of [
      { publish: false, "sharelink": "https://www.dropbox.com/scl/fi/Q9/n.md?rlkey=kq&dl=0" },
      { publish: true },
      { publish: "enabled" },
    ]) {
      const rig = phaseRig();
      rig.addNote("n.md", { publish: false }, true);
      const real = rig.provider.sharing!;
      const sharing: ShareLinks = {
        ...real,
        listLinksForFile: async (p) => {
          rig.adapter.put("n.md", note(edited));
          return real.listLinksForFile(p);
        },
      };
      const r = await rig.run(rig.phase(sharing), ["n.md"]);
      expect(rig.writes).toEqual([]);
      expect(r.adoptedPublished).toEqual([]);
    }
  });

  it("the file missing on the provider wins: no look at the links, no write", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const r = await rig.run(rig.phase(), ["n.md"], { remoteKeys: new Set() });
    expect(rig.provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
    expect(rig.writes).toEqual([]);
    expect(r.adoptedPublished).toEqual([]);
  });

  it("paused: the link is not adopted", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const r = await rig.run(rig.phase(), ["n.md"], { paused: true });
    expect(rig.writes).toEqual([]);
    expect(r.adoptedPublished).toEqual([]);
  });

  it("the existing spelling of the key is kept; a missing key is added under the configured name", async () => {
    const rig = phaseRig();
    rig.addNote("spelled.md", { Publish: false }, true);
    rig.addNote("missing.md", { title: "t" }, true);
    const r = await rig.run(rig.phase(), ["spelled.md", "missing.md"]);
    expect(r.adoptedPublished).toEqual(["spelled.md", "missing.md"]);
    expect(rig.writes.map((w) => w.change.publishTrueKey)).toEqual(["Publish", "publish"]);
    const spelled = frontmatterOf(textOf(rig.adapter, "spelled.md"));
    expect(spelled["Publish"]).toBe(true);
    expect(Object.keys(spelled).filter((k) => k.toLowerCase() === "publish")).toEqual(["Publish"]);

    const custom = phaseRig();
    custom.addNote("n.md", { title: "t" }, true);
    await custom.run(custom.phase(), ["n.md"], { triggerKey: "share" });
    expect(custom.writes[0]!.change.publishTrueKey).toBe("share");
    expect(frontmatterOf(textOf(custom.adapter, "n.md"))["share"]).toBe(true);
  });

  it("a link in another audience is adopted and reported once as non-public", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false });
    const team = rig.provider.addLink("n.md", { audience: "team-only" });
    const r = await rig.run(rig.phase(), ["n.md"]);
    expect(r.adoptedPublished).toEqual(["n.md"]);
    expect(r.nonPublic).toEqual([{ path: "n.md", key: team.key }]);
  });
});

// ---------------------------------------------------------------------------
// Review fixes for R8: M1 (budget bounds attempts), M2 (unparseable
// frontmatter), M3 (editor flush before the re-check), L1, L4.
// ---------------------------------------------------------------------------

describe("R8 budget bounds attempts, not only successes (M1, 6.5/6.7)", () => {
  const boom = async (): Promise<never> => {
    throw new Error("boom");
  };

  it("failing writes spend the budget: 25 failing candidates cost 20 attempts, and the rest wait", async () => {
    const rig = phaseRig();
    const paths = padded("a", 25);
    for (const p of paths) rig.addNote(p, { publish: false }, true);
    const r = await rig.run(rig.phase(rig.provider.sharing, boom), paths);
    expect(r.failed).toHaveLength(20);
    expect(r.adoptedPublished).toEqual([]);
    expect(rig.provider.sharingCalls["listLinksForFile"] ?? 0).toBe(20);
    expect(r.carryOver).toBe(true);
  });

  it("deferred writes spend the budget too", async () => {
    const rig = phaseRig();
    const paths = padded("a", 25);
    for (const p of paths) rig.addNote(p, { publish: false }, true);
    const ph = rig.phase(rig.provider.sharing, fakePropsWriter(rig.adapter, new Set(paths)));
    const r = await rig.run(ph, paths);
    expect(r.deferredWrites).toHaveLength(20);
    expect(rig.provider.sharingCalls["listLinksForFile"] ?? 0).toBe(20);
    expect(r.carryOver).toBe(true);
  });

  it("candidates that merely failed do not set carryOver when the budget is not exhausted", async () => {
    const rig = phaseRig();
    const paths = padded("a", 3);
    for (const p of paths) rig.addNote(p, { publish: false }, true);
    const r = await rig.run(rig.phase(rig.provider.sharing, boom), paths);
    expect(r.failed).toHaveLength(3);
    expect(r.carryOver).toBe(false);
  });

  it("candidates that fail the re-check spend nothing", async () => {
    const rig = phaseRig();
    const paths = padded("a", 25);
    for (const p of paths) rig.addNote(p, { publish: false }, true);
    const sharing: ShareLinks = { ...rig.provider.sharing!, listLinksForFile: async () => [] };
    const r = await rig.run(rig.phase(sharing), paths);
    expect(r.adoptedPublished).toEqual([]);
    expect(r.carryOver).toBe(false);
  });

  it("failing attempts use up the budget that creations left", async () => {
    const rig = phaseRig();
    const create = padded("c", 15);
    const adopt = padded("a", 10);
    for (const p of create) rig.addNote(p, { publish: true });
    for (const p of adopt) rig.addNote(p, { publish: false }, true);
    const writeFailsForAdopt = async (path: string, change: SharePropsChange) => {
      if (path.startsWith("a")) throw new Error("boom");
      return fakePropsWriter(rig.adapter)(path, change);
    };
    const r = await rig.run(rig.phase(rig.provider.sharing, writeFailsForAdopt), [...adopt, ...create]);
    expect(r.created).toHaveLength(15);
    expect(r.failed).toHaveLength(5);
    expect(rig.provider.sharingCalls["listLinksForFile"] ?? 0).toBe(5);
    expect(r.carryOver).toBe(true);
  });
});

describe("unparseable frontmatter is never an R8 candidate (M2, 6.7)", () => {
  const brokenPlain = "---\ntitle: [x\n---\nbody\n";
  const brokenWithKey = "---\npublish: false\ntitle: [x\n---\nbody\n";

  it("left untouched across runs, with no look at the links", async () => {
    const rig = phaseRig();
    for (const [path, text] of [
      ["plain.md", brokenPlain],
      ["keyed.md", brokenWithKey],
    ] as const) {
      rig.adapter.put(path, text);
      rig.provider.seed(path, utf8(text));
      rig.provider.addLink(path);
    }
    const phase = rig.phase();
    for (let i = 0; i < 3; i++) {
      const r = await rig.run(phase, ["plain.md", "keyed.md"], { firstRun: false });
      expect(r.adoptedPublished).toEqual([]);
      expect(r.failed).toEqual([]);
      // Only the block that mentions the trigger key is reported (R2).
      expect(r.invalid).toEqual([{ path: "keyed.md", reason: "yaml" }]);
    }
    expect(textOf(rig.adapter, "plain.md")).toBe(brokenPlain);
    expect(textOf(rig.adapter, "keyed.md")).toBe(brokenWithKey);
    expect(rig.writes).toEqual([]);
    expect(rig.provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
  });

  it("through the sync service: untouched on every run, no adoption notice, no type-error notice for the plain block", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("broken.md", brokenPlain);
    await sync(d);
    provider.addLink("broken.md");
    d.notices.length = 0;
    await sync(d);
    await sync(d);
    expect(textOf(d.adapter, "broken.md")).toBe(brokenPlain);
    expect(ofType(d, "adopted-published")).toEqual([]);
    expect(ofType(d, "invalid")).toEqual([]);
  });
});

describe("R8 sees the editor's latest content (M3, 6.7)", () => {
  const PASTED = "https://www.dropbox.com/scl/fi/Q9/n.md?rlkey=kq&dl=0";

  it("the editor is flushed before the re-check reads the file: an unsaved sharelink cancels the adoption", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const order: string[] = [];
    const real = rig.provider.sharing!;
    const sharing: ShareLinks = {
      ...real,
      listLinksForFile: async (p) => {
        order.push("verify");
        return real.listLinksForFile(p);
      },
    };
    const flush = async (p: string): Promise<boolean> => {
      order.push("flush");
      rig.adapter.put(p, note({ publish: false, "sharelink": PASTED }));
      return true;
    };
    const r = await rig.run(rig.phase(sharing, undefined, flush), ["n.md"]);
    expect(order[0]).toBe("flush");
    expect(rig.writes).toEqual([]);
    expect(r.adoptedPublished).toEqual([]);
    expect(frontmatterOf(textOf(rig.adapter, "n.md"))).toEqual({ publish: false, "sharelink": PASTED });
  });

  it("an unsaved publish: true in the editor is not overwritten either", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const flush = async (p: string): Promise<boolean> => {
      rig.adapter.put(p, note({ publish: true }));
      return true;
    };
    const r = await rig.run(rig.phase(rig.provider.sharing, undefined, flush), ["n.md"]);
    expect(rig.writes).toEqual([]);
    expect(r.adoptedPublished).toEqual([]);
  });

  it("an editor that cannot be saved skips the adoption this run, without provider calls", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const r = await rig.run(rig.phase(rig.provider.sharing, undefined, async () => false), ["n.md"]);
    expect(r.deferredWrites).toEqual(["n.md"]);
    expect(rig.writes).toEqual([]);
    expect(rig.provider.sharingCalls["listLinksForFile"] ?? 0).toBe(0);
    expect(r.carryOver).toBe(false);
  });

  it("a flushed, unchanged note is adopted as before", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const r = await rig.run(rig.phase(rig.provider.sharing, undefined, async () => true), ["n.md"]);
    expect(r.adoptedPublished).toEqual(["n.md"]);
  });
});

describe("fresh receipts are pushed even when the phase stops early (L1)", () => {
  it("a creation followed by a missing-scope stop still schedules the push", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider);
    d.adapter.put("a.md", note({ publish: true }));
    d.adapter.put("b.md", note({ publish: true }));
    // The first creation succeeds, the second hits a missing scope.
    provider.sharingFailures.ensureLink = [
      undefined as unknown as ProviderError,
      new ProviderError("missing-scope", "no scope"),
    ];
    await sync(d);
    expect(ofType(d, "missing-scope")).toHaveLength(1);
    const withReceipt = ["a.md", "b.md"].filter((p) => remoteText(provider, p).includes("sharelink"));
    expect(withReceipt).toHaveLength(1);
  });
});

describe("remove-url is re-checked before the receipt is deleted (L4, 6.2 step 5)", () => {
  /** An F note whose receipt link is live, under a bulk listing that comes back short. */
  function shortListing() {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false });
    const live = rig.provider.addLink("n.md");
    rig.adapter.put("n.md", note({ publish: false, "sharelink": live.url }));
    const sharing: ShareLinks = { ...rig.provider.sharing!, listLinks: async () => [] };
    return { rig, live, sharing };
  }

  it("a live link found at re-check is revoked, then sharelink goes; the next run does not adopt it", async () => {
    const { rig, sharing } = shortListing();
    const r = await rig.run(rig.phase(sharing), ["n.md"], { firstRun: false });
    expect(r.revoked).toEqual(["n.md"]);
    expect(r.removedUrl).toEqual([]);
    expect(rig.provider.linksOf("n.md")).toEqual([]);
    expect(frontmatterOf(textOf(rig.adapter, "n.md"))).toEqual({ publish: false });
    const again = await rig.run(rig.phase(), ["n.md"], { firstRun: false });
    expect(again.adoptedPublished).toEqual([]);
    expect(frontmatterOf(textOf(rig.adapter, "n.md"))).toEqual({ publish: false });
  });

  it("when the revoke fails, sharelink stays (so R8 cannot adopt the live link)", async () => {
    const { rig, live, sharing } = shortListing();
    rig.provider.sharingFailures.revokeLink = [new ProviderError("unknown", "boom")];
    const r = await rig.run(rig.phase(sharing), ["n.md"], { firstRun: false });
    expect(r.failed).toHaveLength(1);
    expect(r.revoked).toEqual([]);
    expect(rig.provider.linksOf("n.md")).toHaveLength(1);
    expect(frontmatterOf(textOf(rig.adapter, "n.md"))).toEqual({ publish: false, "sharelink": live.url });
  });

  it("a receipt whose link really is gone is still just removed", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false });
    const gone = rig.provider.addLink("n.md");
    rig.adapter.put("n.md", note({ publish: false, "sharelink": gone.url }));
    rig.provider.removeLinks("n.md");
    const r = await rig.run(rig.phase(), ["n.md"], { firstRun: false });
    expect(r.removedUrl).toEqual(["n.md"]);
    expect(r.revoked).toEqual([]);
    expect(frontmatterOf(textOf(rig.adapter, "n.md"))).toEqual({ publish: false });
  });
});

describe("re-check revokes count toward the revoke guard (6.5)", () => {
  /** n publish:false notes with a live link and a receipt, under a listing that comes back empty. */
  function hiddenLinks(n: number, prefix = "h") {
    const rig = phaseRig();
    const paths = padded(prefix, n);
    for (const p of paths) {
      rig.addNote(p, { publish: false });
      const live = rig.provider.addLink(p);
      rig.adapter.put(p, note({ publish: false, "sharelink": live.url }));
    }
    const sharing: ShareLinks = { ...rig.provider.sharing!, listLinks: async () => [] };
    return { rig, paths, sharing };
  }

  it("a short listing over the threshold: nothing is revoked, receipts stay, approval is requested; after approval the next run revokes", async () => {
    const { rig, paths, sharing } = hiddenLinks(21);
    const before = new Map(paths.map((p) => [p, textOf(rig.adapter, p)]));
    const r = await rig.run(rig.phase(sharing), paths, { firstRun: false });
    expect(r.revoked).toEqual([]);
    expect(r.removedUrl).toEqual([]);
    expect(r.pendingDestructive).toHaveLength(21);
    for (const p of paths) {
      expect(rig.provider.linksOf(p)).toHaveLength(1);
      expect(textOf(rig.adapter, p)).toBe(before.get(p));
    }
    const approved = new Set(
      r.pendingDestructive.map((d) => approvalKey(d.action.kind, pathKey(d.path))),
    );
    const again = await rig.run(rig.phase(sharing), paths, { firstRun: false, approved });
    expect(again.pendingDestructive).toEqual([]);
    expect([...again.revoked].sort()).toEqual([...paths].sort());
    for (const p of paths) {
      expect(rig.provider.linksOf(p)).toEqual([]);
      expect(frontmatterOf(textOf(rig.adapter, p))).toEqual({ publish: false });
    }
  });

  it("planned revokes and discovered revokes share one batch", async () => {
    const { rig, paths } = hiddenLinks(11);
    // Ten planned R5 revokes: publish false, receipt, and the link is listed.
    const planned = padded("p", 10);
    for (const p of planned) {
      rig.addNote(p, { publish: false });
      const live = rig.provider.addLink(p);
      rig.adapter.put(p, note({ publish: false, "sharelink": live.url }));
    }
    const listed: ShareLinks = {
      ...rig.provider.sharing!,
      listLinks: async () => (await rig.provider.sharing!.listLinks()).filter((l) => planned.includes(l.path)),
    };
    const r = await rig.run(rig.phase(listed), [...paths, ...planned], { firstRun: false });
    // 10 planned + 11 discovered = 21 > 20: all wait.
    expect(r.revoked).toEqual([]);
    expect(r.pendingDestructive).toHaveLength(21);
  });

  it("while paused, discovered R4 revokes are never guarded: all revoked in the same run", async () => {
    const { rig, paths, sharing } = hiddenLinks(25);
    const r = await rig.run(rig.phase(sharing), paths, { firstRun: false, paused: true });
    expect(r.pendingDestructive).toEqual([]);
    expect([...r.revoked].sort()).toEqual([...paths].sort());
    for (const p of paths) {
      expect(rig.provider.linksOf(p)).toEqual([]);
      expect(frontmatterOf(textOf(rig.adapter, p))).toEqual({ publish: false });
    }
  });

  it("below the threshold the re-check revoke still happens in the same run", async () => {
    const { rig, paths, sharing } = hiddenLinks(3);
    const r = await rig.run(rig.phase(sharing), paths, { firstRun: false });
    expect([...r.revoked].sort()).toEqual([...paths].sort());
    expect(r.pendingDestructive).toEqual([]);
    for (const p of paths) expect(rig.provider.linksOf(p)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// C-3: emergency pause must not report "done" while a live link has no
// readable receipt.
// ---------------------------------------------------------------------------

describe("revoke-all with unresolved receipts (audit C-3)", () => {
  const BROKEN = "---\npublish: true\nthis line has no colon\n---\nbody\n";

  /** A synced note with a live provider link; `text(url)` is its local content. */
  async function linkedNote(
    text: (url: string) => string,
  ): Promise<{ provider: MemoryProvider; d: Device; url: string }> {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider, { enabled: false });
    d.adapter.put("n.md", note({ publish: false }));
    await sync(d);
    const url = provider.addLink("n.md").url;
    d.adapter.put("n.md", text(url));
    d.settings.sharingEnabled = true;
    d.settings.sharingConfirmed = true;
    d.notices.length = 0;
    return { provider, d, url };
  }

  it("case-variant sharelink only: incomplete, state kept, link still live", async () => {
    const { provider, d, url } = await linkedNote((u) =>
      note({ publish: true, "ShareLink": u, "SHARELINK": u }),
    );
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r.status).toBe("incomplete");
    if (r.status === "incomplete") {
      expect(r.remaining).toBeGreaterThanOrEqual(1);
      expect(r.reason).toBe("unresolved-receipt");
    }
    expect(d.settings.sharingEnabled).toBe(true);
    expect(d.settings.sharingConfirmed).toBe(true);
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(ofType(d, "unresolved")).toEqual([{ type: "unresolved", paths: ["n.md"] }]);
  });

  it("broken YAML that mentions the keys: incomplete, state kept, link still live", async () => {
    const { provider, d, url } = await linkedNote(() => BROKEN);
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r.status).toBe("incomplete");
    if (r.status === "incomplete") expect(r.remaining).toBeGreaterThanOrEqual(1);
    expect(d.settings.sharingEnabled).toBe(true);
    expect(d.settings.sharingConfirmed).toBe(true);
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
  });

  it("phase level: a paused run reports the case-variant note; a normal run does not", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: true }, true);
    const url = rig.provider.linksOf("n.md")[0]!.url;
    rig.adapter.put("n.md", note({ publish: true, "ShareLink": url, "SHARELINK": url }));
    const ph = rig.phase();
    const paused = await rig.run(ph, ["n.md"], { paused: true, firstRun: false });
    expect(paused.unresolved).toEqual(["n.md"]);
    expect(rig.provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    const normal = await rig.run(ph, ["n.md"], { paused: false, firstRun: false });
    expect(normal.unresolved).toEqual([]);
  });

  it("variants arm alone: publish false with case-variant sharelink keys is unresolved", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: false }, true);
    const url = rig.provider.linksOf("n.md")[0]!.url;
    rig.adapter.put("n.md", note({ publish: false, "ShareLink": url, "SHARELINK": url }));
    const paused = await rig.run(rig.phase(), ["n.md"], { paused: true, firstRun: false });
    expect(paused.unresolved).toEqual(["n.md"]);

    const { provider, d } = await linkedNote((u) =>
      note({ publish: false, "ShareLink": u, "SHARELINK": u }),
    );
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r.status).toBe("incomplete");
    expect(provider.linksOf("n.md")).toHaveLength(1);
  });

  it("type-invalid publish with an unmanaged link is NOT unresolved", async () => {
    const { provider, d, url } = await linkedNote(() => note({ publish: "enabled" }));
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r.status).toBe("done");
    expect(provider.linksOf("n.md").map((l) => l.url)).toEqual([url]);
    expect(ofType(d, "unresolved")).toEqual([]);
  });

  it("an expired link does not make a note unresolved", async () => {
    const rig = phaseRig();
    rig.addNote("n.md", { publish: true });
    rig.provider.addLink("n.md", { expires: "2000-01-01T00:00:00Z" });
    const paused = await rig.run(rig.phase(), ["n.md"], { paused: true, firstRun: false });
    expect(paused.unresolved).toEqual([]);
  });

  it("two unresolved notes give one aggregated notice, not repeated by the next sync", async () => {
    const provider = new MemoryProvider({ caseInsensitive: true });
    const d = device(provider, { enabled: false });
    d.adapter.put("a.md", note({ publish: false }));
    d.adapter.put("b.md", note({ publish: false }));
    await sync(d);
    for (const p of ["a.md", "b.md"]) {
      provider.addLink(p);
      d.adapter.put(p, BROKEN);
    }
    d.settings.sharingEnabled = true;
    d.settings.sharingConfirmed = true;
    d.notices.length = 0;
    const r = await d.svc.revokeAllShares();
    await d.svc.whenIdle();
    expect(r.status).toBe("incomplete");
    const first = ofType(d, "unresolved");
    expect(first).toHaveLength(1);
    expect([...(first[0] as { paths: string[] }).paths].sort()).toEqual(["a.md", "b.md"]);
    await sync(d);
    expect(ofType(d, "unresolved")).toHaveLength(1);
  });

  it("no unresolved notes: revoke-all is still done and clears the state", async () => {
    const { d } = await publishedNote();
    expect(await d.svc.revokeAllShares()).toMatchObject({ status: "done" });
    await d.svc.whenIdle();
    expect(d.settings.sharingEnabled).toBe(false);
  });
});
