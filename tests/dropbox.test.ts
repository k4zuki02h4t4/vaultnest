import { describe, expect, it } from "vitest";
import { fromUtf8, utf8 } from "../src/engine/hash";
import { pathKey } from "../src/engine/paths";
import { ProviderError } from "../src/providers/provider";
import {
  AUTH_REDIRECT_URI,
  DROPBOX_APP_KEY,
  DropboxAuth,
  MemoryTokenStore,
  buildAuthorizeUrl,
  codeChallengeFor,
  generateCodeVerifier,
  type TokenSet,
} from "../src/providers/dropbox/auth";
import { DropboxProvider } from "../src/providers/dropbox/dropbox";
import type { HttpFunc, HttpRequest, HttpResponse } from "../src/providers/dropbox/http";

/** A tiny fake Dropbox server, keyed by API path (with leading slash). */
class FakeDropbox {
  files = new Map<string, { bytes: Uint8Array; rev: string }>();
  folders = new Set<string>();
  calls = 0;
  /** Test hooks for interleaving a second device's actions. */
  onStagedMove: (() => void) | null = null;
  onStagingRenameStart: (() => void) | null = null;
  onStagingRenameDone: ((from: string, to: string) => void) | null = null;
  onCreateFolder: ((path: string) => void) | null = null;
  onUploadStart: ((path: string) => void) | null = null;
  onMoveStart: ((from: string, to: string) => void) | null = null;
  onListFolder: ((path: string) => void) | null = null;
  /** Answer copy-name moves with a malformed-path error (L3). */
  failCopyMoves = false;
  /** Answer downloads with this dropbox-api-result header verbatim. */
  resultHeaderOverride: string | null = null;
  private pendingPages = new Map<
    string,
    { entries: Record<string, unknown>[]; offset: number; limit: number }
  >();
  private pageCounter = 0;
  private revCounter = 0;
  tokenCalls = 0;
  tokenForms: URLSearchParams[] = [];

  readonly http: HttpFunc = async (req: HttpRequest): Promise<HttpResponse> => {
    this.calls += 1;
    const url = new URL(req.url);
    const path = url.pathname;
    const json = (status: number, obj: unknown): HttpResponse => {
      const text = JSON.stringify(obj);
      return { status, headers: {}, arrayBuffer: new TextEncoder().encode(text).buffer as ArrayBuffer, text };
    };

    if (path === "/oauth2/token") {
      this.tokenCalls += 1;
      // Like the real endpoint: a code issued with a redirect_uri can
      // only be exchanged by a request repeating that same redirect_uri.
      // The literal is a deliberate pin on AUTH_REDIRECT_URI.
      const form = new URLSearchParams(req.body as string);
      this.tokenForms.push(form);
      if (
        form.get("grant_type") === "authorization_code" &&
        form.get("redirect_uri") !== "obsidian://vaultnest-auth"
      ) {
        return json(400, { error: "invalid_request" });
      }
      return json(200, {
        access_token: `access-${this.tokenCalls}`,
        refresh_token: "refresh-1",
        expires_in: 14400,
        account_id: "dbid:1",
      });
    }

    if (path === "/2/files/list_folder") {
      const arg = JSON.parse(req.body as string) as {
        path: string;
        recursive?: boolean;
        limit?: number;
      };
      if (this.onListFolder) this.onListFolder(arg.path);
      if (arg.path !== "" && !this.folderExists(arg.path)) {
        return json(409, { error_summary: "path/not_found/..." });
      }
      const all = this.entriesFor(arg.path, arg.recursive !== false);
      const limit = arg.limit ?? all.length;
      if (all.length <= limit) {
        return json(200, { entries: all, cursor: "cursor-1", has_more: false });
      }
      const token = `page:${this.pageCounter++}`;
      this.pendingPages.set(token, { entries: all, offset: limit, limit });
      return json(200, {
        entries: all.slice(0, limit),
        cursor: token,
        has_more: true,
      });
    }
    if (path === "/2/files/create_folder_v2") {
      const arg = JSON.parse(req.body as string) as { path: string };
      if (this.onCreateFolder) this.onCreateFolder(arg.path);
      if (this.findKey(arg.path)) {
        return json(409, { error_summary: "path/conflict/file/..." });
      }
      if (this.folderExists(arg.path)) {
        return json(409, { error_summary: "path/conflict/folder/..." });
      }
      this.folders.add(arg.path);
      return json(200, { metadata: { path_display: arg.path } });
    }
    if (path === "/2/files/move_v2") {
      const arg = JSON.parse(req.body as string) as { from_path: string; to_path: string };
      const { from_path, to_path } = arg;
      if (this.onMoveStart) this.onMoveStart(from_path, to_path);
      if (this.failCopyMoves && to_path.includes("(from older version)")) {
        return json(409, { error_summary: "to/malformed_path/..." });
      }
      // Only a move of the staging folder ITSELF counts as the
      // rename; per-entry merge moves out of staging do not (L-2).
      const isStagingRename =
        /^\/.vaultnest-migrating-[^/]+$/.test(from_path) &&
        !to_path.includes(".vaultnest-migrating-");
      if (isStagingRename && this.onStagingRenameStart) {
        const hook = this.onStagingRenameStart;
        this.onStagingRenameStart = null;
        hook();
      }
      const srcKey = this.findKey(from_path);
      const file = srcKey ? this.files.get(srcKey) : undefined;
      const isFolder = this.folderExists(from_path);
      if (!file && !isFolder) {
        return json(409, { error_summary: "from_lookup/not_found/..." });
      }
      if (this.findKey(to_path) || this.folderExists(to_path)) {
        return json(409, { error_summary: "to/conflict/..." });
      }
      if (file && srcKey) {
        this.files.set(to_path, file);
        this.files.delete(srcKey);
      }
      if (isFolder) {
        const storedFolder = this.findFolder(from_path);
        if (storedFolder) {
          this.folders.delete(storedFolder);
          this.folders.add(to_path);
        }
        const prefix = `${pathKey(from_path)}/`;
        for (const f of [...this.folders]) {
          if (pathKey(f).startsWith(prefix)) {
            this.folders.delete(f);
            this.folders.add(to_path + f.slice(from_path.length));
          }
        }
        for (const p of [...this.files.keys()]) {
          if (pathKey(p).startsWith(prefix)) {
            const v = this.files.get(p) as { bytes: Uint8Array; rev: string };
            this.files.delete(p);
            this.files.set(to_path + p.slice(from_path.length), v);
          }
        }
      }
      if (
        !from_path.includes(".vaultnest-migrating-") &&
        to_path.includes(".vaultnest-migrating-") &&
        this.onStagedMove
      ) {
        this.onStagedMove();
      }
      if (isStagingRename && this.onStagingRenameDone) {
        const hook = this.onStagingRenameDone;
        this.onStagingRenameDone = null;
        hook(from_path, to_path);
      }
      return json(200, {});
    }
    if (path === "/2/files/list_folder/continue") {
      const arg = JSON.parse(req.body as string) as { cursor: string };
      if (arg.cursor === "stale") {
        return json(409, { error_summary: "reset/..." });
      }
      const pending = this.pendingPages.get(arg.cursor);
      if (pending) {
        const page = pending.entries.slice(
          pending.offset,
          pending.offset + pending.limit,
        );
        pending.offset += pending.limit;
        const hasMore = pending.offset < pending.entries.length;
        if (!hasMore) this.pendingPages.delete(arg.cursor);
        return json(200, {
          entries: page,
          cursor: hasMore ? arg.cursor : "cursor-2",
          has_more: hasMore,
        });
      }
      return json(200, { entries: [], cursor: "cursor-2", has_more: false });
    }
    if (path === "/2/files/download") {
      const arg = JSON.parse(req.headers["Dropbox-API-Arg"] as string) as { path: string };
      const key = this.findKey(arg.path);
      const f = key ? this.files.get(key) : undefined;
      if (!f || !key) {
        // The real API answers path/not_file (not not_found) when
        // the path is a folder or runs through a file (round 6, L1).
        const throughFile = arg.path
          .split("/")
          .slice(1, -1)
          .some((_, i, parts) => this.findKey(`/${parts.slice(0, i + 1).join("/")}`));
        // folderExists, not findFolder: a folder that exists only
        // as the parent of seeded files is still a folder to the
        // real API (round 7, Low A).
        if (this.folderExists(arg.path) || throughFile) {
          return json(409, { error_summary: "path/not_file/..." });
        }
        return json(409, { error_summary: "path/not_found/..." });
      }
      const meta = this.resultHeaderOverride ?? JSON.stringify({ rev: f.rev, path_display: key });
      return {
        status: 200,
        headers: { "Dropbox-API-Result": meta },
        arrayBuffer: f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength) as ArrayBuffer,
        text: "",
      };
    }
    if (path === "/2/files/upload") {
      const preArg = JSON.parse(req.headers["Dropbox-API-Arg"] as string) as {
        path: string;
      };
      if (this.onUploadStart) this.onUploadStart(preArg.path);
      const arg = JSON.parse(req.headers["Dropbox-API-Arg"] as string) as {
        path: string;
        mode: { ".tag": string; update?: string };
      };
      const existingKey = this.findKey(arg.path);
      const existing = existingKey ? this.files.get(existingKey) : undefined;
      if (arg.mode[".tag"] === "add" && existing) {
        return json(409, { error_summary: "path/conflict/file/..." });
      }
      if (arg.mode[".tag"] === "update" && existing && existing.rev !== arg.mode.update) {
        return json(409, { error_summary: "path/conflict/file/..." });
      }
      const rev = `rev-${++this.revCounter}`;
      const bytes = new Uint8Array(req.body as ArrayBuffer);
      if (existingKey && existingKey !== arg.path) this.files.delete(existingKey);
      this.files.set(arg.path, { bytes, rev });
      return json(200, { rev, path_display: arg.path, size: bytes.byteLength });
    }
    if (path === "/2/files/delete_v2") {
      const arg = JSON.parse(req.body as string) as { path: string; parent_rev?: string };
      const key = this.findKey(arg.path);
      const existing = key ? this.files.get(key) : undefined;
      if (!existing) {
        // Deleting a folder removes it with everything under it.
        if (this.folderExists(arg.path)) {
          const stored = this.findFolder(arg.path);
          if (stored) this.folders.delete(stored);
          const prefix = `${pathKey(arg.path)}/`;
          for (const f of [...this.folders]) {
            if (pathKey(f).startsWith(prefix)) this.folders.delete(f);
          }
          for (const p of [...this.files.keys()]) {
            if (pathKey(p).startsWith(prefix)) this.files.delete(p);
          }
          return json(200, {});
        }
        return json(409, { error_summary: "path_lookup/not_found/..." });
      }
      // parent_rev is the file-rev precondition (Dropbox API spec,
      // DeleteArg). The spec's DeleteError has no dedicated rev
      // variant; a mismatch surfaces as path_write/conflict.
      if (arg.parent_rev !== undefined && arg.parent_rev !== existing.rev) {
        return json(409, { error_summary: "path_write/conflict/file/..." });
      }
      this.files.delete(key as string);
      return json(200, {});
    }
    if (path === "/2/files/get_metadata") {
      const arg = JSON.parse(req.body as string) as { path: string };
      const key = this.findKey(arg.path);
      const f = key ? this.files.get(key) : undefined;
      if (f && key) {
        return json(200, { ".tag": "file", path_display: key, rev: f.rev, size: f.bytes.byteLength });
      }
      if (this.folderExists(arg.path)) {
        return json(200, { ".tag": "folder", path_display: arg.path });
      }
      return json(409, { error_summary: "path/not_found/..." });
    }
    return json(404, { error_summary: "unknown_endpoint" });
  };

  /** Dropbox paths are case-insensitive: the stored key for a path. */
  private findKey(path: string): string | undefined {
    const key = pathKey(path);
    for (const k of this.files.keys()) if (pathKey(k) === key) return k;
    return undefined;
  }

  private findFolder(path: string): string | undefined {
    const key = pathKey(path);
    for (const f of this.folders) if (pathKey(f) === key) return f;
    return undefined;
  }

  private folderExists(path: string): boolean {
    if (this.findFolder(path)) return true;
    const prefix = `${pathKey(path)}/`;
    for (const p of this.files.keys()) if (pathKey(p).startsWith(prefix)) return true;
    for (const f of this.folders) if (pathKey(f).startsWith(prefix)) return true;
    return false;
  }

  /** Entries under dir ("" = app folder root), folders included. */
  private entriesFor(dir: string, recursive: boolean) {
    const dirSegs =
      dir === "" ? [] : dir.split("/").filter(Boolean).map((x) => x.toLowerCase());
    const under = (p: string): string[] | null => {
      const segs = p.split("/").filter(Boolean);
      if (segs.length <= dirSegs.length) return null;
      for (let i = 0; i < dirSegs.length; i++) {
        if (segs[i]?.toLowerCase() !== dirSegs[i]) return null;
      }
      return segs.slice(dirSegs.length);
    };
    const out: Record<string, unknown>[] = [];
    const seenFolders = new Set<string>();
    const considerFolder = (folderPath: string): void => {
      const rest = under(folderPath);
      if (!rest || (!recursive && rest.length > 1)) return;
      if (seenFolders.has(folderPath)) return;
      seenFolders.add(folderPath);
      out.push({ ".tag": "folder", path_display: folderPath });
    };
    for (const f of this.folders) considerFolder(f);
    for (const [p, file] of this.files) {
      const segs = p.split("/").filter(Boolean);
      let acc = "";
      for (let i = 0; i < segs.length - 1; i++) {
        acc += `/${segs[i]}`;
        considerFolder(acc);
      }
      const rest = under(p);
      if (!rest) continue;
      if (!recursive && rest.length > 1) continue;
      out.push({
        ".tag": "file",
        path_display: p,
        rev: file.rev,
        size: file.bytes.byteLength,
        content_hash: "deadbeef",
      });
    }
    return out;
  }

  seed(path: string, text: string): string {
    const rev = `rev-${++this.revCounter}`;
    this.files.set(path, { bytes: utf8(text), rev });
    return rev;
  }
}

async function connectedProvider(fake: FakeDropbox) {
  const store = new MemoryTokenStore();
  const tokens: TokenSet = {
    accessToken: "access-0",
    refreshToken: "refresh-1",
    expiresAt: Date.now() + 3600_000,
  };
  await store.save(tokens);
  const auth = new DropboxAuth("app-key", fake.http, store);
  return { provider: new DropboxProvider(auth, fake.http, "Vault"), auth, store };
}

describe("DropboxAuth / PKCE", () => {
  it("matches the RFC 7636 test vector", async () => {
    const challenge = await codeChallengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("verifiers are url-safe and long enough", () => {
    const v = generateCodeVerifier();
    expect(v).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(v.length).toBeGreaterThanOrEqual(43);
  });

  it("authorize url carries PKCE and offline access", () => {
    const url = buildAuthorizeUrl("KEY", "CH", "ST");
    expect(url).toContain("client_id=KEY");
    expect(url).toContain("code_challenge=CH");
    expect(url).toContain("code_challenge_method=S256");
    expect(url).toContain("token_access_type=offline");
    expect(url).toContain(
      `redirect_uri=${encodeURIComponent("obsidian://vaultnest-auth")}`,
    );
    expect(url).toContain("state=ST");
    // Pin: the redirect URI is part of the Dropbox app registration.
    expect(AUTH_REDIRECT_URI).toBe("obsidian://vaultnest-auth");
  });


  it("the built-in app key is the registered VaultNest Obsidian key", () => {
    // Pins the constant the plugin ships with; changing it means every
    // user would silently point at a different Dropbox app.
    expect(DROPBOX_APP_KEY).toBe("e8ruptmfa4tv8pk");
    expect(buildAuthorizeUrl(DROPBOX_APP_KEY, "CH", "ST")).toContain(
      "client_id=e8ruptmfa4tv8pk",
    );
  });

  it("the token endpoint rejects an exchange that omits the redirect_uri", async () => {
    const fake = new FakeDropbox();
    const res = await fake.http({
      url: "https://api.dropboxapi.com/oauth2/token",
      method: "POST",
      headers: {},
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: "c",
        code_verifier: "v",
        client_id: "k",
      }).toString(),
    });
    expect(res.status).toBe(400);
  });

  it("exchange stores tokens; expired access token refreshes once", async () => {
    const fake = new FakeDropbox();
    const store = new MemoryTokenStore();
    const auth = new DropboxAuth("app-key", fake.http, store);
    const tokens = await auth.exchangeCode("the-code", "the-verifier");
    expect(tokens.refreshToken).toBe("refresh-1");
    expect(await auth.accessToken()).toBe("access-1");

    const stored = await store.load();
    await store.save({ ...(stored as TokenSet), expiresAt: Date.now() - 1 });
    expect(await auth.accessToken()).toBe("access-2");
    expect(fake.tokenCalls).toBe(2);
    // The exchange repeats the redirect_uri; the refresh must not.
    expect(fake.tokenForms[0]?.get("redirect_uri")).toBe(AUTH_REDIRECT_URI);
    expect(fake.tokenForms[1]?.get("grant_type")).toBe("refresh_token");
    expect(fake.tokenForms[1]?.get("redirect_uri")).toBeNull();
  });
});

describe("DropboxProvider", () => {
  it("lists files with vault-relative paths", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/notes/a.md", "hello");
    fake.seed("/Vault/b.txt", "x");
    const { provider } = await connectedProvider(fake);
    const list = await provider.listAll();
    expect(list.map((e) => e.path).sort()).toEqual(["b.txt", "notes/a.md"]);
    expect(list.find((e) => e.path === "notes/a.md")?.rev).toBeTruthy();
  });

  it("upload create then update honors rev expectations", async () => {
    const fake = new FakeDropbox();
    const { provider } = await connectedProvider(fake);
    const first = await provider.upload("a.md", utf8("v1"), { mode: "create" });
    await expect(provider.upload("a.md", utf8("v2"), { mode: "create" })).rejects.toMatchObject({
      code: "already-exists",
    });
    await expect(
      provider.upload("a.md", utf8("v2"), { mode: "match", rev: "wrong" }),
    ).rejects.toMatchObject({ code: "rev-mismatch" });
    const updated = await provider.upload("a.md", utf8("v2"), { mode: "match", rev: first.rev });
    expect(updated.rev).not.toBe(first.rev);
    const got = await provider.download("a.md");
    expect(fromUtf8(got.bytes)).toBe("v2");
    expect(got.rev).toBe(updated.rev);
  });

  it("download of a missing file maps to not-found", async () => {
    const fake = new FakeDropbox();
    const { provider } = await connectedProvider(fake);
    await expect(provider.download("nope.md")).rejects.toMatchObject({ code: "not-found" });
  });

  it("a malformed dropbox-api-result header resolves with an unknown rev (audit run-2)", async () => {
    const fake = new FakeDropbox();
    const { provider } = await connectedProvider(fake);
    await provider.upload("a.md", utf8("v1"), { mode: "create" });
    fake.resultHeaderOverride = "{not json";
    const got = await provider.download("a.md");
    expect(fromUtf8(got.bytes)).toBe("v1");
    expect(got.rev).toBeUndefined();
    // A header that parses to a non-object is just as unknown.
    fake.resultHeaderOverride = "null";
    const got2 = await provider.download("a.md");
    expect(got2.rev).toBeUndefined();
  });

  it("delete removes; deleting again maps to not-found", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/a.md", "x");
    const { provider } = await connectedProvider(fake);
    await provider.delete("a.md");
    await expect(provider.delete("a.md")).rejects.toBeInstanceOf(ProviderError);
  });

  it("delete with parent_rev enforces the rev atomically (A-1)", async () => {
    const fake = new FakeDropbox();
    const rev = fake.seed("/Vault/a.md", "x");
    const { provider } = await connectedProvider(fake);
    // A stale planned rev: the server refuses and the file survives.
    await expect(provider.delete("a.md", "rev-999")).rejects.toMatchObject({
      code: "rev-mismatch",
    });
    expect(fake.files.has("/Vault/a.md")).toBe(true);
    // The current rev deletes.
    await provider.delete("a.md", rev);
    expect(fake.files.has("/Vault/a.md")).toBe(false);
  });

  it("getRev reads the current rev and reports absence as undefined", async () => {
    const fake = new FakeDropbox();
    const rev = fake.seed("/Vault/a.md", "x");
    const { provider } = await connectedProvider(fake);
    await expect(provider.getRev("a.md")).resolves.toBe(rev);
    await expect(provider.getRev("missing.md")).resolves.toBeUndefined();
  });

  it("a stale cursor resets to a full listing", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/a.md", "x");
    const { provider } = await connectedProvider(fake);
    const batch = await provider.listChanges("stale");
    expect(batch.reset).toBe(true);
    expect(batch.entries.map((e) => e.path)).toEqual(["a.md"]);
  });

  it("no cursor also yields a reset batch with a fresh cursor", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/a.md", "x");
    const { provider } = await connectedProvider(fake);
    const batch = await provider.listChanges(null);
    expect(batch.reset).toBe(true);
    expect(batch.cursor).toBe("cursor-1");
  });
});

describe("DropboxProvider folder layout (0.2.0)", () => {
  const marker = (vaultId: string): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion: 1,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
    });
  const markerV = (vaultId: string, formatVersion: number): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
    });

  it("scopes every operation into the vault folder", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/a.md", "mine");
    fake.seed("/Other/b.md", "not mine");
    const { provider } = await connectedProvider(fake);
    const list = await provider.listAll();
    expect(list.map((e) => e.path)).toEqual(["a.md"]);
    await provider.upload("c.md", utf8("new"), { mode: "create" });
    expect(fake.files.has("/Vault/c.md")).toBe(true);
    await provider.delete("a.md");
    expect(fake.files.has("/Vault/a.md")).toBe(false);
    expect(fake.files.has("/Other/b.md")).toBe(true);
  });

  it("listing a vault folder that does not exist yet is an empty remote", async () => {
    const fake = new FakeDropbox();
    const { provider } = await connectedProvider(fake);
    await expect(provider.listAll()).resolves.toEqual([]);
  });

  it("prepareLayout is ready when the folder already holds a marker", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
  });

  it("prepareLayout survives a malformed marker download header (audit run-2)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.resultHeaderOverride = "{broken";
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
  });

  it("prepareLayout reports stopped when shouldStop fires, and a later run resumes the migration (audit run-2)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1", () => true)).resolves.toEqual({
      status: "stopped",
    });
    // Nothing was moved into the vault folder: the migration stopped
    // between steps and the legacy content is still at the root.
    expect(fake.files.has("/Vault/note.md")).toBe(false);
    expect(fake.files.has("/note.md")).toBe(true);
    // The layout was left unsettled, so a later run without the stop
    // completes the same migration.
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/note.md")).toBe(true);
  });

  it("prepareLayout migrates the legacy root layout when the id matches", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/note.md", "hello");
    fake.seed("/sub/deep.md", "deep");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/.vaultnest.json")).toBe(true);
    expect(fake.files.has("/Vault/note.md")).toBe(true);
    expect(fake.files.has("/Vault/sub/deep.md")).toBe(true);
    expect(fake.files.has("/note.md")).toBe(false);
    // The root marker stays behind as a formatVersion 2 tombstone,
    // so a device still on the old version halts as "written by a
    // newer version" instead of syncing against the moved root (H2).
    const tombstone = fake.files.get("/.vaultnest.json");
    expect(tombstone).toBeDefined();
    const parsed = JSON.parse(fromUtf8(tombstone?.bytes as Uint8Array)) as {
      vaultId: string;
      formatVersion: number;
      migration?: string;
    };
    expect(parsed.vaultId).toBe("v1");
    expect(parsed.formatVersion).toBe(2);
    expect(parsed.migration).toBe("done");
    // The folder marker is a live v1 marker again.
    const folderMarker = JSON.parse(
      fromUtf8(fake.files.get("/Vault/.vaultnest.json")?.bytes as Uint8Array),
    ) as { formatVersion: number };
    expect(folderMarker.formatVersion).toBe(1);
    // A settled migration is not re-run.
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    // And the provider now lists the migrated content as the vault
    // (the marker is part of the raw listing; the service excludes it).
    const list = await provider.listAll();
    expect(list.map((e) => e.path).sort()).toEqual([
      ".vaultnest.json",
      "note.md",
      "sub/deep.md",
    ]);
  });

  it("prepareLayout halts on a foreign root marker and moves nothing", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("vault-B"));
    fake.seed("/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("vault-A")).resolves.toEqual({
      status: "halt",
      reason: "foreign-root",
    });
    expect(fake.files.has("/note.md")).toBe(true);
    expect(fake.files.has("/Vault/note.md")).toBe(false);
  });

  it("prepareLayout does not let a fresh device adopt a root marker", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("vault-B"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout(null)).resolves.toEqual({
      status: "halt",
      reason: "foreign-root",
    });
  });

  it("prepareLayout halts as renamed when a sibling folder holds our marker", async () => {
    const fake = new FakeDropbox();
    fake.seed("/OldName/.vaultnest.json", marker("v1"));
    fake.seed("/OldName/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "renamed",
      foundFolder: "OldName",
    });
    expect(fake.files.has("/OldName/note.md")).toBe(true);
  });

  it("prepareLayout creates the folder on fresh storage and settles", async () => {
    const fake = new FakeDropbox();
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout(null)).resolves.toEqual({ status: "ready" });
    expect(fake.folders.has("/Vault")).toBe(true);
    const callsAfterFirst = fake.calls;
    await expect(provider.prepareLayout(null)).resolves.toEqual({ status: "ready" });
    expect(fake.calls).toBe(callsAfterFirst);
  });
it("migration keeps the paths of a subfolder named like the vault (H1)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    // The vault itself contains a folder with the vault's own name.
    fake.seed("/Vault/x.md", "nested");
    fake.seed("/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/Vault/x.md")).toBe(true);
    expect(fake.files.has("/Vault/note.md")).toBe(true);
    const list = await provider.listAll();
    expect(list.map((e) => e.path).sort()).toEqual([
      ".vaultnest.json",
      "Vault/x.md",
      "note.md",
    ]);
  });

  it("migration handles a root file named like the vault (H1)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/Vault", "i am a file, not a folder");
    fake.seed("/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    const moved = fake.files.get("/Vault/Vault");
    expect(moved && fromUtf8(moved.bytes)).toBe("i am a file, not a folder");
    expect(fake.files.has("/Vault/note.md")).toBe(true);
  });

  it("migration never moves another vault's synced folder (M1)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/note.md", "hello");
    fake.seed("/Work/.vaultnest.json", marker("work-vault"));
    fake.seed("/Work/w.md", "work");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Work/w.md")).toBe(true);
    expect(fake.files.has("/Vault/Work/w.md")).toBe(false);
    expect(fake.files.has("/Vault/note.md")).toBe(true);
  });

  it("prepareLayout resumes an interrupted migration (tombstone + staging)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", markerV("v1", 2));
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/moved.md", "moved");
    fake.seed("/left.md", "left");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/moved.md")).toBe(true);
    expect(fake.files.has("/Vault/left.md")).toBe(true);
    expect(fake.files.has("/Vault/.vaultnest.json")).toBe(true);
    expect(
      [...fake.files.keys()].some((k) => k.startsWith("/.vaultnest-migrating-v1")),
    ).toBe(false);
  });

  it("M-4: an empty markerless folder is left at the root by the sweep", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/x.md", "from root");
    // An empty folder is most likely another vault's folder in the
    // window between its creation and its first marker write, and
    // it carries no files to lose: the sweep leaves it alone. (A
    // NON-empty folder named like the vault is legacy content and
    // is staged — see the H1 subfolder test above.)
    fake.folders.add("/Other");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/x.md")).toBe(true);
    expect(fake.files.has("/Vault/.vaultnest.json")).toBe(true);
    expect(fake.folders.has("/Other")).toBe(true);
    expect(fake.folders.has("/Vault/Other")).toBe(false);
  });

  it("a folder on both sides of the sweep merges instead of halting (M-alpha)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    // A previous interrupted migration already staged a "sub" folder;
    // the root still has its own "sub" folder. Round 1's M4 halted on
    // this; round 4's M-alpha merges folder into folder instead —
    // a same-named folder on both sides is the normal shape of a
    // vault, and a halt here would repeat on every run forever.
    fake.seed("/.vaultnest-migrating-v1/sub/existing.md", "staged");
    fake.seed("/sub/new.md", "root version");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "migrated",
    });
    expect(
      fromUtf8(fake.files.get("/Vault/sub/new.md")?.bytes as Uint8Array),
    ).toBe("root version");
    expect(
      fromUtf8(fake.files.get("/Vault/sub/existing.md")?.bytes as Uint8Array),
    ).toBe("staged");
    // The tombstone was placed before the moves, so old versions halt.
    const tombstone = JSON.parse(
      fromUtf8(fake.files.get("/.vaultnest.json")?.bytes as Uint8Array),
    ) as { formatVersion: number };
    expect(tombstone.formatVersion).toBe(2);
  });

  it("prepareLayout halts as blocked when staging holds a foreign marker", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("other-vault"));
    fake.seed("/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "blocked",
    });
    expect(fake.files.has("/note.md")).toBe(true);
  });

  it("prepareLayout halts foreign-root on an unreadable root marker", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", "this is not json");
    fake.seed("/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "foreign-root",
    });
    expect(fake.files.has("/note.md")).toBe(true);
  });

  it("prepareLayout does not migrate a root marker from a newer format (L2)", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", markerV("v1", 3));
    fake.seed("/note.md", "hello");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "foreign-root",
    });
    expect(fake.files.has("/note.md")).toBe(true);
    expect(fake.files.has("/Vault/note.md")).toBe(false);
  });

  it("prepareLayout is not renamed by a sibling with a different id", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Other/.vaultnest.json", marker("someone-else"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(fake.folders.has("/Vault")).toBe(true);
  });

  it("prepareLayout skips the sibling scan for a fresh device", async () => {
    const fake = new FakeDropbox();
    fake.seed("/OldName/.vaultnest.json", marker("v1"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout(null)).resolves.toEqual({ status: "ready" });
  });

  it("a layout halt is not cached: fixing the state lets the next call proceed", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("vault-B"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("vault-A")).resolves.toEqual({
      status: "halt",
      reason: "foreign-root",
    });
    fake.files.delete("/.vaultnest.json");
    fake.seed("/Vault/.vaultnest.json", marker("vault-A"));
    await expect(provider.prepareLayout("vault-A")).resolves.toEqual({
      status: "ready",
    });
  });

  it("the folder marker is found case-insensitively", async () => {
    const fake = new FakeDropbox();
    fake.seed("/vault/.vaultnest.json", marker("v1"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
  });
});

describe("DropboxProvider folder layout, round 2 fixes", () => {
  const marker = (vaultId: string): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion: 1,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
    });
  const tombstone = (vaultId: string, migration?: string): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion: 2,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
      ...(migration ? { migration } : {}),
    });

  it("H-A: another vault's tombstone does not block a fresh device", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", tombstone("other-vault", "done"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout(null)).resolves.toEqual({ status: "ready" });
    expect(fake.folders.has("/Vault")).toBe(true);
  });

  it("H-A: another vault's tombstone does not block a different vault id", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", tombstone("other-vault", "done"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(fake.folders.has("/Vault")).toBe(true);
  });

  it("H-A: a renamed vault is still found past another vault's tombstone", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", tombstone("other-vault", "done"));
    fake.seed("/OldName/.vaultnest.json", marker("v1"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "renamed",
      foundFolder: "OldName",
    });
  });

  it("M-b: a done tombstone never re-sweeps the root", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", tombstone("v1", "done"));
    fake.seed("/stray.md", "put here by hand");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(fake.files.has("/stray.md")).toBe(true);
    expect(fake.files.has("/Vault/stray.md")).toBe(false);
    expect(fake.folders.has("/Vault")).toBe(true);
  });

  it("M-b: a done tombstone plus a sibling marker is a rename, not a sweep", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", tombstone("v1", "done"));
    fake.seed("/OldName/.vaultnest.json", marker("v1"));
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "renamed",
      foundFolder: "OldName",
    });
  });

  it("L-b: staging without a root marker resumes and finishes", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/note.md", "staged");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/note.md")).toBe(true);
    const root = JSON.parse(
      fromUtf8(fake.files.get("/.vaultnest.json")?.bytes as Uint8Array),
    ) as { formatVersion: number; migration?: string };
    expect(root.formatVersion).toBe(2);
    expect(root.migration).toBe("done");
  });

  it("M-c: the merge path runs when the folder appears after the listing", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/x.md", "from root");
    // A concurrent first run creates the (empty) vault folder after
    // this device listed the root but before it renames staging.
    fake.onStagingRenameStart = () => {
      fake.folders.add("/Vault");
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/x.md")).toBe(true);
    // The destination had no marker, so staging's marker moved in.
    expect(fake.files.has("/Vault/.vaultnest.json")).toBe(true);
    expect(fake.folders.has("/Vault/Vault")).toBe(false);
    expect(
      [...fake.files.keys()].some((k) => k.startsWith("/.vaultnest-migrating-v1")),
    ).toBe(false);
  });

  it("H-B: the merge never pours into a folder holding a foreign marker", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/x.md", "from root");
    fake.onStagingRenameStart = () => {
      fake.seed("/Vault/.vaultnest.json", marker("other-vault"));
      fake.seed("/Vault/y.md", "foreign");
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "blocked",
    });
    expect(fake.files.has("/Vault/x.md")).toBe(false);
    expect(fake.files.has("/Vault/y.md")).toBe(true);
    // Our content is untouched in staging.
    expect(fake.files.has("/.vaultnest-migrating-v1/x.md")).toBe(true);
  });

  it("M-d: a file uploaded to the root during migration is swept in", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/a.md", "a");
    fake.onStagingRenameDone = (_from, to) => {
      if (to === "/Vault") fake.seed("/late.md", "uploaded mid-migration");
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "migrated" });
    expect(fake.files.has("/Vault/late.md")).toBe(true);
    expect(fake.files.has("/late.md")).toBe(false);
  });

  it("H-C: a concurrent device renaming shared staging splits nothing", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/note.md", "hello");
    fake.seed("/sub/deep.md", "deep");
    // The other device (same vault, folder name "PhoneVault") finishes
    // first: it renames the shared staging folder after this device
    // staged its first file.
    let stagedMoves = 0;
    fake.onStagedMove = () => {
      stagedMoves += 1;
      if (stagedMoves !== 1) return;
      const staging = "/.vaultnest-migrating-v1";
      for (const [k, v] of [...fake.files]) {
        if (k.startsWith(`${staging}/`)) {
          fake.files.delete(k);
          fake.files.set(`/PhoneVault${k.slice(staging.length)}`, v);
        }
      }
      for (const f of [...fake.folders]) {
        if (f === staging || f.startsWith(`${staging}/`)) {
          fake.folders.delete(f);
          fake.folders.add(`/PhoneVault${f.slice(staging.length)}`);
        }
      }
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "renamed",
      foundFolder: "PhoneVault",
    });
    // Everything the two devices staged ended up in the one folder.
    const root = JSON.parse(
      fromUtf8(fake.files.get("/.vaultnest.json")?.bytes as Uint8Array),
    ) as { migration?: string };
    expect(root.migration).toBe("done");
    expect(fake.files.has("/PhoneVault/.vaultnest.json")).toBe(true);
    expect(fake.files.has("/PhoneVault/note.md")).toBe(true);
    expect(fake.files.has("/PhoneVault/sub/deep.md")).toBe(true);
    expect([...fake.files.keys()].some((k) => k.startsWith("/Vault/"))).toBe(false);
  });
});

describe("DropboxProvider folder layout, round 3 fixes", () => {
  const marker = (vaultId: string): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion: 1,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
    });
  const tombstone = (vaultId: string, migration?: string): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion: 2,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
      ...(migration ? { migration } : {}),
    });
  const text = (fake: FakeDropbox, path: string): string =>
    fromUtf8(fake.files.get(path)?.bytes as Uint8Array);

  it("H-1: a merge clash is detected before anything moves", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/x.md", "ours");
    fake.seed("/z.md", "also ours");
    // The vault folder appears (by hand) holding a clashing file,
    // after this device listed the root.
    fake.onStagingRenameStart = () => {
      fake.seed("/Vault/x.md", "hand-made");
    };
    const first = await connectedProvider(fake);
    await expect(first.provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "blocked",
    });
    // Nothing was lost and the destination did NOT gain our marker:
    // the halt cannot clear itself on the next run.
    expect(text(fake, "/Vault/x.md")).toBe("hand-made");
    expect(fake.files.has("/Vault/z.md")).toBe(false);
    expect(fake.files.has("/Vault/.vaultnest.json")).toBe(false);
    expect(fake.files.has("/.vaultnest-migrating-v1/.vaultnest.json")).toBe(true);
    expect(fake.files.has("/.vaultnest-migrating-v1/x.md")).toBe(true);
    expect(fake.files.has("/.vaultnest-migrating-v1/z.md")).toBe(true);

    // The next run resumes the migration. The hand-made folder is
    // legacy content now (it holds a file), so it is staged as the
    // content path Vault/x.md and both versions survive.
    const second = await connectedProvider(fake);
    await expect(second.provider.prepareLayout("v1")).resolves.toEqual({
      status: "migrated",
    });
    expect(text(fake, "/Vault/x.md")).toBe("ours");
    expect(text(fake, "/Vault/Vault/x.md")).toBe("hand-made");
    expect(fake.files.has("/Vault/.vaultnest.json")).toBe(true);
  });

  it("M-1: an in-progress tombstone is finished by the folder-marker branch", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    fake.seed("/stray.md", "uploaded while the migration was finishing");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(fake.files.has("/Vault/stray.md")).toBe(true);
    const root = JSON.parse(text(fake, "/.vaultnest.json")) as {
      migration?: string;
    };
    expect(root.migration).toBe("done");
  });

  it("folder-marker branch: staging leftovers are merged into the folder", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/left.md", "stranded by a blocked merge");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(fake.files.has("/Vault/left.md")).toBe(true);
  });

  it("M-2: the H-C rescue never pours into a foreign folder of our name", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    fake.seed("/note.md", "hello");
    fake.seed("/sub/deep.md", "deep");
    let stagedMoves = 0;
    fake.onStagedMove = () => {
      stagedMoves += 1;
      if (stagedMoves !== 1) return;
      const staging = "/.vaultnest-migrating-v1";
      for (const [k, v] of [...fake.files]) {
        if (k.startsWith(`${staging}/`)) {
          fake.files.delete(k);
          fake.files.set(`/PhoneVault${k.slice(staging.length)}`, v);
        }
      }
      for (const f of [...fake.folders]) {
        if (f === staging || f.startsWith(`${staging}/`)) {
          fake.folders.delete(f);
          fake.folders.add(`/PhoneVault${f.slice(staging.length)}`);
        }
      }
      // A different vault with the same folder name appears too.
      fake.seed("/Vault/.vaultnest.json", marker("other-vault"));
      fake.seed("/Vault/y.md", "foreign");
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "renamed",
      foundFolder: "PhoneVault",
    });
    expect(fake.files.has("/PhoneVault/sub/deep.md")).toBe(true);
    expect(fake.files.has("/Vault/sub/deep.md")).toBe(false);
    expect(text(fake, "/Vault/y.md")).toBe("foreign");
  });

  it("M-3: staging renamed away before step 2 is still detected", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    // The other device's staged work, about to be renamed into place.
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/early.md", "staged by the other device");
    let renamed = false;
    fake.onCreateFolder = (path) => {
      if (renamed || path !== "/.vaultnest-migrating-v1") return;
      renamed = true;
      const staging = "/.vaultnest-migrating-v1";
      for (const [k, v] of [...fake.files]) {
        if (k.startsWith(`${staging}/`)) {
          fake.files.delete(k);
          fake.files.set(`/PhoneVault${k.slice(staging.length)}`, v);
        }
      }
      for (const f of [...fake.folders]) {
        if (f === staging || f.startsWith(`${staging}/`)) {
          fake.folders.delete(f);
          fake.folders.add(`/PhoneVault${f.slice(staging.length)}`);
        }
      }
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "renamed",
      foundFolder: "PhoneVault",
    });
    // No second folder with the same vault id was created.
    expect([...fake.files.keys()].some((k) => k.startsWith("/Vault/"))).toBe(false);
    expect(text(fake, "/PhoneVault/early.md")).toBe("staged by the other device");
  });

  it("L-1: a foreign tombstone appearing mid-resume halts instead of looping", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/note.md", "staged");
    fake.onUploadStart = (path) => {
      if (path === "/.vaultnest.json") {
        fake.seed("/.vaultnest.json", tombstone("other-vault", "in-progress"));
      }
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "blocked",
    });
  });
});

describe("DropboxProvider folder layout, round 4 fixes", () => {
  const marker = (vaultId: string): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion: 1,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
    });
  const tombstone = (vaultId: string, migration?: string): string =>
    JSON.stringify({
      app: "vaultnest",
      vaultId,
      formatVersion: 2,
      encryption: false,
      createdAt: "2026-12-02T00:00:00Z",
      ...(migration ? { migration } : {}),
    });
  const text = (fake: FakeDropbox, path: string): string =>
    fromUtf8(fake.files.get(path)?.bytes as Uint8Array);

  it("M-alpha: the completion sweep merges a folder present on both sides", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/notes/a.md", "already in the folder");
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    // An older device re-created /notes at the root after the first
    // sweep moved it. Folder meets folder: merge, never halt.
    fake.seed("/notes/new.md", "uploaded late");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(text(fake, "/Vault/notes/new.md")).toBe("uploaded late");
    expect(text(fake, "/Vault/notes/a.md")).toBe("already in the folder");
    const root = JSON.parse(text(fake, "/.vaultnest.json")) as {
      migration?: string;
    };
    expect(root.migration).toBe("done");
  });

  it("round 5: a clashing root file is preserved as a copy and its siblings still sweep", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/notes/a.md", "folder version");
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    // A still-running older device re-created /notes at the root:
    // an edit to a file the folder already has (clash) and a new
    // file after it. The clash must not strand the new file, and
    // the clashing edit must survive inside the folder as a copy.
    fake.seed("/notes/a.md", "older device edit");
    fake.seed("/notes/b.md", "brand new");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(text(fake, "/Vault/notes/a.md")).toBe("folder version");
    expect(text(fake, "/Vault/notes/a (from older version).md")).toBe(
      "older device edit",
    );
    expect(text(fake, "/Vault/notes/b.md")).toBe("brand new");
    expect(fake.files.has("/notes/a.md")).toBe(false);
    expect(fake.files.has("/notes/b.md")).toBe(false);
    const root = JSON.parse(text(fake, "/.vaultnest.json")) as {
      migration?: string;
    };
    expect(root.migration).toBe("done");
  });

  it("round 6: a sweep that cannot place a clash keeps the tombstone in-progress until a later run", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/a.md", "folder version");
    // Every copy name is taken, so the clashing root file has
    // nowhere to go: the sweep reports partial.
    for (let n = 1; n <= 10; n++) {
      const name = n === 1 ? "a (from older version).md" : `a (from older version) ${n}.md`;
      fake.seed(`/Vault/${name}`, `copy ${n}`);
    }
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    fake.seed("/a.md", "older device edit");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(fake.files.has("/a.md")).toBe(true);
    let root = JSON.parse(text(fake, "/.vaultnest.json")) as { migration?: string };
    expect(root.migration).toBe("in-progress");
    // The user clears the copies out; the next session's sweep
    // places the file and only then completes the tombstone.
    for (const key of [...fake.files.keys()]) {
      if (key.includes("(from older version)")) fake.files.delete(key);
    }
    const { provider: next } = await connectedProvider(fake);
    await expect(next.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(text(fake, "/Vault/a (from older version).md")).toBe("older device edit");
    expect(fake.files.has("/a.md")).toBe(false);
    root = JSON.parse(text(fake, "/.vaultnest.json")) as { migration?: string };
    expect(root.migration).toBe("done");
  });

  it("round 6: the sweep copy-names a folder that meets a file, and a file that meets a folder", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/notes", "a file, not a folder");
    fake.seed("/Vault/dir/inside.md", "already there");
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    fake.seed("/notes/x.md", "in a root folder");
    fake.seed("/dir", "a root file");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(text(fake, "/Vault/notes (from older version)/x.md")).toBe("in a root folder");
    expect(text(fake, "/Vault/notes")).toBe("a file, not a folder");
    expect(text(fake, "/Vault/dir (from older version)")).toBe("a root file");
    expect(text(fake, "/Vault/dir/inside.md")).toBe("already there");
  });

  it("round 6: copy names number up while taken", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/a.md", "folder version");
    fake.seed("/Vault/a (from older version).md", "first copy");
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    fake.seed("/a.md", "older device edit");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(text(fake, "/Vault/a (from older version) 2.md")).toBe("older device edit");
    expect(text(fake, "/Vault/a (from older version).md")).toBe("first copy");
  });

  it("round 7: a staging folder that meets a file planted mid-merge blocks the merge", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/docs/x.md", "stranded in staging");
    // The clash must appear AFTER the merge pre-check (which
    // catches a folder-vs-file clash up front), so a racing device
    // plants a FILE at the target when the folder's move starts.
    // The deep merge then decides via existsAt: get_metadata reads
    // the staging folder as present and blocks; a download-based
    // existsAt would see path/not_file, read it as gone, and let
    // the merge carry on (round 6, L1; test shape per round 8).
    fake.onMoveStart = (from) => {
      if (from.includes(".vaultnest-migrating-") && from.endsWith("/docs")) {
        fake.seed("/Vault/docs", "planted file");
      }
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "blocked",
    });
    expect(text(fake, "/Vault/docs")).toBe("planted file");
    expect(fake.files.has("/.vaultnest-migrating-v1/docs/x.md")).toBe(true);
  });

  it("round 7: a source folder vanishing mid-merge converges instead of throwing", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/notes/other.md", "already there");
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/notes/x.md", "stranded in staging");
    // Another device moves the staging folder away after its move
    // has started — that is, between the deep merge's isFolder
    // check and its listing (round 6, L2). The deletion is armed
    // by the move itself so the merge pre-check's earlier listing
    // of the same path still sees the folder (round 8).
    let armed = false;
    fake.onMoveStart = (from) => {
      if (from.includes(".vaultnest-migrating-") && from.endsWith("/notes")) {
        armed = true;
      }
    };
    fake.onListFolder = (p) => {
      if (armed && p.includes(".vaultnest-migrating-") && p.endsWith("/notes")) {
        fake.files.delete("/.vaultnest-migrating-v1/notes/x.md");
        fake.folders.delete("/.vaultnest-migrating-v1/notes");
      }
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(text(fake, "/Vault/notes/other.md")).toBe("already there");
  });

  it("round 7: a malformed copy target leaves the entry at the root as partial", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/a.md", "folder version");
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    fake.seed("/a.md", "older device edit");
    fake.failCopyMoves = true;
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(fake.files.has("/a.md")).toBe(true);
    const root = JSON.parse(text(fake, "/.vaultnest.json")) as { migration?: string };
    expect(root.migration).toBe("in-progress");
  });

  it("round 5: a nested clash blocks the staging merge before anything moves", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/notes/x.md", "in the folder");
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/notes/x.md", "stranded clash");
    fake.seed("/.vaultnest-migrating-v1/free.md", "no clash");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "blocked",
    });
    // The pre-check is recursive: even the clash-free file stayed
    // in staging, so the destination is untouched.
    expect(fake.files.has("/.vaultnest-migrating-v1/free.md")).toBe(true);
    expect(fake.files.has("/Vault/free.md")).toBe(false);
    expect(text(fake, "/Vault/notes/x.md")).toBe("in the folder");
  });

  it("M-alpha: staging leftovers merge folder-into-folder in the folder branch", async () => {
    const fake = new FakeDropbox();
    fake.seed("/Vault/.vaultnest.json", marker("v1"));
    fake.seed("/Vault/notes/a.md", "already in the folder");
    fake.seed("/.vaultnest-migrating-v1/.vaultnest.json", marker("v1"));
    fake.seed("/.vaultnest-migrating-v1/notes/b.md", "stranded");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({ status: "ready" });
    expect(text(fake, "/Vault/notes/b.md")).toBe("stranded");
    expect(text(fake, "/Vault/notes/a.md")).toBe("already in the folder");
  });

  it("L-beta: net 1 rescues a fresh staging when the tombstone predates it", async () => {
    const fake = new FakeDropbox();
    // In-progress tombstone, no folder marker, no staging: the
    // "already" resume path, where this device did NOT place the
    // tombstone. A finished folder appears while staging is created.
    fake.seed("/.vaultnest.json", tombstone("v1", "in-progress"));
    fake.seed("/note.md", "still at the root");
    let appeared = false;
    fake.onCreateFolder = (path) => {
      if (appeared || path !== "/.vaultnest-migrating-v1") return;
      appeared = true;
      fake.seed("/PhoneVault/.vaultnest.json", marker("v1"));
      fake.seed("/PhoneVault/done.md", "finished by the other device");
    };
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "halt",
      reason: "renamed",
      foundFolder: "PhoneVault",
    });
    // The fresh staging was merged away, not deleted wholesale, and
    // no second folder with this vault id was created.
    expect([...fake.files.keys()].some((k) => k.startsWith("/Vault/"))).toBe(false);
    expect(text(fake, "/PhoneVault/done.md")).toBe("finished by the other device");
    // The rescue sweeps the root into the finished folder before
    // calling the migration done (round 5, finding 5): the legacy
    // file that sat at the root is inside, not stranded outside.
    expect(text(fake, "/PhoneVault/note.md")).toBe("still at the root");
    expect(fake.files.has("/note.md")).toBe(false);
    const root = JSON.parse(text(fake, "/.vaultnest.json")) as {
      migration?: string;
    };
    expect(root.migration).toBe("done");
  });

  it("L-delta: folderHasFiles follows list pagination past folder-only pages", async () => {
    const fake = new FakeDropbox();
    fake.seed("/.vaultnest.json", marker("v1"));
    // 2000 empty subfolders fill the first listing page (the fake
    // pages at the provider's limit of 2000); the only file sits on
    // page two. The sweep must still see that /Deep holds a file.
    for (let i = 0; i < 2000; i++) fake.folders.add(`/Deep/s${i}`);
    fake.seed("/Deep/s2001/f.md", "deep file");
    const { provider } = await connectedProvider(fake);
    await expect(provider.prepareLayout("v1")).resolves.toEqual({
      status: "migrated",
    });
    expect(text(fake, "/Vault/Deep/s2001/f.md")).toBe("deep file");
  });
});
