/**
 * Regression tests for the security-audit run-4 Group A fixes
 * (see review/AUDIT4-FIXES.md). Each test names the item it pins.
 */
import "fake-indexeddb/auto";
import { runInNewContext } from "node:vm";
import type { App } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDbBaseStore, isBaseEntry, isBaseMeta } from "../src/app/indexeddb-store";
import { ObsidianLocalAdapter } from "../src/app/obsidian-local";
import { SecretStorageTokenStore } from "../src/app/secret-token-store";
import { SyncService } from "../src/app/sync-service";
import { JOURNAL_LIMIT, RenameJournal } from "../src/engine/move";
import { isDefaultExcluded, stripTrailingDotSpace } from "../src/engine/paths";
import { DeleteWitnessLog, MemoryWitnessPersistence } from "../src/engine/witness";
import {
  DropboxAuth,
  MemoryTokenStore,
  tokenResponseIsForeign,
  type TokenSet,
} from "../src/providers/dropbox/auth";
import { apiArgHeader, DropboxProvider, ensureOk } from "../src/providers/dropbox/dropbox";
import type { HttpFunc, HttpRequest, HttpResponse } from "../src/providers/dropbox/http";
import { DropboxShareLinks } from "../src/providers/dropbox/sharing";
import { clampRetryMs, ProviderError } from "../src/providers/provider";
import { isValidTriggerKey } from "../src/share/props";
import { accountBoundStateNeedsReset, emptyBase } from "../src/state/store";
import { FakeDataAdapter, fakeApp } from "./fake-adapter";

function res(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, headers, arrayBuffer: new TextEncoder().encode(text).buffer, text };
}

function retryMsOf(headers: Record<string, string>): number | undefined {
  try {
    ensureOk(res(429, "", headers), "files/list_folder");
  } catch (err) {
    return (err as ProviderError).retryAfterMs;
  }
  return undefined;
}

describe("A1: Retry-After is clamped to [1 s, 1 h]", () => {
  it("a normal delta-seconds value passes through", () => {
    expect(retryMsOf({ "Retry-After": "30" })).toBe(30_000);
  });

  it("an HTTP-date value (NaN) falls back to the minimum, not 0/NaN", () => {
    expect(retryMsOf({ "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" })).toBe(1000);
  });

  it("an absurdly large value is capped at one hour", () => {
    expect(retryMsOf({ "retry-after": "99999999999" })).toBe(3_600_000);
    expect(retryMsOf({ "retry-after": "Infinity" })).toBe(1000);
  });

  it("garbage, zero, negative and a missing header all give at least 1 s", () => {
    expect(retryMsOf({ "retry-after": "soon" })).toBe(1000);
    expect(retryMsOf({ "retry-after": "0" })).toBe(1000);
    expect(retryMsOf({ "retry-after": "-5" })).toBe(1000);
    expect(retryMsOf({})).toBe(1000);
  });

  it("the token endpoint (postToken) clamps the same way", async () => {
    for (const [header, expected] of [
      ["Fri, 31 Dec 1999 23:59:59 GMT", 1000],
      ["99999999999", 3_600_000],
      ["abc", 1000],
      ["7", 7000],
    ] as const) {
      const auth = new DropboxAuth("k", async () => res(429, "", { "Retry-After": header }), new MemoryTokenStore());
      await expect(auth.exchangeCode("c", "v")).rejects.toMatchObject({
        code: "rate-limited",
        retryAfterMs: expected,
      });
    }
  });

  it("clampRetryMs bounds every input, including NaN", () => {
    expect(clampRetryMs(Number.NaN)).toBe(1000);
    expect(clampRetryMs(0)).toBe(1000);
    expect(clampRetryMs(2 ** 40)).toBe(3_600_000);
    expect(clampRetryMs(45_000)).toBe(45_000);
  });

  describe("scheduleShareRetry", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function delayScheduledFor(retryAfterMs: number): number | undefined {
      const calls: number[] = [];
      vi.stubGlobal("window", {
        setTimeout: (_fn: () => void, ms: number) => {
          calls.push(ms);
          return 1;
        },
        clearTimeout: () => undefined,
      });
      const svc = Object.create(SyncService.prototype) as Record<string, unknown>;
      svc["deps"] = { settings: () => ({ autoSync: true }) };
      svc["disposed"] = false;
      svc["shareRetryTimer"] = null;
      (svc as unknown as { scheduleShareRetry(r: unknown): void }).scheduleShareRetry({
        carryOver: true,
        retryAfterMs,
      });
      return calls[0];
    }

    it("never schedules NaN, 0 or an overflowing delay", () => {
      expect(delayScheduledFor(Number.NaN)).toBe(1000);
      expect(delayScheduledFor(0)).toBe(1000);
      expect(delayScheduledFor(2 ** 40)).toBe(3_600_000);
      expect(delayScheduledFor(20_000)).toBe(20_000);
    });
  });
});

/** No character at or above 0x7F (the range Dropbox wants escaped). */
const isPlainAscii = (s: string): boolean => [...s].every((c) => c.charCodeAt(0) < 0x7f);

describe("A2: Dropbox-API-Arg carries only ASCII", () => {
  it("escapes non-ASCII characters as \\uXXXX and round-trips", () => {
    const arg = { path: "/Vault/日本語/メモ 😀.md" };
    const header = apiArgHeader(arg);
    expect(isPlainAscii(header)).toBe(true);
    expect(header).toContain("\\u65e5\\u672c\\u8a9e");
    expect(header).toContain("\\ud83d\\ude00");
    expect(JSON.parse(header)).toEqual(arg);
  });

  it("ASCII-only input is unchanged", () => {
    const arg = { path: "/Vault/notes/a b.md", mode: { ".tag": "add" }, mute: true };
    expect(apiArgHeader(arg)).toBe(JSON.stringify(arg));
  });

  it("the provider sends the escaped header for a Japanese file name", async () => {
    const seen: string[] = [];
    const http: HttpFunc = async (req: HttpRequest) => {
      seen.push(req.headers["Dropbox-API-Arg"] ?? "");
      return res(409, { error_summary: "path/not_found/.." });
    };
    const store = new MemoryTokenStore();
    await store.save({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000 });
    const provider = new DropboxProvider(new DropboxAuth("k", http, store), http, "Vault");
    await provider.download("日本語.md").catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(isPlainAscii(seen[0]!)).toBe(true);
    expect(seen[0]).toContain("\\u65e5\\u672c\\u8a9e.md");
  });
});

describe("A3: exclusion ignores trailing dots and spaces per segment", () => {
  const adapter = (ci: boolean): ObsidianLocalAdapter => {
    const a = new ObsidianLocalAdapter(fakeApp(new FakeDataAdapter()));
    a.caseInsensitiveFolders = ci;
    return a;
  };

  for (const ci of [true, false]) {
    it(`isExcludedPath (caseInsensitiveFolders=${String(ci)})`, () => {
      const a = adapter(ci);
      for (const p of [
        ".obsidian./x",
        ".obsidian /plugins/x.js",
        ".obsidian. ./x",
        ".obsidian.",
        ".trash./a.md",
        "notes/.trash /a.md",
        ".vaultnest.json.",
        ".vaultnest.json ",
        "desktop.ini.",
        "sub/Thumbs.db ",
        ".DS_Store.",
      ]) {
        expect(a.isExcludedPath(p), p).toBe(true);
      }
    });

    it(`ordinary paths are unaffected (caseInsensitiveFolders=${String(ci)})`, () => {
      const a = adapter(ci);
      for (const p of [
        "notes/todo.md",
        "obsidian/x.md",
        ".obsidianx/x.md",
        "notes/trash/a.md",
        "my.notes./a.md",
        "a b/c.md",
        "desktop.ini.txt",
        ".vaultnest.json.bak",
      ]) {
        expect(a.isExcludedPath(p), p).toBe(false);
      }
    });
  }

  it("isDefaultExcluded strips trailing dots and spaces for .trash and the default names", () => {
    expect(isDefaultExcluded(".trash./a.md")).toBe(true);
    expect(isDefaultExcluded("x/.trash /a.md")).toBe(true);
    expect(isDefaultExcluded("desktop.ini.")).toBe(true);
    expect(isDefaultExcluded("desktop.ini ")).toBe(true);
    expect(isDefaultExcluded("a/thumbs.db. .")).toBe(true);
    expect(isDefaultExcluded("a/b.md")).toBe(false);
    expect(isDefaultExcluded("a/desktop.ini.bak")).toBe(false);
    // The dot-segment rule still sees the raw spelling.
    expect(isDefaultExcluded("a/.. /b.md")).toBe(true);
  });

  it("paths with no trailing dot/space segment are matched as before", () => {
    expect(stripTrailingDotSpace("a/b/c.md")).toBe("a/b/c.md");
    expect(stripTrailingDotSpace("")).toBe("");
    expect(stripTrailingDotSpace("a. b/c d")).toBe("a. b/c d");
    for (const ci of [true, false]) {
      const a = adapter(ci);
      expect(a.isExcludedPath(".obsidian/x")).toBe(true);
      expect(a.isExcludedPath(".obsidian")).toBe(true);
      expect(a.isExcludedPath(".vaultnest.json")).toBe(true);
      expect(a.isExcludedPath(".trash/a.md")).toBe(true);
      expect(a.isExcludedPath("a/Thumbs.db")).toBe(true);
      expect(a.isExcludedPath("notes/a.md")).toBe(false);
      // A dot-only segment is excluded in both modes (raw spelling).
      expect(a.isExcludedPath("a/.../b.md"), `ci=${String(ci)}`).toBe(true);
    }
    // Case folding only applies on case-insensitive providers.
    expect(adapter(true).isExcludedPath(".OBSIDIAN/x")).toBe(true);
    expect(adapter(false).isExcludedPath(".OBSIDIAN/x")).toBe(false);
  });

  it("stripTrailingDotSpace works per segment", () => {
    expect(stripTrailingDotSpace(".obsidian./x. /y")).toBe(".obsidian/x/y");
    expect(stripTrailingDotSpace("a/b.md")).toBe("a/b.md");
  });
});

describe("A4: stored values are shape-checked, not cast", () => {
  const tokenApp = (raw: string): App => {
    let value = raw;
    return {
      secretStorage: { getSecret: () => value, setSecret: (_id: string, v: string) => (value = v) },
    } as unknown as App;
  };
  const good: TokenSet = { accessToken: "a", refreshToken: "r", expiresAt: 1234, accountId: "dbid:1", scopes: ["x"] };

  it("a well-formed token set loads", async () => {
    expect(await new SecretStorageTokenStore(tokenApp(JSON.stringify(good))).load()).toEqual(good);
  });

  it("malformed secrets load as not connected", async () => {
    const bad = [
      "null",
      "123",
      '"str"',
      "[]",
      "{}",
      "{not json",
      JSON.stringify({ ...good, refreshToken: 5 }),
      JSON.stringify({ ...good, accessToken: "" }),
      JSON.stringify({ ...good, refreshToken: "" }),
      JSON.stringify({ ...good, accessToken: undefined }),
      JSON.stringify({ ...good, expiresAt: "soon" }),
      JSON.stringify({ ...good, accountId: 7 }),
      JSON.stringify({ ...good, scopes: "files.content.read" }),
      JSON.stringify({ ...good, scopes: [1, 2] }),
    ];
    for (const raw of bad) {
      expect(await new SecretStorageTokenStore(tokenApp(raw)).load(), raw).toBeNull();
    }
  });

  /** Overwrite one record of a store's database behind its back. */
  async function poke(dbName: string, storeName: string, key: string, value: unknown): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new Error("open failed"));
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error("tx failed"));
    });
    db.close();
  }

  async function seeded(name: string): Promise<IndexedDbBaseStore> {
    const store = new IndexedDbBaseStore(name);
    const base = emptyBase();
    base.vaultId = "v";
    base.accountId = "acct";
    base.entries["a.md"] = { hash: "h", size: 1, rev: "r" };
    await store.save(base);
    expect(await new IndexedDbBaseStore(name).load()).toMatchObject({ vaultId: "v", accountId: "acct" });
    return store;
  }

  it("a valid base round-trips", async () => {
    const loaded = await new IndexedDbBaseStore("vaultnest-a4-ok").load();
    expect(loaded).toBeNull();
    await seeded("vaultnest-a4-ok");
  });

  it("malformed meta records give the clean state (no base) and are wiped", async () => {
    let n = 0;
    for (const meta of [null, 7, "x", [], {}, { formatVersion: 2, vaultId: null, cursor: null },
      { formatVersion: 1, vaultId: 5, cursor: null }, { formatVersion: 1, vaultId: null, cursor: {} },
      { formatVersion: 1, vaultId: null, cursor: null, accountId: 9 }]) {
      const name = `vaultnest-a4-meta-${n++}`;
      await seeded(name);
      await poke(name, "meta", "base", meta);
      const fresh = new IndexedDbBaseStore(name);
      expect(await fresh.load(), JSON.stringify(meta)).toBeNull();
      // The corrupt record does not resurface on the next load.
      expect(await new IndexedDbBaseStore(name).load()).toBeNull();
    }
  });

  it("a malformed entry empties the entries but keeps the vault id", async () => {
    let n = 0;
    for (const entry of [null, 5, "x", {}, { hash: "h" }, { hash: 1, size: 1 }, { hash: "h", size: "1" },
      { hash: "h", size: 1, rev: 3 }, { hash: "h", size: 1, cachedBody: "text" }]) {
      const name = `vaultnest-a4-entry-${n++}`;
      await seeded(name);
      await poke(name, "entries", "bad.md", entry);
      const expected = { formatVersion: 1, vaultId: "v", cursor: null, accountId: null, entries: {} };
      expect(await new IndexedDbBaseStore(name).load(), JSON.stringify(entry)).toEqual(expected);
      // The wipe is persisted: the corrupt entry does not resurface.
      expect(await new IndexedDbBaseStore(name).load()).toEqual(expected);
    }
  });

  it("a cachedBody from another realm is not corruption", () => {
    const foreign = { hash: "h", size: 1, cachedBody: new (runInNewContext("Uint8Array") as Uint8ArrayConstructor)(2) };
    expect(isBaseEntry(foreign)).toBe(true);
    expect(isBaseEntry({ hash: "h", size: 1, cachedBody: new Uint16Array(2) })).toBe(false);
    expect(isBaseEntry({ hash: "h", size: 1, cachedBody: [1, 2] })).toBe(false);
  });

  it("the validators accept real shapes", () => {
    expect(isBaseMeta({ formatVersion: 1, vaultId: null, cursor: "c" })).toBe(true);
    expect(isBaseMeta({ formatVersion: 1, vaultId: "v", cursor: null, accountId: null })).toBe(true);
    expect(isBaseEntry({ hash: "h", size: 0 })).toBe(true);
    expect(
      isBaseEntry({ hash: "h", size: 3, rev: "r", mtime: 5, cachedBody: new Uint8Array(2), encrypted: false }),
    ).toBe(true);
  });
});

describe("A5: account-switch hygiene", () => {
  const tokens = (accountId?: string): TokenSet => ({
    accessToken: "a",
    refreshToken: "r",
    expiresAt: 1,
    ...(accountId === undefined ? {} : { accountId }),
  });

  it("(ii) a token response with no account_id is foreign", async () => {
    const http: HttpFunc = async () =>
      res(200, { access_token: "acc", refresh_token: "ref", expires_in: 3600 });
    const auth = new DropboxAuth("k", http, new MemoryTokenStore());
    const got = await auth.exchangeCode("c", "v", { save: false });
    expect(got.accountId).toBeUndefined();
    expect(tokenResponseIsForeign(tokens("dbid:A"), got)).toBe(true);
    expect(tokenResponseIsForeign(null, got)).toBe(true);
  });

  it("a known account_id is foreign only when it differs from the previous one", () => {
    expect(tokenResponseIsForeign(tokens("dbid:A"), tokens("dbid:B"))).toBe(true);
    expect(tokenResponseIsForeign(tokens("dbid:A"), tokens("dbid:A"))).toBe(false);
    expect(tokenResponseIsForeign(null, tokens("dbid:A"))).toBe(false);
    expect(tokenResponseIsForeign(tokens(), tokens("dbid:A"))).toBe(false);
  });

  it("(i) the witness log can be reset: confirmations do not carry over, in memory or on disk", async () => {
    const persistence = new MemoryWitnessPersistence();
    const log = new DeleteWitnessLog(persistence);
    await log.record("a.md", true);
    await log.record("b.md", true);
    const snap = () =>
      log.snapshot({ existsLocally: () => false, inBase: () => true });
    expect([...(await snap())].sort()).toEqual(["a.md", "b.md"]);
    await log.reset();
    expect((await snap()).size).toBe(0);
    // A fresh log over the same persistence sees nothing either.
    const reloaded = new DeleteWitnessLog(persistence);
    expect((await reloaded.snapshot({ existsLocally: () => false, inBase: () => true })).size).toBe(0);
    // And recording works again afterwards.
    await log.record("c.md", true);
    expect([...(await snap())]).toEqual(["c.md"]);
  });
});

describe("A6a: token refresh compare-and-swap", () => {
  const expired = (refreshToken: string): TokenSet => ({
    accessToken: "old",
    refreshToken,
    expiresAt: Date.now() - 1000,
    accountId: "dbid:A",
  });

  it("saves the refreshed token when the stored one is unchanged", async () => {
    const store = new MemoryTokenStore();
    await store.save(expired("r1"));
    const http: HttpFunc = async () => res(200, { access_token: "new", expires_in: 3600 });
    const auth = new DropboxAuth("k", http, store);
    expect(await auth.accessToken()).toBe("new");
    expect((await store.load())?.accessToken).toBe("new");
  });

  it("aborts without saving when the stored refresh token changed during the wait", async () => {
    const store = new MemoryTokenStore();
    await store.save(expired("r1"));
    const replacement: TokenSet = { accessToken: "b", refreshToken: "r2", expiresAt: Date.now() + 3_600_000 };
    const http: HttpFunc = async () => {
      await store.save(replacement); // a reconnect lands mid-refresh
      return res(200, { access_token: "new", expires_in: 3600 });
    };
    const auth = new DropboxAuth("k", http, store);
    await expect(auth.accessToken()).rejects.toMatchObject({ code: "auth" });
    expect(await store.load()).toEqual(replacement);
  });

  it("aborts when a disconnect cleared the token during the wait", async () => {
    const store = new MemoryTokenStore();
    await store.save(expired("r1"));
    const http: HttpFunc = async () => {
      await store.clear();
      return res(200, { access_token: "new", expires_in: 3600 });
    };
    await expect(new DropboxAuth("k", http, store).accessToken()).rejects.toMatchObject({ code: "auth" });
    expect(await store.load()).toBeNull();
  });
});

describe("A6b: paging accumulates every page, in order", () => {
  it("listChanges returns entries and deletions from all pages", async () => {
    const file = (name: string) => ({ ".tag": "file", name, path_lower: `/vault/${name}`, path_display: `/Vault/${name}`, rev: "r", content_hash: "h", size: 1 });
    const del = (name: string) => ({ ".tag": "deleted", name, path_lower: `/vault/${name}`, path_display: `/Vault/${name}` });
    const pages = [
      { entries: [file("a1"), del("d1")], cursor: "c1", has_more: true },
      { entries: [file("a2")], cursor: "c2", has_more: true },
      { entries: [file("a3"), del("d2")], cursor: "c3", has_more: false },
    ];
    let i = 0;
    const http: HttpFunc = async () => res(200, pages[i++]);
    const store = new MemoryTokenStore();
    await store.save({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000 });
    const provider = new DropboxProvider(new DropboxAuth("k", http, store), http, "Vault");
    const batch = await provider.listChanges("start");
    expect(batch.entries.map((e) => e.path)).toEqual(["a1", "a2", "a3"]);
    expect(batch.deleted).toHaveLength(2);
    expect(batch.cursor).toBe("c3");
    expect(batch.reset).toBe(false);
  });
});

describe("A6c: ensureLink skips an expired link in shared_link_already_exists", () => {
  const meta = (name: string, extra: Record<string, unknown> = {}) => ({
    ".tag": "file",
    url: `https://www.dropbox.com/scl/fi/${name}/a.md?rlkey=${name}&dl=0`,
    name: "a.md",
    path_lower: "/myvault/a.md",
    link_permissions: { resolved_visibility: { ".tag": "public" }, link_access_level: { ".tag": "viewer" } },
    ...extra,
  });
  const client = (handler: (endpoint: string) => HttpResponse) =>
    new DropboxShareLinks({
      rpcRaw: async (endpoint) => handler(endpoint),
      apiPath: (p) => `/MyVault/${p}`,
      rootPath: () => "/MyVault",
      ensureOk,
    });

  it("an expired link in the error body is not adopted; the live one is", async () => {
    const dead = meta("dead", { expires: "2000-01-01T00:00:00Z" });
    const live = meta("live");
    const links = client((endpoint) =>
      endpoint === "sharing/create_shared_link_with_settings"
        ? res(409, {
            error_summary: "shared_link_already_exists/metadata/..",
            error: { ".tag": "shared_link_already_exists", shared_link_already_exists: { metadata: dead } },
          })
        : res(200, { links: [dead, live] }),
    );
    expect((await links.ensureLink("a.md")).url).toBe(live.url);
  });

  it("a live link in the error body is still adopted as-is", async () => {
    const live = meta("live", { expires: "2999-01-01T00:00:00Z" });
    const links = client(() =>
      res(409, {
        error_summary: "shared_link_already_exists/metadata/..",
        error: { ".tag": "shared_link_already_exists", shared_link_already_exists: { metadata: live } },
      }),
    );
    expect((await links.ensureLink("a.md")).url).toBe(live.url);
  });

  it("with only an expired link available, nothing is adopted", async () => {
    const dead = meta("dead", { expires: "2000-01-01T00:00:00Z" });
    const links = client((endpoint) =>
      endpoint === "sharing/create_shared_link_with_settings"
        ? res(409, {
            error: { ".tag": "shared_link_already_exists", shared_link_already_exists: { metadata: dead } },
            error_summary: "shared_link_already_exists/..",
          })
        : res(200, { links: [dead] }),
    );
    await expect(links.ensureLink("a.md")).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("A6d: isValidTriggerKey rejects __proto__", () => {
  it("rejects exactly __proto__ and keeps the rest of the rules", () => {
    expect(isValidTriggerKey("__proto__")).toBe(false);
    expect(isValidTriggerKey("__proto__x")).toBe(true);
    expect(isValidTriggerKey("proto")).toBe(true);
    expect(isValidTriggerKey("publish")).toBe(true);
    expect(isValidTriggerKey("constructor")).toBe(true);
    expect(isValidTriggerKey("")).toBe(false);
    expect(isValidTriggerKey("a b")).toBe(false);
  });
});

describe("A5: accountBoundStateNeedsReset", () => {
  it("resets only on a real identity change", () => {
    expect(accountBoundStateNeedsReset(null, "dbid:A")).toBe(false);
    expect(accountBoundStateNeedsReset(undefined, "dbid:A")).toBe(false);
    expect(accountBoundStateNeedsReset("dbid:A", "dbid:A")).toBe(false);
    expect(accountBoundStateNeedsReset("dbid:A", "dbid:B")).toBe(true);
    expect(accountBoundStateNeedsReset("dbid:A", null)).toBe(false);
    expect(accountBoundStateNeedsReset("dbid:A", undefined)).toBe(false);
    expect(accountBoundStateNeedsReset(null, null)).toBe(false);
  });
});

describe("A6e: RenameJournal eviction keeps folder hints", () => {
  it("a flood of file renames does not evict an older folder rename", () => {
    const j = new RenameJournal();
    j.record("old", "new", true);
    for (let i = 0; i < JOURNAL_LIMIT + 50; i++) j.record(`x/f${i}.md`, `y/f${i}.md`);
    expect(j.size).toBe(JOURNAL_LIMIT);
    expect(j.renamedTo("old/child.md")).toBe("new/child.md");
    // The oldest file hints are the ones dropped.
    expect(j.renamedTo("x/f0.md")).toBeNull();
    expect(j.renamedTo(`x/f${JOURNAL_LIMIT + 49}.md`)).toBe(`y/f${JOURNAL_LIMIT + 49}.md`);
  });

  it("a file rename survives a journal full of folder hints (oldest folder goes)", () => {
    const j = new RenameJournal();
    for (let i = 0; i < JOURNAL_LIMIT; i++) j.record(`d${i}`, `e${i}`, true);
    expect(j.size).toBe(JOURNAL_LIMIT);
    j.record("x/note.md", "y/note.md");
    expect(j.size).toBe(JOURNAL_LIMIT);
    expect(j.renamedTo("x/note.md")).toBe("y/note.md");
    expect(j.renamedTo("d0/a.md")).toBeNull();
    expect(j.renamedTo("d1/a.md")).toBe("e1/a.md");
  });

  it("the bound still holds when only folder hints exist (oldest go first)", () => {
    const j = new RenameJournal();
    for (let i = 0; i < JOURNAL_LIMIT + 5; i++) j.record(`d${i}`, `e${i}`, true);
    expect(j.size).toBe(JOURNAL_LIMIT);
    expect(j.renamedTo("d0/a.md")).toBeNull();
    expect(j.renamedTo(`d${JOURNAL_LIMIT + 4}/a.md`)).toBe(`e${JOURNAL_LIMIT + 4}/a.md`);
  });
});
