import { describe, expect, it } from "vitest";
import { fromUtf8, sha256Hex, utf8 } from "../src/engine/hash";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { DEFAULT_SETTINGS, type VaultNestSettings } from "../src/app/settings";
import {
  SyncService,
  type SyncServiceEvents,
  type SyncStatus,
} from "../src/app/sync-service";
import { Logger } from "../src/log/log";
import { MemoryProvider } from "../src/providers/memory";
import { MemoryBaseStore } from "../src/state/store";
import { FakeDataAdapter, fakeApp } from "./fake-adapter";

interface Harness {
  service: SyncService;
  provider: MemoryProvider;
  adapter: FakeDataAdapter;
  baseStore: MemoryBaseStore;
  statuses: SyncStatus[];
  halts: string[];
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
): { service: SyncService; statuses: SyncStatus[]; halts: string[] } {
  const statuses: SyncStatus[] = [];
  const halts: string[] = [];
  let serviceRef: SyncService | null = null;
  const events: SyncServiceEvents = {
    onStatus: (status) => statuses.push(status),
    onMassDeletionConfirm: async () =>
      confirm && serviceRef ? confirm(serviceRef) : true,
    onHalt: (situation) => halts.push(situation.kind),
  };
  const merged: VaultNestSettings = { ...DEFAULT_SETTINGS, ...settings };
  const local = new ObsidianLocalAdapter(fakeApp(parts.adapter));
  local.caseInsensitiveFolders = parts.provider.capabilities.caseInsensitivePaths;
  const service = new SyncService({
    provider: parts.provider,
    local,
    baseStore: parts.baseStore,
    versions: { save: async () => {} },
    settings: () => merged,
    events,
    logger: new Logger(() => false),
    deviceName: "test-0000",
    openFilePaths: () => [],
  });
  serviceRef = service;
  return { service, statuses, halts };
}

function makeHarness(settings?: Partial<VaultNestSettings>): Harness {
  const parts: SharedParts = {
    adapter: new FakeDataAdapter(),
    provider: new MemoryProvider(),
    baseStore: new MemoryBaseStore(),
  };
  const { service, statuses, halts } = buildService(parts, settings);
  return { service, ...parts, statuses, halts };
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
    expect(marker && JSON.parse(fromUtf8(marker.bytes)).vaultId).toBe("vault-A");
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
