import { describe, expect, it } from "vitest";
import { fromUtf8, sha256Hex, utf8 } from "../src/engine/hash";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { DEFAULT_SETTINGS, type VaultNestSettings } from "../src/app/settings";
import {
  SyncService,
  type OpenFileState,
  type SyncServiceEvents,
  type SyncStatus,
} from "../src/app/sync-service";
import { Logger } from "../src/log/log";
import { MemoryProvider } from "../src/providers/memory";
import type { LayoutOutcome } from "../src/providers/provider";
import { MemoryBaseStore } from "../src/state/store";
import { FakeDataAdapter, fakeApp, testTimers } from "./fake-adapter";

interface Harness {
  service: SyncService;
  provider: MemoryProvider;
  adapter: FakeDataAdapter;
  baseStore: MemoryBaseStore;
  statuses: SyncStatus[];
  halts: string[];
  foundFolders: string[];
  layoutMigrated: number[];
}

interface SharedParts {
  adapter: FakeDataAdapter;
  provider: MemoryProvider;
  baseStore: MemoryBaseStore;
}

function buildService(
  parts: SharedParts,
  settings?: Partial<VaultNestSettings>,
  confirm?: (service: SyncService) => Promise<boolean>,
  openFiles: () => OpenFileState[] = () => [],
  flushOpenFile: (path: string) => Promise<boolean> = async () => true,
  extraDeps?: {
    noteDeferral?: (path: string, reason: string) => void;
    flushBlockReason?: (path: string) => string | undefined;
  },
): {
  service: SyncService;
  statuses: SyncStatus[];
  halts: string[];
  foundFolders: string[];
  layoutMigrated: number[];
} {
  const statuses: SyncStatus[] = [];
  const halts: string[] = [];
  const foundFolders: string[] = [];
  const layoutMigrated: number[] = [];
  let serviceRef: SyncService | null = null;
  const events: SyncServiceEvents = {
    onStatus: (status) => statuses.push(status),
    onMassDeletionConfirm: async () =>
      confirm && serviceRef ? confirm(serviceRef) : true,
    onHalt: (situation) => {
      halts.push(situation.kind);
      if (situation.kind === "halt-layout-renamed") {
        foundFolders.push(situation.foundFolder);
      }
    },
    onLayoutMigrated: () => layoutMigrated.push(1),
  };
  const merged: VaultNestSettings = { ...DEFAULT_SETTINGS, ...settings };
  const local = new ObsidianLocalAdapter(fakeApp(parts.adapter));
  local.caseInsensitiveFolders = parts.provider.capabilities.caseInsensitivePaths;
  const service = new SyncService({
    timers: testTimers,
    provider: parts.provider,
    local,
    baseStore: parts.baseStore,
    versions: { save: async () => {} },
    settings: () => merged,
    events,
    logger: new Logger(() => false),
    deviceName: "test-0000",
    openFiles,
    flushOpenFile,
    noteDeferral: extraDeps?.noteDeferral,
    flushBlockReason: extraDeps?.flushBlockReason,
  });
  serviceRef = service;
  return { service, statuses, halts, foundFolders, layoutMigrated };
}

function makeHarness(settings?: Partial<VaultNestSettings>): Harness {
  const parts: SharedParts = {
    adapter: new FakeDataAdapter(),
    provider: new MemoryProvider(),
    baseStore: new MemoryBaseStore(),
  };
  const built = buildService(parts, settings);
  return { ...parts, ...built };
}

async function untilSettled(h: { statuses: SyncStatus[] }): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const last = h.statuses[h.statuses.length - 1];
    if (last === "idle" || last === "halted" || last === "error") return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`sync did not settle; statuses: ${h.statuses.join(",")}`);
}

function markerJson(vaultId: string): string {
  return JSON.stringify({
    app: "vaultnest",
    vaultId,
    formatVersion: 1,
    encryption: false,
    createdAt: "2026-12-02T00:00:00Z",
  });
}

describe("SyncService", () => {
  it("N2: a first run on an empty vault writes the marker and never halts later", async () => {
    const h = makeHarness();
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual([]);
    expect(h.provider.peek(".vaultnest.json")).not.toBeNull();

    h.adapter.put("note.md", "hello\n");
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual([]);
    const remote = h.provider.peek("note.md");
    expect(remote && fromUtf8(remote.bytes)).toBe("hello\n");
  });

  it("NH2: reset link is refused on a vault mismatch and state survives", async () => {
    const h = makeHarness();
    // This device is linked to vault A; the remote folder belongs to B.
    await h.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: { "a.md": { hash: "x", size: 1, rev: "r1" } },
    });
    h.adapter.put("a.md", "a\n");
    h.provider.seed(".vaultnest.json", utf8(markerJson("vault-B")));
    h.provider.seed("a.md", utf8("a\n"));

    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-vault-mismatch"]);

    expect(await h.service.resetLink()).toBe(false);
    expect(await h.baseStore.load()).not.toBeNull();
  });

  it("NH3: trust-local blesses deletions but never overwrites differing content", async () => {
    const h = makeHarness();
    h.provider.seed("x.md", utf8("remote edit\n"));
    h.provider.seed("y.md", utf8("deleted locally\n"));
    h.adapter.put("x.md", "older local\n");

    expect(await h.service.trustLocalState()).toBe(true);
    await untilSettled(h);

    // y.md: deleted locally -> deletion propagated.
    expect(h.provider.peek("y.md")).toBeNull();
    // x.md: local kept as canonical, the remote edit survived as a
    // conflict copy instead of being silently overwritten.
    const remoteX = h.provider.peek("x.md");
    expect(remoteX && fromUtf8(remoteX.bytes)).toBe("older local\n");
    const copies = [...h.adapter.files.keys()].filter((p) => p.includes("conflict"));
    expect(copies).toHaveLength(1);
    const copy = h.adapter.files.get(copies[0] as string);
    expect(copy && fromUtf8(copy.bytes)).toBe("remote edit\n");
  });

  it("R4-H1: after a restart (no remembered halt) the resolutions still refuse a mismatch", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: { "a.md": { hash: "x", size: 1, rev: "r1" } },
    });
    parts.adapter.put("a.md", "a\n");
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-B")));
    parts.provider.seed("a.md", utf8("a\n"));

    // A brand-new service instance: lastHaltKind is null, as after an
    // Obsidian restart. The gate must come from live state.
    const fresh = buildService(parts);
    expect(await fresh.service.resetLink()).toBe(false);
    expect(await fresh.service.trustLocalState()).toBe(false);
    const stored = await parts.baseStore.load();
    expect(stored?.vaultId).toBe("vault-A");
    expect(Object.keys(stored?.entries ?? {})).toEqual(["a.md"]);
  });

  it("NL2: an unreadable marker halts, and repairMarker rewrites it", async () => {
    const h = makeHarness();
    await h.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {},
    });
    h.provider.seed(".vaultnest.json", utf8("this is not json"));

    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-vault-mismatch"]);

    expect(await h.service.repairMarker()).toBe(true);
    const marker = h.provider.peek(".vaultnest.json");
    expect(marker && (JSON.parse(fromUtf8(marker.bytes)) as { vaultId?: string }).vaultId).toBe("vault-A");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-vault-mismatch"]); // no new halt after repair
  });

  it("R5-M2: a marker from a newer format halts and repair never overwrites it", async () => {
    const h = makeHarness();
    await h.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {},
    });
    const future = JSON.stringify({
      app: "vaultnest",
      vaultId: "vault-A",
      formatVersion: 2,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
    });
    h.provider.seed(".vaultnest.json", utf8(future));

    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-marker-unsupported"]);
    expect(await h.service.repairMarker()).toBe(false);
    expect(await h.service.resetLink()).toBe(false);
    const marker = h.provider.peek(".vaultnest.json");
    expect(marker && fromUtf8(marker.bytes)).toBe(future);
  });

  it("R5-M2b: an encryption marker also halts and trust refuses", async () => {
    const h = makeHarness();
    await h.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {},
    });
    h.provider.seed(
      ".vaultnest.json",
      utf8(
        JSON.stringify({
          app: "vaultnest",
          vaultId: "vault-A",
          formatVersion: 1,
          encryption: true,
          createdAt: "2026-12-02T00:00:00Z",
        }),
      ),
    );
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-marker-unsupported"]);
    expect(await h.service.trustLocalState()).toBe(false);
  });

  it("R6-M1: a disposed service starts no runs", async () => {
    const h = makeHarness();
    h.service.dispose();
    h.service.requestSync("test");
    await new Promise((r) => setTimeout(r, 30));
    expect(h.statuses).toEqual([]);
    expect(h.provider.peek("a.md")).toBeNull();
  });

  it("R7-L1: a remote-only file under a collided folder is not downloaded", async () => {
    const h = makeHarness();
    const folderNfc = "データ".normalize("NFC");
    const folderNfd = "データ".normalize("NFD");
    h.adapter.put(`${folderNfc}/a.md`, "a\n");
    h.adapter.put(`${folderNfd}/b.md`, "b\n");
    h.provider.seed(`${folderNfc}/new.md`, utf8("new\n"));

    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual([]);
    expect([...h.adapter.files.keys()].some((k) => k.includes("new.md"))).toBe(false);
    // lastBlocked names the remote-only blocked path itself, not just
    // the local collisions (round 10).
    expect(h.service.lastBlocked).toContain(`${folderNfc}/new.md`);
  });

  it("round 9: on a case-insensitive provider, a differently-cased remote path under a collided folder is blocked", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider({ caseInsensitive: true }),
      baseStore: new MemoryBaseStore(),
    };
    const folderNfc = "Café".normalize("NFC");
    const folderNfd = "Café".normalize("NFD");
    parts.adapter.put(`${folderNfc}/a.md`, "a\n");
    parts.adapter.put(`${folderNfd}/b.md`, "b\n");
    parts.provider.seed("café/new.md", utf8("new\n"));
    const built = buildService(parts);

    built.service.requestSync("test");
    await untilSettled(built);
    expect(built.halts).toEqual([]);
    expect([...parts.adapter.files.keys()].some((k) => k.includes("new.md"))).toBe(false);
  });

  it("R8-L3: trust-local does not bless collided paths", async () => {
    const h = makeHarness();
    const fileNfc = "データ.md".normalize("NFC");
    const fileNfd = "データ.md".normalize("NFD");
    h.adapter.put(fileNfc, "nfc\n");
    h.adapter.put(fileNfd, "nfd\n");
    h.provider.seed(fileNfc, utf8("remote\n"));

    expect(await h.service.trustLocalState()).toBe(true);
    const stored = await h.baseStore.load();
    expect(Object.keys(stored?.entries ?? {})).not.toContain(fileNfc);
  });

  it("R8-L3b: trust-local does not bless files under collided folders", async () => {
    const h = makeHarness();
    const folderNfc = "データ".normalize("NFC");
    const folderNfd = "データ".normalize("NFD");
    h.adapter.put(`${folderNfc}/x.md`, "x local\n");
    h.adapter.put(`${folderNfd}/y.md`, "y local\n");
    h.provider.seed(`${folderNfc}/x.md`, utf8("x local\n"));
    // A remote-only file under the collided folder: without the folder
    // check, trust would save its placeholder hash as a base entry and
    // a later rename of a twin would plan it as a deletion (round 11).
    h.provider.seed(`${folderNfc}/remote-only.md`, utf8("remote only\n"));

    expect(await h.service.trustLocalState()).toBe(true);
    const stored = await h.baseStore.load();
    expect(Object.keys(stored?.entries ?? {})).not.toContain(`${folderNfc}/x.md`);
    expect(Object.keys(stored?.entries ?? {})).not.toContain(`${folderNfc}/remote-only.md`);
  });

  it("R10-L1: lastBlocked lists a both-sides blocked file once", async () => {
    const h = makeHarness();
    const folderNfc = "データ".normalize("NFC");
    const folderNfd = "データ".normalize("NFD");
    h.adapter.put(`${folderNfc}/a.md`, "a\n");
    h.adapter.put(`${folderNfd}/a.md`, "a\n");
    h.provider.seed(`${folderNfc}/a.md`, utf8("a\n"));

    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.service.lastBlocked).toEqual([`${folderNfc}/a.md`]);
  });

  it("R6-M1: disposing during the confirm modal prevents execution", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    // 45 files in base and remote; 25 still present locally (so neither
    // the emptied nor the shrunk halt fires), 20 deleted locally, which
    // trips the mass-deletion guard and opens the confirm modal.
    const entries: Record<string, { hash: string; size: number; rev?: string }> = {};
    for (let i = 0; i < 45; i++) {
      const name = `f${i}.md`;
      const bytes = utf8(`content ${i}\n`);
      entries[name] = { hash: await sha256Hex(bytes), size: bytes.byteLength, rev: `rev-${i}` };
      parts.provider.seed(name, bytes);
      if (i >= 20) parts.adapter.put(name, `content ${i}\n`);
    }
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries,
    });
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));

    let confirmRan = false;
    const { service } = buildService(parts, undefined, async (svc) => {
      confirmRan = true;
      svc.dispose();
      return true; // user approves — but the service is already disposed
    });
    service.requestSync("test");
    for (let i = 0; i < 400 && !confirmRan; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(confirmRan).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    // Nothing was deleted remotely despite the approval.
    for (let i = 0; i < 45; i++) {
      expect(parts.provider.peek(`f${i}.md`)).not.toBeNull();
    }
  });

  it("R4-M2: trust-local respects case variants instead of overwriting the remote edit", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider({ caseInsensitive: true }),
      baseStore: new MemoryBaseStore(),
    };
    parts.provider.seed("Notes/A.md", utf8("h2 remote edit\n"));
    parts.adapter.put("notes/a.md", "h1 older local\n");
    const { service } = buildService(parts);

    expect(await service.trustLocalState()).toBe(true);
    // Wait for the follow-up sync triggered by trustLocalState.
    for (let i = 0; i < 200; i++) {
      const copies = [...parts.adapter.files.keys()].filter((p) => p.includes("conflict"));
      if (copies.length > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const copies = [...parts.adapter.files.keys()].filter((p) => p.includes("conflict"));
    expect(copies).toHaveLength(1);
    const copy = parts.adapter.files.get(copies[0] as string);
    expect(copy && fromUtf8(copy.bytes)).toBe("h2 remote edit\n");
  });
});

class LayoutStubProvider extends MemoryProvider {
  private readonly queue: LayoutOutcome[];
  constructor(outcome: LayoutOutcome | LayoutOutcome[]) {
    super();
    this.queue = Array.isArray(outcome) ? [...outcome] : [outcome];
  }
  override async prepareLayout(): Promise<LayoutOutcome> {
    const next = this.queue.length > 1 ? this.queue.shift() : this.queue[0];
    return next as LayoutOutcome;
  }
}

describe("SyncService remote layout (0.2.0)", () => {
  function layoutHarness(outcome: LayoutOutcome | LayoutOutcome[]): Harness {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new LayoutStubProvider(outcome),
      baseStore: new MemoryBaseStore(),
    };
    const built = buildService(parts);
    return { ...parts, ...built };
  }

  it("a foreign-root layout halt stops before anything is written", async () => {
    const h = layoutHarness({ status: "halt", reason: "foreign-root" });
    h.adapter.put("note.md", "hello\n");
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.statuses[h.statuses.length - 1]).toBe("halted");
    expect(h.halts).toEqual(["halt-layout-foreign-root"]);
    expect(h.provider.peek("note.md")).toBeNull();
    expect(h.provider.peek(".vaultnest.json")).toBeNull();
  });

  it("a renamed layout halt reports its own kind and the found folder", async () => {
    const h = layoutHarness({
      status: "halt",
      reason: "renamed",
      foundFolder: "OldName",
    });
    h.adapter.put("note.md", "hello\n");
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-layout-renamed"]);
    expect(h.foundFolders).toEqual(["OldName"]);
    expect(h.provider.peek("note.md")).toBeNull();
    expect(h.provider.peek(".vaultnest.json")).toBeNull();
  });

  it("a migrated layout proceeds with the sync and notifies", async () => {
    const h = layoutHarness({ status: "migrated" });
    h.adapter.put("note.md", "hello\n");
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual([]);
    expect(h.layoutMigrated).toHaveLength(1);
    const remote = h.provider.peek("note.md");
    expect(remote && fromUtf8(remote.bytes)).toBe("hello\n");
  });
it("M3: reset and trust are refused while a layout halt stands", async () => {
    const renamed: LayoutOutcome = {
      status: "halt",
      reason: "renamed",
      foundFolder: "OldName",
    };
    const h = layoutHarness(renamed);
    await h.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: { "a.md": { hash: "x", size: 1, rev: "r1" } },
    });
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-layout-renamed"]);

    // Resetting here would clear the vault id and fork the vault
    // into a second folder on the next sync.
    await expect(h.service.resetLink()).resolves.toBe(false);
    await expect(h.service.trustLocalState()).resolves.toBe(false);
    const stored = await h.baseStore.load();
    expect(stored?.vaultId).toBe("vault-A");
    expect(Object.keys(stored?.entries ?? {})).toEqual(["a.md"]);
  });

  it("M-a: reset is refused on a fresh instance too (no remembered halt)", async () => {
    // The remembered halt flag is empty after a restart (and never
    // set while paused); the resolution must probe the live layout
    // instead of trusting it.
    const h = layoutHarness({
      status: "halt",
      reason: "renamed",
      foundFolder: "OldName",
    });
    await h.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: { "a.md": { hash: "x", size: 1, rev: "r1" } },
    });
    await expect(h.service.resetLink()).resolves.toBe(false);
    await expect(h.service.trustLocalState()).resolves.toBe(false);
    const stored = await h.baseStore.load();
    expect(stored?.vaultId).toBe("vault-A");
  });

  it("M3: a resolution proceeds once the layout state is fixed", async () => {
    const renamed: LayoutOutcome = {
      status: "halt",
      reason: "renamed",
      foundFolder: "OldName",
    };
    const h = layoutHarness([renamed, { status: "ready" }]);
    await h.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: { "a.md": { hash: "x", size: 1, rev: "r1" } },
    });
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.halts).toEqual(["halt-layout-renamed"]);
    // The re-probe inside the resolution sees the fixed layout.
    await expect(h.service.resetLink()).resolves.toBe(true);
    await expect(h.baseStore.load()).resolves.toBeNull();
  });

  // Open files (PLAN.md 8.3): a pull writes into an open file after
  // the view saves — its edits join the merge as local content.
  // Only a view that can neither be inspected nor flushed (a
  // canvas) defers the write. On mobile the note being read is
  // always open, so deferring dirty files made pulls never arrive
  // (field report, 2026-12-02; field fix F-3, discussion round 1).
  // The tests drive the leaf snapshot and the flush directly.
  async function openFileHarness(
    openFiles: () => OpenFileState[],
    flushOpenFile?: (path: string) => Promise<boolean>,
    extraDeps?: {
      noteDeferral?: (path: string, reason: string) => void;
      flushBlockReason?: (path: string) => string | undefined;
    },
  ): Promise<SharedParts & ReturnType<typeof buildService>> {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    const rev1 = parts.provider.seed("a.md", utf8("v1\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "v1\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: { "a.md": { hash: await sha256Hex(utf8("v1\n")), size: 3, rev: rev1 } },
    });
    parts.provider.seed("a.md", utf8("v2 remote\n"));
    const built = buildService(parts, undefined, undefined, openFiles, flushOpenFile, extraDeps);
    return { ...parts, ...built };
  }

  it("open-file: a pull writes into an open file whose edits are all flushed", async () => {
    const h = await openFileHarness(() => [
      { path: "a.md", dirty: false, flushable: true },
    ]);
    h.service.requestSync("test");
    await untilSettled(h);
    const f = h.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("v2 remote\n");
    expect(h.service.lastDeferred).toEqual([]);
  });

  it("open-file: a pull saves a dirty open view first, then writes", async () => {
    // The view holds unflushed edits; sync asks it to save (the
    // flush flips the snapshot clean, as a real save's modify event
    // would) and the pull then proceeds (discussion round 1).
    const world = { dirty: true, flushes: 0 };
    const h = await openFileHarness(
      () => [{ path: "a.md", dirty: world.dirty, flushable: true }],
      async () => {
        world.flushes++;
        world.dirty = false;
        return true;
      },
    );
    h.service.requestSync("test");
    await untilSettled(h);
    const f = h.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("v2 remote\n");
    expect(world.flushes).toBeGreaterThan(0);
    expect(h.service.lastDeferred).toEqual([]);
  });

  it("open-file: a pull is deferred when the open view cannot be flushed", async () => {
    let flushes = 0;
    const h = await openFileHarness(
      () => [{ path: "a.md", dirty: true, flushable: false }],
      async () => {
        flushes++;
        return true;
      },
    );
    h.service.requestSync("test");
    await untilSettled(h);
    const f = h.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("v1\n");
    expect(h.service.lastDeferred).toEqual(["a.md"]);
    // Deferred at plan time: the executor never runs, so no flush
    // is even attempted.
    expect(flushes).toBe(0);
  });

  it("open-file: one unflushable leaf of two showing the same file defers a pull", async () => {
    for (const leaves of [
      [
        { path: "a.md", dirty: true, flushable: false },
        { path: "a.md", dirty: false, flushable: true },
      ],
      [
        { path: "a.md", dirty: false, flushable: true },
        { path: "a.md", dirty: true, flushable: false },
      ],
    ]) {
      const h = await openFileHarness(() => leaves);
      h.service.requestSync("test");
      await untilSettled(h);
      const f = h.adapter.files.get("a.md");
      expect(f && fromUtf8(f.bytes)).toBe("v1\n");
      expect(h.service.lastDeferred).toEqual(["a.md"]);
    }
  });

  it("open-file: typing that starts after the plan stops the write when the flush fails (executor re-check)", async () => {
    let calls = 0;
    const h = await openFileHarness(
      () => {
        calls++;
        // Clean when the plan is made; dirty by the time the
        // executor prepares the write, and the flush cannot settle
        // it (review M-1).
        return [{ path: "a.md", dirty: calls > 1, flushable: true }];
      },
      async () => false,
    );
    h.service.requestSync("test");
    await untilSettled(h);
    const f = h.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("v1\n");
    const remote = h.provider.peek("a.md");
    expect(remote && fromUtf8(remote.bytes)).toBe("v2 remote\n");
    // A refused flush is reported as deferred, not silently dropped
    // (review SEN-24, SEN-30).
    expect(h.service.lastDeferred).toEqual(["a.md"]);
  });

  it("open-file: a deferral is explained through noteDeferral (0.3.1)", async () => {
    // Plan level: the file sits in an unflushable view.
    const notes: [string, string][] = [];
    const h = await openFileHarness(
      () => [{ path: "a.md", dirty: true, flushable: false, viewType: "canvas" }],
      undefined,
      { noteDeferral: (p, r) => notes.push([p, r]) },
    );
    h.service.requestSync("test");
    await untilSettled(h);
    expect(h.service.lastDeferred).toEqual(["a.md"]);
    expect(notes).toEqual([["a.md", "view:canvas"]]);

    // Executor level: the flush was refused, with a recorded reason.
    const notes2: [string, string][] = [];
    const h2 = await openFileHarness(
      () => [{ path: "a.md", dirty: true, flushable: true }],
      async () => false,
      {
        noteDeferral: (p, r) => notes2.push([p, r]),
        flushBlockReason: () => "leafless-editor",
      },
    );
    h2.service.requestSync("test");
    await untilSettled(h2);
    expect(notes2).toEqual([["a.md", "leafless-editor"]]);
  });

  it("open-file: typing that resumes mid-download stops the write at the second check", async () => {
    // The first flush (before the transfer) settles; by the
    // pre-write check the user is typing again and the flush
    // cannot settle, so the write stops (review round 2, L-6).
    let flushes = 0;
    const h = await openFileHarness(
      () => [{ path: "a.md", dirty: true, flushable: true }],
      async () => {
        flushes++;
        return flushes === 1;
      },
    );
    h.service.requestSync("test");
    await untilSettled(h);
    const f = h.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("v1\n");
    // Two flushes in the first round (before the transfer, before
    // the write); replan rounds retry and flush again.
    expect(flushes).toBeGreaterThanOrEqual(2);
  });

  it("open-file: a flush that writes real edits turns a download into a merge (SEN-12/SEN-13)", async () => {
    // The view never fired editor-change, so the snapshot calls it
    // clean — but it holds typed text, and its save() writes that
    // text to disk. The flush runs before the disk comparison, so
    // the planned download stops, replans as a merge, and the typed
    // line survives alongside the remote edit.
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    const rev1 = parts.provider.seed("a.md", utf8("l1\nl2\nl3\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "l1\nl2\nl3\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {
        "a.md": {
          hash: await sha256Hex(utf8("l1\nl2\nl3\n")),
          size: 9,
          rev: rev1,
          cachedBody: utf8("l1\nl2\nl3\n"),
        },
      },
    });
    parts.provider.seed("a.md", utf8("L1\nl2\nl3\n"));
    const built = buildService(
      parts,
      undefined,
      undefined,
      () => [{ path: "a.md", dirty: false, flushable: true }],
      async () => {
        // The view's save: typed text lands on disk.
        parts.adapter.put("a.md", "l1\nl2\nl3\ntyped\n");
        return true;
      },
    );
    built.service.requestSync("test");
    await untilSettled(built);
    const f = parts.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("L1\nl2\nl3\ntyped\n");
  });

  it("open-file: a flush that writes real edits re-plans a merge around them (SEN-12)", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    const rev1 = parts.provider.seed("a.md", utf8("a\nb\nc\nd\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "A\nb\nc\nd\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {
        "a.md": {
          hash: await sha256Hex(utf8("a\nb\nc\nd\n")),
          size: 8,
          rev: rev1,
          cachedBody: utf8("a\nb\nc\nd\n"),
        },
      },
    });
    parts.provider.seed("a.md", utf8("a\nb\nC\nd\n"));
    const built = buildService(
      parts,
      undefined,
      undefined,
      () => [{ path: "a.md", dirty: true, flushable: true }],
      async () => {
        // The view's save appends the line the user typed.
        parts.adapter.put("a.md", "A\nb\nc\nd\ntyped\n");
        return true;
      },
    );
    built.service.requestSync("test");
    await untilSettled(built);
    const f = parts.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("A\nb\nC\nd\ntyped\n");
  });

  it("open-file: a flush that writes real edits keeps a file from remote deletion (SEN-12)", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    const revB = parts.provider.seed("b.md", utf8("b\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "v1\n");
    parts.adapter.put("b.md", "b\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {
        "a.md": { hash: await sha256Hex(utf8("v1\n")), size: 3, rev: "r1" },
        "b.md": { hash: await sha256Hex(utf8("b\n")), size: 2, rev: revB },
      },
    });
    const built = buildService(
      parts,
      undefined,
      undefined,
      () => [{ path: "a.md", dirty: true, flushable: true }],
      async () => {
        parts.adapter.put("a.md", "v1\ntyped\n");
        return true;
      },
    );
    built.service.requestSync("test");
    await untilSettled(built);
    const f = parts.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("v1\ntyped\n");
  });

  /** A merge fixture whose two sides edit different lines, so the
   *  merge itself succeeds (round 3: overlapping edits divert to
   *  resolveConflict and never reach the merge's buffer check). */
  async function mergeHarness(
    openFiles: () => OpenFileState[],
    flushOpenFile?: (path: string) => Promise<boolean>,
  ) {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    const rev1 = parts.provider.seed("a.md", utf8("a\nb\nc\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "A\nb\nc\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {
        "a.md": {
          hash: await sha256Hex(utf8("a\nb\nc\n")),
          size: 6,
          rev: rev1,
          cachedBody: utf8("a\nb\nc\n"),
        },
      },
    });
    parts.provider.seed("a.md", utf8("a\nb\nC\n"));
    const built = buildService(parts, undefined, undefined, openFiles, flushOpenFile);
    return { parts, built };
  }

  it("open-file: a merge runs after the open view is flushed", async () => {
    // Both sides moved since the base and the file is open with
    // unflushed edits: the view saves first, then the merge runs
    // against what landed on disk (discussion round 1).
    const world = { dirty: true };
    const { parts, built } = await mergeHarness(
      () => [{ path: "a.md", dirty: world.dirty, flushable: true }],
      async () => {
        world.dirty = false;
        return true;
      },
    );
    built.service.requestSync("test");
    await untilSettled(built);
    const f = parts.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("A\nb\nC\n");
    expect(built.service.lastDeferred).toEqual([]);
  });

  it("open-file: a merge is deferred while the open view cannot be flushed", async () => {
    const { parts, built } = await mergeHarness(() => [
      { path: "a.md", dirty: true, flushable: false },
    ]);
    built.service.requestSync("test");
    await untilSettled(built);
    const f = parts.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("A\nb\nc\n");
    expect(built.service.lastDeferred).toEqual(["a.md"]);
  });

  it("open-file: typing that starts after the plan stops a merge when the flush fails", async () => {
    let calls = 0;
    const { parts, built } = await mergeHarness(
      () => {
        calls++;
        return [{ path: "a.md", dirty: calls > 1, flushable: true }];
      },
      async () => false,
    );
    built.service.requestSync("test");
    await untilSettled(built);
    const f = parts.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("A\nb\nc\n");
  });

  it("open-file: the same merge writes the merged text while the view stays clean", async () => {
    const { parts, built } = await mergeHarness(() => [
      { path: "a.md", dirty: false, flushable: true },
    ]);
    built.service.requestSync("test");
    await untilSettled(built);
    const f = parts.adapter.files.get("a.md");
    expect(f && fromUtf8(f.bytes)).toBe("A\nb\nC\n");
    expect(built.service.lastDeferred).toEqual([]);
  });

  it("open-file: a remote deletion removes an open file after it is flushed", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    const revB = parts.provider.seed("b.md", utf8("b\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "v1\n");
    parts.adapter.put("b.md", "b\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {
        "a.md": { hash: await sha256Hex(utf8("v1\n")), size: 3, rev: "r1" },
        "b.md": { hash: await sha256Hex(utf8("b\n")), size: 2, rev: revB },
      },
    });
    const world = { dirty: true };
    const built = buildService(
      parts,
      undefined,
      undefined,
      () => [{ path: "a.md", dirty: world.dirty, flushable: true }],
      async () => {
        world.dirty = false;
        return true;
      },
    );
    built.service.requestSync("test");
    await untilSettled(built);
    expect(parts.adapter.files.has("a.md")).toBe(false);
  });

  it("open-file: typing that starts after the plan stops a remote deletion when the flush fails", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    const revB = parts.provider.seed("b.md", utf8("b\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "v1\n");
    parts.adapter.put("b.md", "b\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {
        "a.md": { hash: await sha256Hex(utf8("v1\n")), size: 3, rev: "r1" },
        "b.md": { hash: await sha256Hex(utf8("b\n")), size: 2, rev: revB },
      },
    });
    let calls = 0;
    const built = buildService(
      parts,
      undefined,
      undefined,
      () => {
        calls++;
        return [{ path: "a.md", dirty: calls > 1, flushable: true }];
      },
      async () => false,
    );
    built.service.requestSync("test");
    await untilSettled(built);
    expect(parts.adapter.files.has("a.md")).toBe(true);
  });

  it("open-file: a remote deletion is deferred while the open view cannot be flushed", async () => {
    const parts: SharedParts = {
      adapter: new FakeDataAdapter(),
      provider: new MemoryProvider(),
      baseStore: new MemoryBaseStore(),
    };
    // b.md stays present on all three sides so the remote is not
    // "empty" (which would halt as remote-missing instead of
    // planning a one-file deletion).
    const revB = parts.provider.seed("b.md", utf8("b\n"));
    parts.provider.seed(".vaultnest.json", utf8(markerJson("vault-A")));
    parts.adapter.put("a.md", "v1\n");
    parts.adapter.put("b.md", "b\n");
    await parts.baseStore.save({
      formatVersion: 1,
      vaultId: "vault-A",
      cursor: null,
      entries: {
        "a.md": { hash: await sha256Hex(utf8("v1\n")), size: 3, rev: "r1" },
        "b.md": { hash: await sha256Hex(utf8("b\n")), size: 2, rev: revB },
      },
    });
    const built = buildService(parts, undefined, undefined, () => [
      { path: "a.md", dirty: true, flushable: false },
    ]);
    built.service.requestSync("test");
    await untilSettled(built);
    expect(parts.adapter.files.has("a.md")).toBe(true);
    expect(built.service.lastDeferred).toEqual(["a.md"]);
  });
});
