import { describe, expect, it } from "vitest";
import { utf8 } from "../src/engine/hash";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import {
  SyncService,
  type SyncServiceEvents,
} from "../src/app/sync-service";
import { Logger } from "../src/log/log";
import { MemoryProvider } from "../src/providers/memory";
import type { LayoutOutcome, RemoteEntry } from "../src/providers/provider";
import { MemoryBaseStore } from "../src/state/store";
import { FakeDataAdapter, fakeApp, testTimers } from "./fake-adapter";

// Regression tests for audit run-2 (confirmed, low): the pre-execution
// phases of runOnce — layout preparation, listing, the marker write,
// and triplet building — kept working after dispose(), so a disabled
// or reloaded plugin's detached run went on mutating the remote and
// downloading the vault. Each test parks the run inside one phase
// with a gate, disposes the service, then releases the gate and
// asserts nothing further happened.

class Deferred {
  readonly promise: Promise<void>;
  private resolveFn!: () => void;
  constructor() {
    this.promise = new Promise<void>((r) => {
      this.resolveFn = r;
    });
  }
  resolve(): void {
    this.resolveFn();
  }
}

class Gate {
  readonly entered = new Deferred();
  private readonly release = new Deferred();
  async pass(): Promise<void> {
    this.entered.resolve();
    await this.release.promise;
  }
  open(): void {
    this.release.resolve();
  }
}

class GatedProvider extends MemoryProvider {
  listAllCalls = 0;
  readonly downloads: string[] = [];
  layoutGate: Gate | null = null;
  listAllGate: Gate | null = null;
  downloadGate: { path: string; gate: Gate } | null = null;

  override async prepareLayout(): Promise<LayoutOutcome> {
    if (this.layoutGate) await this.layoutGate.pass();
    // Deliberately ignores shouldStop: the service's own disposed
    // check after prepareLayout is what must stop the run.
    return { status: "ready" };
  }

  override async listAll(): Promise<RemoteEntry[]> {
    this.listAllCalls += 1;
    if (this.listAllGate) await this.listAllGate.pass();
    return super.listAll();
  }

  override async download(path: string): Promise<{ bytes: Uint8Array; rev?: string }> {
    this.downloads.push(path);
    if (this.downloadGate && this.downloadGate.path === path) {
      await this.downloadGate.gate.pass();
    }
    return super.download(path);
  }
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

function makeService(
  provider: GatedProvider,
  baseStore: MemoryBaseStore,
  adapter: FakeDataAdapter,
): SyncService {
  const events: SyncServiceEvents = {
    onStatus: () => {},
    onMassDeletionConfirm: async () => true,
    onHalt: () => {},
  };
  const local = new ObsidianLocalAdapter(fakeApp(adapter));
  local.caseInsensitiveFolders = provider.capabilities.caseInsensitivePaths;
  return new SyncService({
    timers: testTimers,
    provider,
    local,
    baseStore,
    versions: { save: async () => {} },
    settings: () => ({ ...DEFAULT_SETTINGS }),
    events,
    logger: new Logger(() => false),
    deviceName: "test-0000",
    openFiles: () => [],
    flushOpenFile: async () => true,
  });
}

describe("dispose during the pre-execution phases (audit run-2)", () => {
  it("dispose during prepareLayout: the run stops before listing or writing anything", async () => {
    const provider = new GatedProvider();
    const adapter = new FakeDataAdapter();
    adapter.put("note.md", "hello\n");
    const service = makeService(provider, new MemoryBaseStore(), adapter);
    provider.layoutGate = new Gate();
    service.requestSync("test");
    await provider.layoutGate.entered.promise;
    service.dispose();
    provider.layoutGate.open();
    await service.whenIdle();
    expect(provider.listAllCalls).toBe(0);
    expect(provider.peek(".vaultnest.json")).toBeNull();
    expect(provider.peek("note.md")).toBeNull();
  });

  it("dispose during listAll: no marker write and no uploads afterwards", async () => {
    const provider = new GatedProvider();
    const adapter = new FakeDataAdapter();
    adapter.put("note.md", "hello\n");
    const service = makeService(provider, new MemoryBaseStore(), adapter);
    provider.listAllGate = new Gate();
    service.requestSync("test");
    await provider.listAllGate.entered.promise;
    service.dispose();
    provider.listAllGate.open();
    await service.whenIdle();
    expect(provider.peek(".vaultnest.json")).toBeNull();
    expect(provider.peek("note.md")).toBeNull();
  });

  it("dispose during triplet building: later remote files are not downloaded", async () => {
    const provider = new GatedProvider();
    const baseStore = new MemoryBaseStore();
    await baseStore.save({
      formatVersion: 1,
      vaultId: "vault-C",
      cursor: null,
      entries: {},
    });
    provider.seed(".vaultnest.json", utf8(markerJson("vault-C")));
    provider.seed("a.md", utf8("a remote\n"));
    provider.seed("b.md", utf8("b remote\n"));
    provider.seed("c.md", utf8("c remote\n"));
    const adapter = new FakeDataAdapter();
    const service = makeService(provider, baseStore, adapter);
    const gate = new Gate();
    provider.downloadGate = { path: "a.md", gate };
    service.requestSync("test");
    await gate.entered.promise;
    service.dispose();
    gate.open();
    await service.whenIdle();
    expect(provider.downloads.filter((p) => p.endsWith(".md"))).toEqual(["a.md"]);
    expect(adapter.files.has("a.md")).toBe(false);
    expect(adapter.files.has("b.md")).toBe(false);
  });
});
