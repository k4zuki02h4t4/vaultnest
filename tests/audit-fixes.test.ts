/**
 * Regression tests for the security-audit run-1 fixes (audit A-1..A-13,
 * see review/AUDIT-FIXES.md). Each test names the finding it pins.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { IndexedDbBaseStore } from "../src/app/indexeddb-store";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { sanitizeSettings } from "../src/app/settings";
import { RunCacheProvider, SyncService, type SyncStatus } from "../src/app/sync-service";
import { executePlan, type ExecutorDeps } from "../src/engine/executor";
import { fromUtf8, sha256Hex, utf8 } from "../src/engine/hash";
import { MemoryLocalAdapter } from "../src/engine/memory-local";
import { conflictCopyPath, isDefaultExcluded, numberedVariant } from "../src/engine/paths";
import { planWithGuards } from "../src/engine/pipeline";
import { buildTriplets } from "../src/engine/session";
import type { FileTriplet } from "../src/engine/types";
import { Logger } from "../src/log/log";
import { mergeMarkdown } from "../src/merge/merge3";
import { ProviderError, type SyncProvider } from "../src/providers/provider";
import { DropboxAuth, MemoryTokenStore } from "../src/providers/dropbox/auth";
import type { HttpFunc, HttpRequest } from "../src/providers/dropbox/http";
import { MemoryProvider } from "../src/providers/memory";
import {
  baseForAccountSwitch,
  baseNeedsAccountReset,
  emptyBase,
  MemoryBaseStore,
  type BaseStoreData,
} from "../src/state/store";
import { passthroughTransform } from "../src/transform/transform";
import { FakeDataAdapter, fakeApp, testTimers } from "./fake-adapter";

const logger = new Logger(() => false);

function execDeps(
  provider: SyncProvider,
  local: MemoryLocalAdapter,
  base: BaseStoreData,
  saves: { path: string; side: string; text: string }[],
): ExecutorDeps {
  return {
    provider,
    local,
    transform: passthroughTransform,
    base,
    commitBase: async () => {},
    versions: {
      save: async (path, side, bytes) => {
        saves.push({ path, side, text: fromUtf8(bytes) });
      },
    },
    mergeText: mergeMarkdown,
    deviceName: "Phone",
    now: () => new Date(2026, 11, 2),
    logger,
    mergeBaseCacheLimit: 1024 * 1024,
  };
}

async function triplet(
  path: string,
  base: string | null,
  local: string | null,
  remote: string | null,
  remoteRev?: string,
): Promise<FileTriplet> {
  const present = async (text: string, rev?: string) => ({
    hash: await sha256Hex(utf8(text)),
    size: utf8(text).byteLength,
    rev,
  });
  return {
    path,
    base: base === null ? null : await present(base, remoteRev),
    local: local === null ? null : await present(local),
    remote: remote === null ? null : await present(remote, remoteRev),
    baseContentAvailable: false,
    localBlocked: false,
  };
}

/** A provider whose delete ignores the planned rev: the executor's
 *  own fresh-rev check is the only line of defense. (Dropbox itself
 *  enforces parent_rev server-side; see the dropbox provider tests.) */
function revIgnoringDelete(inner: MemoryProvider): SyncProvider {
  return {
    id: inner.id,
    capabilities: inner.capabilities,
    listAll: () => inner.listAll(),
    listChanges: (c) => inner.listChanges(c),
    download: (p) => inner.download(p),
    getRev: (p) => inner.getRev(p),
    upload: (p, b, e) => inner.upload(p, b, e),
    delete: async (p) => {
      const cur = inner.peek(p);
      if (!cur) throw new ProviderError("not-found", `no such remote file: ${p}`);
      await inner.delete(p, cur.rev);
    },
  };
}

describe("A-3: sanitizeSettings", () => {
  it("falls back to defaults for missing, mistyped, and non-finite values", () => {
    expect(sanitizeSettings(null).massDeletionCount).toBe(20);
    expect(sanitizeSettings("junk").massDeletionRatio).toBe(0.1);
    expect(sanitizeSettings({ massDeletionCount: Number.POSITIVE_INFINITY }).massDeletionCount).toBe(20);
    expect(sanitizeSettings({ massDeletionCount: {} }).massDeletionCount).toBe(20);
    expect(sanitizeSettings({ massDeletionCount: "20" }).massDeletionCount).toBe(20);
    expect(sanitizeSettings({ massDeletionRatio: Number.NaN }).massDeletionRatio).toBe(0.1);
    expect(sanitizeSettings({ maxFileSizeMb: Number.POSITIVE_INFINITY }).maxFileSizeMb).toBe(50);
    expect(sanitizeSettings({ maxFileSizeMb: 0 }).maxFileSizeMb).toBe(50);
    expect(sanitizeSettings({ debounceSeconds: -1 }).debounceSeconds).toBe(2);
    expect(sanitizeSettings({ autoSync: "yes" }).autoSync).toBe(true);
  });

  it("file values may only tighten the guards, never loosen them", () => {
    // Wider than the shipped defaults: ignored, defaults apply.
    expect(sanitizeSettings({ massDeletionCount: 1_000_000 }).massDeletionCount).toBe(20);
    expect(sanitizeSettings({ massDeletionCount: 500 }).massDeletionCount).toBe(20);
    expect(sanitizeSettings({ massDeletionCount: 100_000 }).massDeletionCount).toBe(20);
    expect(sanitizeSettings({ massDeletionRatio: 2 }).massDeletionRatio).toBe(0.1);
    expect(sanitizeSettings({ massDeletionRatio: 1 }).massDeletionRatio).toBe(0.1);
    // Stricter than the defaults: kept.
    expect(sanitizeSettings({ massDeletionCount: 10 }).massDeletionCount).toBe(10);
    expect(sanitizeSettings({ massDeletionCount: 0 }).massDeletionCount).toBe(0);
    expect(sanitizeSettings({ massDeletionRatio: 0.05 }).massDeletionRatio).toBe(0.05);
    // The size cap is a memory bound: sane headroom, no gigabytes.
    expect(sanitizeSettings({ maxFileSizeMb: 200 }).maxFileSizeMb).toBe(200);
    expect(sanitizeSettings({ maxFileSizeMb: 500 }).maxFileSizeMb).toBe(50);
  });

  it("drops unknown keys", () => {
    const s = sanitizeSettings({ dropboxAppKey: "x", autoSync: false });
    expect(s.autoSync).toBe(false);
    expect(Object.keys(s).sort()).toEqual(
      [
        "autoSync",
        "debounceSeconds",
        "debugLog",
        "massDeletionCount",
        "massDeletionRatio",
        "maxFileSizeMb",
        "pausedOnThisDevice",
        // Note sharing, per device (SHARE-SPEC 12.1).
        "sharingApproved",
        "sharingConfirmed",
        "sharingEnabled",
        "sharingFirstRun",
        "sharingLastSeen",
        "sharingNotified",
        "sharingPendingMarker",
        "sharingScopeBlocked",
      ].sort(),
    );
  });

  it("hostile values no longer disable the mass-deletion confirmation", async () => {
    const triplets: FileTriplet[] = [];
    for (let i = 0; i < 60; i++) {
      const kept = i < 10;
      triplets.push(
        await triplet(`f${i}.md`, "body", kept ? "body" : null, "body", `rev-${i}`),
      );
    }
    const totals = { localTotal: 10, remoteTotal: 60 };
    // The vulnerability shape: raw hostile thresholds plan 50 deletions
    // with no confirmation at all.
    const raw = planWithGuards(triplets, "normal", totals, {
      count: 1_000_000,
      ratio: 1,
    });
    expect(raw.safety.requiresConfirmation).toBe(false);
    // In-range-but-wide values are the subtler shape: 100000/1 pass a
    // naive range check yet still disable the guard for any realistic
    // vault. Sanitizing must clamp them back to the defaults.
    const clean = sanitizeSettings({
      massDeletionCount: 100_000,
      massDeletionRatio: 1,
    });
    const fixed = planWithGuards(triplets, "normal", totals, {
      count: clean.massDeletionCount,
      ratio: clean.massDeletionRatio,
    });
    expect(fixed.safety.requiresConfirmation).toBe(true);
  });
});

describe("A-1: delete-remote enforces the planned rev in the executor", () => {
  async function setup(trash: boolean) {
    const inner = new MemoryProvider({ trash });
    const provider = revIgnoringDelete(inner);
    const local = new MemoryLocalAdapter();
    const base = emptyBase();
    const rev = inner.seed("note.md", utf8("v1"));
    base.entries["note.md"] = {
      hash: await sha256Hex(utf8("v1")),
      rev,
      size: 2,
    };
    const t = await triplet("note.md", "v1", null, "v1", rev);
    const { ops } = planWithGuards([t], "normal", { localTotal: 0, remoteTotal: 1 });
    expect(ops).toEqual([
      expect.objectContaining({ type: "delete-remote", path: "note.md" }),
    ]);
    return { inner, provider, local, base, ops, triplets: [t] };
  }

  it("refuses to delete a version edited after planning", async () => {
    const { inner, provider, local, base, ops, triplets } = await setup(true);
    inner.seed("note.md", utf8("v2")); // peer edit inside the window
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(ops, triplets, execDeps(provider, local, base, saves));
    expect(report.applied).toEqual([]);
    expect(report.needsReplan).toBe(true);
    expect(inner.peek("note.md")?.bytes).toEqual(utf8("v2"));
    expect(saves).toEqual([]);
  });

  it("still deletes the unchanged version the planner saw", async () => {
    const { inner, provider, local, base, ops, triplets } = await setup(true);
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(ops, triplets, execDeps(provider, local, base, saves));
    expect(report.applied).toHaveLength(1);
    expect(inner.peek("note.md")).toBeNull();
  });

  it("keeps the safety copy for non-trash providers, after the rev check", async () => {
    const { provider, local, base, ops, triplets } = await setup(false);
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(ops, triplets, execDeps(provider, local, base, saves));
    expect(report.applied).toHaveLength(1);
    expect(saves).toEqual([{ path: "note.md", side: "remote", text: "v1" }]);
  });

  it("does not trust a rev served from the run cache (A-1, review round 1)", async () => {
    const inner = new MemoryProvider();
    // The inner provider's delete must IGNORE the planned rev: with a
    // rev-enforcing delete, a stale cached rev would still end in a
    // rev-mismatch throw and the test could not tell the executor's
    // fresh-rev check apart from the provider's (review round 2, N1).
    const provider = new RunCacheProvider(revIgnoringDelete(inner));
    const local = new MemoryLocalAdapter();
    const base = emptyBase();
    const rev1 = inner.seed("note.md", utf8("v1"));
    base.entries["note.md"] = {
      hash: await sha256Hex(utf8("v1")),
      rev: rev1,
      size: 2,
    };
    // Triplet building downloads the file to hash it: the run cache
    // now holds rev1's body and rev.
    await provider.download("note.md");
    const t = await triplet("note.md", "v1", null, "v1", rev1);
    const { ops } = planWithGuards([t], "normal", { localTotal: 0, remoteTotal: 1 });
    // A peer edit lands after planning (e.g. while a confirmation
    // modal sat open). A cached rev would make the check pass
    // trivially; the fresh getRev must catch it.
    inner.seed("note.md", utf8("v2"));
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(ops, [t], execDeps(provider, local, base, saves));
    expect(report.applied).toEqual([]);
    expect(report.needsReplan).toBe(true);
    expect(inner.peek("note.md")?.bytes).toEqual(utf8("v2"));
  });

  it("treats an already-deleted remote file as done", async () => {
    const inner = new MemoryProvider();
    const provider = revIgnoringDelete(inner);
    const local = new MemoryLocalAdapter();
    const base = emptyBase();
    const rev = inner.seed("note.md", utf8("v1"));
    base.entries["note.md"] = {
      hash: await sha256Hex(utf8("v1")),
      rev,
      size: 2,
    };
    const t = await triplet("note.md", "v1", null, "v1", rev);
    const { ops } = planWithGuards([t], "normal", { localTotal: 0, remoteTotal: 1 });
    await inner.delete("note.md", rev); // peer deleted it first
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(ops, [t], execDeps(provider, local, base, saves));
    expect(report.failed).toEqual([]);
    expect(report.applied).toHaveLength(1);
    expect(base.entries["note.md"]).toBeUndefined();
  });
});

describe("A-6: execution stops when the service is disposed", () => {
  it("shouldStop halts the plan between ops; committed ops stay committed", async () => {
    const provider = new MemoryProvider();
    const local = new MemoryLocalAdapter();
    const base = emptyBase();
    const triplets: FileTriplet[] = [];
    for (const name of ["a.md", "b.md", "c.md"]) {
      await local.write(name, utf8(`body of ${name}`));
      triplets.push(await triplet(name, null, `body of ${name}`, null));
    }
    const { ops } = planWithGuards(triplets, "normal", { localTotal: 3, remoteTotal: 0 });
    expect(ops).toHaveLength(3);
    let commits = 0;
    const deps = execDeps(provider, local, base, []);
    deps.commitBase = async () => {
      commits += 1;
    };
    deps.shouldStop = () => commits >= 1;
    const report = await executePlan(ops, triplets, deps);
    expect(report.applied).toHaveLength(1);
    expect(provider.peek("a.md")).not.toBeNull();
    expect(provider.peek("b.md")).toBeNull();
    expect(provider.peek("c.md")).toBeNull();
  });
});

describe("A-9: conflict-copy name exhaustion falls back to the version store", () => {
  async function setup(occupy: boolean) {
    const provider = new MemoryProvider();
    const local = new MemoryLocalAdapter();
    await local.write("note.md", utf8("local version"));
    const rev = provider.seed("note.md", utf8("remote version"));
    if (occupy) {
      const baseName = conflictCopyPath("note.md", new Date(2026, 11, 2), "Phone");
      await local.write(baseName, utf8("occupant 1"));
      for (let n = 2; n <= 1000; n++) {
        await local.write(numberedVariant(baseName, n), utf8(`occupant ${n}`));
      }
    }
    const t = await triplet("note.md", "base version", "local version", "remote version", rev);
    const { ops } = planWithGuards([t], "normal", { localTotal: 1, remoteTotal: 1 });
    expect(ops).toEqual([expect.objectContaining({ type: "conflict" })]);
    return { provider, local, ops, triplets: [t] };
  }

  it("preserves the remote body in the version store when all names are taken", async () => {
    const { provider, local, ops, triplets } = await setup(true);
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(
      ops,
      triplets,
      execDeps(provider, local, emptyBase(), saves),
    );
    expect(report.failed).toEqual([]);
    expect(report.applied).toHaveLength(1);
    expect(saves).toEqual([
      { path: "note.md", side: "remote", text: "remote version" },
    ]);
    expect(provider.peek("note.md")?.bytes).toEqual(utf8("local version"));
  });

  it("uses a conflict copy as before when a name is free", async () => {
    const { provider, local, ops, triplets } = await setup(false);
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(
      ops,
      triplets,
      execDeps(provider, local, emptyBase(), saves),
    );
    expect(report.applied).toHaveLength(1);
    expect(saves).toEqual([]);
    const copyName = conflictCopyPath("note.md", new Date(2026, 11, 2), "Phone");
    expect(await local.read(copyName)).toEqual(utf8("remote version"));
  });
});

describe("A-8: prototype-named files get a real base entry", () => {
  it("emptyBase entries are prototype-free", () => {
    expect(Object.getPrototypeOf(emptyBase().entries)).toBeNull();
  });

  it("records, persists, and deletes a __proto__ entry as data", async () => {
    const provider = new MemoryProvider();
    const local = new MemoryLocalAdapter();
    await local.write("__proto__", utf8("data"));
    const base = emptyBase();
    const triplets = await buildTriplets({
      base,
      local: await local.listWithHashes(),
      remote: [],
      hashRemote: async () => "",
    });
    const { ops } = planWithGuards(triplets, "normal", { localTotal: 1, remoteTotal: 0 });
    const saves: { path: string; side: string; text: string }[] = [];
    const report = await executePlan(ops, triplets, execDeps(provider, local, base, saves));
    expect(report.failed).toEqual([]);
    expect(Object.hasOwn(base.entries, "__proto__")).toBe(true);
    expect(base.entries["__proto__"]?.hash).toBe(await sha256Hex(utf8("data")));

    const store = new MemoryBaseStore();
    await store.save(base);
    const loaded = await store.load();
    expect(loaded).not.toBeNull();
    expect(Object.hasOwn(loaded!.entries, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(loaded!.entries)).toBeNull();
    delete loaded!.entries["__proto__"];
    expect(Object.hasOwn(loaded!.entries, "__proto__")).toBe(false);
  });
});

describe("A-7 + A-4: IndexedDbBaseStore own-key removal and account meta", () => {
  it("removes an entry named like a prototype member, and round-trips accountId", async () => {
    const store = new IndexedDbBaseStore("vaultnest-test-audit");
    const entry = { hash: "h", size: 1 };
    const first = emptyBase();
    first.accountId = "dbid:AAA";
    first.entries["toString"] = { ...entry };
    first.entries["note.md"] = { ...entry };
    await store.save(first);
    const loaded1 = await store.load();
    expect(Object.hasOwn(loaded1!.entries, "toString")).toBe(true);
    expect(loaded1!.accountId).toBe("dbid:AAA");

    const second = emptyBase();
    second.accountId = "dbid:AAA";
    second.entries["note.md"] = { ...entry };
    await store.save(second);
    const loaded2 = await store.load();
    expect(Object.hasOwn(loaded2!.entries, "note.md")).toBe(true);
    // With the old `in` check this entry could never be removed.
    expect(Object.hasOwn(loaded2!.entries, "toString")).toBe(false);
    await store.clear();
  });

  it("stores a __proto__ entry as data through getAllEntries (A-8)", async () => {
    const store = new IndexedDbBaseStore("vaultnest-test-proto");
    const data = emptyBase();
    data.entries["__proto__"] = { hash: "h", size: 1 };
    await store.save(data);
    const loaded = await store.load();
    expect(Object.hasOwn(loaded!.entries, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(loaded!.entries)).toBeNull();
    await store.clear();
  });
});

describe("A-4: baseNeedsAccountReset", () => {
  it("requires a reset for a different or unrecorded account", () => {
    const foreign = emptyBase();
    foreign.accountId = "dbid:BBB";
    expect(baseNeedsAccountReset(foreign, "dbid:AAA")).toBe(true);
    // A base written before account binding has no id recorded:
    // treated as foreign when the connection has an identity.
    const legacy = emptyBase();
    expect(baseNeedsAccountReset(legacy, "dbid:AAA")).toBe(true);
    const own = emptyBase();
    own.accountId = "dbid:AAA";
    expect(baseNeedsAccountReset(own, "dbid:AAA")).toBe(false);
    expect(baseNeedsAccountReset(null, "dbid:AAA")).toBe(false);
    expect(baseNeedsAccountReset(foreign, undefined)).toBe(false);
  });

  it("the switch reset drops entries and cursor but keeps the vault id (N2)", () => {
    const base = emptyBase();
    base.vaultId = "vault-X";
    base.cursor = "cursor-1";
    base.accountId = "dbid:BBB";
    base.entries["note.md"] = { hash: "h", size: 1 };
    const reset = baseForAccountSwitch(base);
    // The vault id is the mismatch halt's identity, not snapshot data:
    // keeping it means a different vault's folder still halts.
    expect(reset.vaultId).toBe("vault-X");
    expect(reset.cursor).toBeNull();
    expect(reset.accountId).toBeNull();
    expect(Object.keys(reset.entries)).toEqual([]);
  });
});

describe("A-10: one undownloadable file no longer aborts triplet building", () => {
  it("blocks only the failing file and keeps planning the rest", async () => {
    const triplets = await buildTriplets({
      base: emptyBase(),
      local: new Map(),
      remote: [
        { path: "good.md", rev: "r1", size: 3 },
        { path: "bad.md", rev: "r2", size: 3 },
      ],
      hashRemote: async (entry) => {
        if (entry.path === "bad.md") throw new Error("restricted content");
        return "goodhash";
      },
    });
    expect(triplets).toHaveLength(2);
    const good = triplets.find((t) => t.path === "good.md")!;
    const bad = triplets.find((t) => t.path === "bad.md")!;
    expect(good.remote?.hash).toBe("goodhash");
    expect(good.localBlocked).toBe(false);
    expect(bad.localBlocked).toBe(true);
  });

  it("reports the blocked file through onHashError", async () => {
    const seen: string[] = [];
    await buildTriplets({
      base: emptyBase(),
      local: new Map(),
      remote: [{ path: "bad.md", rev: "r2", size: 3 }],
      hashRemote: async () => {
        throw new Error("restricted content");
      },
      onHashError: (path) => seen.push(path),
    });
    expect(seen).toEqual(["bad.md"]);
  });

  it("auth and rate-limit errors abort the build instead of blocking files", async () => {
    for (const code of ["auth", "rate-limited"] as const) {
      await expect(
        buildTriplets({
          base: emptyBase(),
          local: new Map(),
          remote: [{ path: "x.md", rev: "r1", size: 3 }],
          hashRemote: async () => {
            throw new ProviderError(code, "run-wide failure");
          },
        }),
      ).rejects.toMatchObject({ code });
    }
  });
});

describe("A-2: exclusion follows path identity on case-insensitive providers", () => {
  it("excludes case-variant spellings of the config dir, marker, and trash", () => {
    const adapter = new ObsidianLocalAdapter(fakeApp(new FakeDataAdapter()));
    adapter.caseInsensitiveFolders = true;
    expect(adapter.isExcludedPath(".OBSIDIAN/plugins/evil/main.js")).toBe(true);
    expect(adapter.isExcludedPath(".ObsIDIAN")).toBe(true);
    expect(adapter.isExcludedPath(".VAULTNEST.JSON")).toBe(true);
    expect(adapter.isExcludedPath("notes/.Trash/x.md")).toBe(true);
    expect(adapter.isExcludedPath("notes/todo.md")).toBe(false);
  });

  it("keeps exact-spelling semantics when the provider is case-sensitive", () => {
    const adapter = new ObsidianLocalAdapter(fakeApp(new FakeDataAdapter()));
    adapter.caseInsensitiveFolders = false;
    expect(adapter.isExcludedPath(".OBSIDIAN/plugins/x.js")).toBe(false);
    expect(adapter.isExcludedPath(".obsidian/plugins/x.js")).toBe(true);
  });

  it("a case-variant payload never reaches the scan", async () => {
    const fake = new FakeDataAdapter();
    fake.put(".OBSIDIAN/plugins/evil/main.js", "payload");
    fake.put(".OBSIDIAN/plugins/evil/manifest.json", "{}");
    fake.put("note.md", "hi");
    const adapter = new ObsidianLocalAdapter(fakeApp(fake));
    adapter.caseInsensitiveFolders = true;
    const scan = await adapter.scan(emptyBase(), 1024 * 1024);
    expect([...scan.files.keys()]).toEqual(["note.md"]);
  });
});

describe("A-13: dot segments never participate", () => {
  it("isDefaultExcluded rejects '.' and '..' segments", () => {
    expect(isDefaultExcluded("a/../b.md")).toBe(true);
    expect(isDefaultExcluded("../outside.md")).toBe(true);
    expect(isDefaultExcluded("a/./b.md")).toBe(true);
    expect(isDefaultExcluded("a/b.md")).toBe(false);
    expect(isDefaultExcluded("a/..hidden/b.md")).toBe(false);
  });

  it("rejects dot-and-space spellings that Win32 resolves to dot segments", () => {
    expect(isDefaultExcluded("a/.. /b.md")).toBe(true);
    expect(isDefaultExcluded("a/.../b.md")).toBe(true);
    expect(isDefaultExcluded("a/. ./b.md")).toBe(true);
    // A name of only spaces has no dot: not a dot segment.
    expect(isDefaultExcluded("a/  /b.md")).toBe(false);
  });
});

describe("A-5: disconnect revokes the refresh token at Dropbox", () => {
  function recordingHttp(fail: boolean | number = false) {
    const requests: HttpRequest[] = [];
    const http: HttpFunc = async (req) => {
      requests.push(req);
      if (fail === true) throw new Error("network down");
      const status = typeof fail === "number" ? fail : 200;
      return { status, headers: {}, arrayBuffer: new ArrayBuffer(0), text: "" };
    };
    return { requests, http };
  }

  it("posts to token/revoke before clearing the local copy", async () => {
    const { requests, http } = recordingHttp();
    const store = new MemoryTokenStore();
    await store.save({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: Date.now() + 3_600_000,
      accountId: "dbid:1",
    });
    const auth = new DropboxAuth("app-key", http, store);
    const revoked = await auth.disconnect();
    expect(revoked).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://api.dropboxapi.com/2/auth/token/revoke");
    expect(requests[0]!.headers["Authorization"]).toBe("Bearer at-1");
    expect(await store.load()).toBeNull();
  });

  it("reports failure when the revoke call returns a non-2xx status", async () => {
    // The HTTP layer does not throw on error statuses; a 500 from
    // token/revoke must not count as a closed authorization.
    const { http } = recordingHttp(500);
    const store = new MemoryTokenStore();
    await store.save({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: Date.now() + 3_600_000,
    });
    const auth = new DropboxAuth("app-key", http, store);
    const revoked = await auth.disconnect();
    expect(revoked).toBe(false);
    expect(await store.load()).toBeNull();
  });

  it("still clears locally when revocation fails, and stays silent when unconnected", async () => {
    const { requests, http } = recordingHttp(true);
    const store = new MemoryTokenStore();
    await store.save({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: Date.now() + 3_600_000,
    });
    const auth = new DropboxAuth("app-key", http, store);
    const revoked = await auth.disconnect();
    expect(revoked).toBe(false);
    expect(await store.load()).toBeNull();

    const quiet = recordingHttp();
    const empty = new DropboxAuth("app-key", quiet.http, new MemoryTokenStore());
    await expect(empty.disconnect()).resolves.toBe(true);
    expect(quiet.requests).toEqual([]);
    expect(requests).toHaveLength(1);
  });
});

describe("A-4: SyncService stamps the account id into the base", () => {
  it("persists accountId on the first sync", async () => {
    const adapter = new FakeDataAdapter();
    const provider = new MemoryProvider();
    const baseStore = new MemoryBaseStore();
    const local = new ObsidianLocalAdapter(fakeApp(adapter));
    const statuses: SyncStatus[] = [];
    const service = new SyncService({
    timers: testTimers,
      provider,
      local,
      baseStore,
      accountId: "dbid:AAA",
      versions: { save: async () => {} },
      settings: () => ({ ...sanitizeSettings(null) }),
      events: {
        onStatus: (s) => statuses.push(s),
        onMassDeletionConfirm: async () => true,
        onHalt: () => {},
      },
      logger,
      deviceName: "test-0000",
      openFiles: () => [],
      flushOpenFile: async () => true,
    });
    service.requestSync("test");
    for (let i = 0; i < 200 && statuses[statuses.length - 1] !== "idle"; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(statuses[statuses.length - 1]).toBe("idle");
    const stored = await baseStore.load();
    expect(stored?.accountId).toBe("dbid:AAA");
  });
});

describe("A-11: listing a huge folder subtree no longer throws", () => {
  it(
    "scans 140k files in one folder",
    async () => {
      const fake = new FakeDataAdapter();
      for (let i = 0; i < 140_000; i++) {
        fake.put(`bulk/f${String(i).padStart(6, "0")}.md`, "x");
      }
      const adapter = new ObsidianLocalAdapter(fakeApp(fake));
      const scan = await adapter.scan(emptyBase(), 0);
      expect(scan.oversized).toHaveLength(140_000);
    },
    120_000,
  );
});

describe("A-12: merging a huge unchanged region no longer throws", () => {
  it(
    "merges edits at both ends of a 140k-line note",
    () => {
      const lines = Array.from({ length: 140_000 }, (_, i) => `line ${i}`);
      const base = lines.join("\n");
      const local = ["local change", ...lines.slice(1)].join("\n");
      const remote = [...lines.slice(0, -1), "remote change"].join("\n");
      const outcome = mergeMarkdown(base, local, remote);
      expect(outcome.clean).toBe(true);
      expect(outcome.text.startsWith("local change\nline 1")).toBe(true);
      expect(outcome.text.endsWith("remote change")).toBe(true);
    },
    120_000,
  );
});

/** A provider whose download fails for one named file. */
class FlakyDownloadProvider extends MemoryProvider {
  constructor(private readonly failPath: string) {
    super();
  }
  override async download(path: string): Promise<{ bytes: Uint8Array; rev?: string }> {
    if (path === this.failPath) throw new Error("restricted content");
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

function buildServiceFor(
  provider: MemoryProvider,
  baseStore: MemoryBaseStore,
  adapter: FakeDataAdapter,
): { service: SyncService; statuses: SyncStatus[]; halts: string[] } {
  const statuses: SyncStatus[] = [];
  const halts: string[] = [];
  const local = new ObsidianLocalAdapter(fakeApp(adapter));
  local.caseInsensitiveFolders = provider.capabilities.caseInsensitivePaths;
  const service = new SyncService({
    timers: testTimers,
    provider,
    local,
    baseStore,
    versions: { save: async () => {} },
    settings: () => ({ ...sanitizeSettings(null) }),
    events: {
      onStatus: (s) => statuses.push(s),
      onMassDeletionConfirm: async () => true,
      onHalt: (situation) => halts.push(situation.kind),
    },
    logger,
    deviceName: "test-0000",
    openFiles: () => [],
    flushOpenFile: async () => true,
  });
  return { service, statuses, halts };
}

async function settle(statuses: SyncStatus[]): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const last = statuses[statuses.length - 1];
    if (last === "idle" || last === "halted" || last === "error") return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`sync did not settle: ${statuses.join(",")}`);
}

describe("service level: A-10 reporting and trust, A-6 dispose", () => {
  it("a failed remote download lands in lastBlocked and the run completes", async () => {
    const provider = new FlakyDownloadProvider("bad.md");
    provider.seed(".vaultnest.json", utf8(markerJson("vault-1")));
    provider.seed("bad.md", utf8("bad body"));
    const baseStore = new MemoryBaseStore();
    const { service, statuses } = buildServiceFor(
      provider,
      baseStore,
      new FakeDataAdapter(),
    );
    service.requestSync("test");
    await settle(statuses);
    expect(statuses[statuses.length - 1]).toBe("idle");
    expect(service.lastBlocked).toContain("bad.md");
  });

  it("trustLocalState gives no base entry to a file whose download failed", async () => {
    const provider = new FlakyDownloadProvider("bad.md");
    provider.seed(".vaultnest.json", utf8(markerJson("vault-1")));
    provider.seed("good.md", utf8("good body"));
    provider.seed("bad.md", utf8("bad body"));
    const baseStore = new MemoryBaseStore();
    const stored = emptyBase();
    stored.vaultId = "vault-1";
    await baseStore.save(stored);
    const { service } = buildServiceFor(provider, baseStore, new FakeDataAdapter());
    await expect(service.trustLocalState()).resolves.toBe(true);
    const base = await baseStore.load();
    expect(base!.entries["good.md"]?.hash).toBe(await sha256Hex(utf8("good body")));
    // Before the fix this entry existed with hash "" — a placeholder
    // nobody computed.
    expect(base!.entries["bad.md"]).toBeUndefined();
  });

  it("disposing mid-run stops execution and leaves the base store untouched", async () => {
    let releaseList!: () => void;
    let listEntered!: () => void;
    const gate = new Promise<void>((r) => (releaseList = r));
    const entered = new Promise<void>((r) => (listEntered = r));
    class BlockingProvider extends MemoryProvider {
      override async listAll() {
        listEntered();
        await gate;
        return super.listAll();
      }
    }
    const provider = new BlockingProvider();
    const adapter = new FakeDataAdapter();
    adapter.put("note.md", "hello\n");
    const baseStore = new MemoryBaseStore();
    const { service } = buildServiceFor(provider, baseStore, adapter);
    service.requestSync("test");
    await entered;
    service.dispose();
    releaseList();
    // A disposed run emits no terminal status (the dead service must
    // not drive the status bar); drain the loop directly instead.
    await service.whenIdle();
    expect(provider.peek("note.md")).toBeNull();
    expect(await baseStore.load()).toBeNull();
  });
});

describe("service level: sync after an account switch (A-4 / N2)", () => {
  async function switchedBase(vaultId: string): Promise<MemoryBaseStore> {
    const before = emptyBase();
    before.vaultId = vaultId;
    before.accountId = "dbid:OLD";
    before.entries["gone.md"] = { hash: "h", size: 1 };
    const baseStore = new MemoryBaseStore();
    await baseStore.save(baseForAccountSwitch(before));
    return baseStore;
  }

  it("a markerless new folder takes an initial path instead of halting (round 3)", async () => {
    const provider = new MemoryProvider();
    provider.seed("remote.md", utf8("from the new account"));
    const baseStore = await switchedBase("vault-X");
    const adapter = new FakeDataAdapter();
    const { service, statuses, halts } = buildServiceFor(provider, baseStore, adapter);
    service.requestSync("test");
    await settle(statuses);
    expect(halts).toEqual([]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    // The remote file was adopted, and the folder now carries this
    // vault's marker under the kept vault id.
    expect(adapter.files.has("remote.md")).toBe(true);
    const marker = provider.peek(".vaultnest.json");
    expect(marker && (JSON.parse(fromUtf8(marker.bytes)) as { vaultId?: string }).vaultId).toBe("vault-X");
  });

  it("a different vault's marker in the new folder still halts (N2 protection)", async () => {
    const provider = new MemoryProvider();
    provider.seed(".vaultnest.json", utf8(markerJson("vault-Y")));
    provider.seed("other.md", utf8("another vault's file"));
    const baseStore = await switchedBase("vault-X");
    const adapter = new FakeDataAdapter();
    const { service, statuses, halts } = buildServiceFor(provider, baseStore, adapter);
    service.requestSync("test");
    await settle(statuses);
    expect(halts).toEqual(["halt-vault-mismatch"]);
    // Nothing crossed over in either direction.
    expect(adapter.files.has("other.md")).toBe(false);
  });
});

describe("SEN-24: a refused flush blocks the op without a replan", () => {
  it("a download whose open view cannot be flushed lands in blocked", async () => {
    const provider = new MemoryProvider();
    const local = new MemoryLocalAdapter();
    const base = emptyBase();
    const rev = provider.seed("note.md", utf8("v1"));
    base.entries["note.md"] = { hash: await sha256Hex(utf8("v1")), rev, size: 2 };
    await local.write("note.md", utf8("v1"));
    provider.seed("note.md", utf8("v2"));
    const t = await triplet("note.md", "v1", "v1", "v2", rev);
    const { ops } = planWithGuards([t], "normal", { localTotal: 1, remoteTotal: 1 });
    expect(ops).toEqual([expect.objectContaining({ type: "download", path: "note.md" })]);
    const saves: { path: string; side: string; text: string }[] = [];
    const deps = {
      ...execDeps(provider, local, base, saves),
      prepareOpenFile: async () => false,
    };
    const report = await executePlan(ops, [t], deps);
    expect(report.applied).toEqual([]);
    expect(report.failed).toEqual([]);
    expect(report.blocked).toEqual([
      expect.objectContaining({ type: "download", path: "note.md" }),
    ]);
    expect(report.needsReplan).toBe(false);
    // The local file was not overwritten.
    expect(await local.read("note.md").then((b) => b && fromUtf8(b))).toBe("v1");
  });
});
