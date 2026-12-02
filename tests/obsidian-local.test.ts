import { describe, expect, it } from "vitest";
import { fromUtf8, utf8 } from "../src/engine/hash";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { emptyBase } from "../src/state/store";
import { FakeDataAdapter, fakeApp, type FakeVaultCalls } from "./fake-adapter";

const NFC = "データ.md".normalize("NFC");
const NFD = "データ.md".normalize("NFD");

describe("ObsidianLocalAdapter against a byte-exact fake file system", () => {
  it("N3/NH1: an NFD file is scanned, read and written under its real name", async () => {
    const adapter = new FakeDataAdapter();
    adapter.put(NFD, "old\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));

    const scan = await local.scan(emptyBase(), 1024 * 1024);
    expect([...scan.files.keys()]).toEqual([NFC]);
    expect(await local.read(NFC).then((b) => b && fromUtf8(b))).toBe("old\n");

    await local.write(NFC, utf8("new\n"));
    // No second (NFC) file was created; the NFD original was updated.
    expect([...adapter.files.keys()]).toEqual([NFD]);
    expect(adapter.files.get(NFD)?.bytes).toEqual(utf8("new\n"));
  });

  it("F-3: a write to a vault-known file goes through modifyBinary", async () => {
    const adapter = new FakeDataAdapter();
    adapter.put("a.md", "old\n");
    const calls: FakeVaultCalls = { modified: [], created: [] };
    const local = new ObsidianLocalAdapter(fakeApp(adapter, { calls }));
    await local.scan(emptyBase(), 1024 * 1024);

    await local.write("a.md", utf8("new\n"));
    expect(calls.modified).toEqual(["a.md"]);
    expect(calls.created).toEqual([]);
    expect(adapter.files.get("a.md")?.bytes).toEqual(utf8("new\n"));
  });

  it("F-3: a brand-new file is created through createBinary", async () => {
    const adapter = new FakeDataAdapter();
    const calls: FakeVaultCalls = { modified: [], created: [] };
    const local = new ObsidianLocalAdapter(fakeApp(adapter, { calls }));

    await local.write("sub/new.md", utf8("new\n"));
    expect(calls.created).toEqual(["sub/new.md"]);
    expect(adapter.files.get("sub/new.md")?.bytes).toEqual(utf8("new\n"));
  });

  it("F-3: a modifyBinary failure propagates instead of being swallowed", async () => {
    const adapter = new FakeDataAdapter();
    adapter.put("a.md", "old");
    const local = new ObsidianLocalAdapter(
      fakeApp(adapter, { failModifyBinary: true }),
    );
    await expect(local.write("a.md", utf8("new"))).rejects.toThrow("modify failed");
    expect(fromUtf8(adapter.files.get("a.md")!.bytes)).toBe("old");
  });

  it("F-3: when createBinary fails, the write falls back to the adapter", async () => {
    const adapter = new FakeDataAdapter();
    const calls: FakeVaultCalls = { modified: [], created: [] };
    const local = new ObsidianLocalAdapter(
      fakeApp(adapter, { calls, failCreateBinary: true }),
    );

    await local.write("sub/new.md", utf8("new\n"));
    expect(calls.created).toEqual([]);
    expect(adapter.files.get("sub/new.md")?.bytes).toEqual(utf8("new\n"));
  });

  it("NM1: NFC and NFD twins collide and neither participates", async () => {
    const adapter = new FakeDataAdapter();
    adapter.put(NFC, "nfc\n");
    adapter.put(NFD, "nfd\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));

    const scan = await local.scan(emptyBase(), 1024 * 1024);
    expect(scan.files.has(NFC)).toBe(false);
    expect(scan.collided).toEqual([NFC]);
  });

  it("R4-M3: a new file in a new subfolder of an NFD folder lands under the real folder", async () => {
    const folderNfd = "データ".normalize("NFD");
    const folderNfc = "データ".normalize("NFC");
    expect(folderNfd).not.toBe(folderNfc);
    const adapter = new FakeDataAdapter();
    adapter.put(`${folderNfd}/a.md`, "x\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));

    await local.scan(emptyBase(), 1024 * 1024);
    await local.write(`${folderNfc}/new/x.md`, utf8("new\n"));
    const keys = [...adapter.files.keys()];
    expect(keys).toContain(`${folderNfd}/new/x.md`);
    expect(keys.some((k) => k.startsWith(`${folderNfc}/new/`))).toBe(false);
  });

  it("R6-L5: twin folders differing only in normalization block their files", async () => {
    const folderNfc = "データ".normalize("NFC");
    const folderNfd = "データ".normalize("NFD");
    const adapter = new FakeDataAdapter();
    adapter.put(`${folderNfc}/a.md`, "a\n");
    adapter.put(`${folderNfd}/b.md`, "b\n");
    adapter.put("solo.md", "s\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));

    const scan = await local.scan(emptyBase(), 1024 * 1024);
    expect([...scan.files.keys()]).toEqual(["solo.md"]);
    expect(scan.collidedFolders).toEqual([folderNfc]);
    expect(scan.collided.sort()).toEqual([`${folderNfc}/a.md`, `${folderNfc}/b.md`]);
  });

  it("round 9: case-folded folder resolution applies at every depth", async () => {
    const adapter = new FakeDataAdapter();
    adapter.put("Notes/sub/a.md", "a\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));
    local.caseInsensitiveFolders = true; // as wired for Dropbox in main.ts
    await local.scan(emptyBase(), 1024 * 1024);

    // Deeper segment differs only in case: must land in the real folder.
    await local.write("Notes/SUB/new.md", utf8("new\n"));
    expect([...adapter.files.keys()]).toContain("Notes/sub/new.md");
    // Top-level segment differs only in case.
    await local.write("notes/top.md", utf8("top\n"));
    expect([...adapter.files.keys()]).toContain("Notes/top.md");
    expect([...adapter.files.keys()].some((k) => k.startsWith("notes/"))).toBe(false);
  });

  it("R10-L2: folders recorded by write() resolve later writes in the same run", async () => {
    const adapter = new FakeDataAdapter();
    const local = new ObsidianLocalAdapter(fakeApp(adapter));
    local.caseInsensitiveFolders = true;
    await local.scan(emptyBase(), 1024 * 1024);

    await local.write("New/a.md", utf8("a\n"));
    await local.write("new/b.md", utf8("b\n"));
    const keys = [...adapter.files.keys()].sort();
    expect(keys).toEqual(["New/a.md", "New/b.md"]);
  });

  it("round 12: the scan shortcut finds base entries spelled with the remote casing", async () => {
    const adapter = new FakeDataAdapter();
    adapter.put("Notes/top.md", "content\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));
    local.caseInsensitiveFolders = true;
    const base = emptyBase();
    // Recorded under the remote's casing when the file was downloaded.
    base.entries["notes/top.md"] = { hash: "sentinel-hash", size: 8, mtime: 1 };

    const scan = await local.scan(base, 1024 * 1024);
    expect(scan.files.get("Notes/top.md")?.hash).toBe("sentinel-hash");
  });

  it("N1: config folder and OS junk are excluded from the scan", async () => {
    const adapter = new FakeDataAdapter();
    adapter.put(".obsidian/app.json", "{}");
    adapter.put(".DS_Store", "junk");
    adapter.put("note.md", "hi\n");
    const local = new ObsidianLocalAdapter(fakeApp(adapter));

    const scan = await local.scan(emptyBase(), 1024 * 1024);
    expect([...scan.files.keys()]).toEqual(["note.md"]);
    expect(local.isExcludedPath(".obsidian/app.json")).toBe(true);
    expect(local.isExcludedPath(".vaultnest.json")).toBe(true);
    expect(local.isExcludedPath("note.md")).toBe(false);
  });
});
