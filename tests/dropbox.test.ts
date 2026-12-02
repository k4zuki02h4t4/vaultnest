import { describe, expect, it } from "vitest";
import { fromUtf8, utf8 } from "../src/engine/hash";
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
  private revCounter = 0;
  tokenCalls = 0;
  tokenForms: URLSearchParams[] = [];

  readonly http: HttpFunc = async (req: HttpRequest): Promise<HttpResponse> => {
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
      return json(200, { entries: this.entries(), cursor: "cursor-1", has_more: false });
    }
    if (path === "/2/files/list_folder/continue") {
      const arg = JSON.parse(req.body as string) as { cursor: string };
      if (arg.cursor === "stale") {
        return json(409, { error_summary: "reset/..." });
      }
      return json(200, { entries: [], cursor: "cursor-2", has_more: false });
    }
    if (path === "/2/files/download") {
      const arg = JSON.parse(req.headers["Dropbox-API-Arg"] as string) as { path: string };
      const f = this.files.get(arg.path);
      if (!f) return json(409, { error_summary: "path/not_found/..." });
      const meta = JSON.stringify({ rev: f.rev, path_display: arg.path });
      return {
        status: 200,
        headers: { "Dropbox-API-Result": meta },
        arrayBuffer: f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength) as ArrayBuffer,
        text: "",
      };
    }
    if (path === "/2/files/upload") {
      const arg = JSON.parse(req.headers["Dropbox-API-Arg"] as string) as {
        path: string;
        mode: { ".tag": string; update?: string };
      };
      const existing = this.files.get(arg.path);
      if (arg.mode[".tag"] === "add" && existing) {
        return json(409, { error_summary: "path/conflict/file/..." });
      }
      if (arg.mode[".tag"] === "update" && existing && existing.rev !== arg.mode.update) {
        return json(409, { error_summary: "path/conflict/file/..." });
      }
      const rev = `rev-${++this.revCounter}`;
      const bytes = new Uint8Array(req.body as ArrayBuffer);
      this.files.set(arg.path, { bytes, rev });
      return json(200, { rev, path_display: arg.path, size: bytes.byteLength });
    }
    if (path === "/2/files/delete_v2") {
      const arg = JSON.parse(req.body as string) as { path: string; parent_rev?: string };
      const existing = this.files.get(arg.path);
      if (!existing) {
        return json(409, { error_summary: "path_lookup/not_found/..." });
      }
      // parent_rev is the file-rev precondition (Dropbox API spec,
      // DeleteArg). The spec's DeleteError has no dedicated rev
      // variant; a mismatch surfaces as path_write/conflict.
      if (arg.parent_rev !== undefined && arg.parent_rev !== existing.rev) {
        return json(409, { error_summary: "path_write/conflict/file/..." });
      }
      this.files.delete(arg.path);
      return json(200, {});
    }
    if (path === "/2/files/get_metadata") {
      const arg = JSON.parse(req.body as string) as { path: string };
      const f = this.files.get(arg.path);
      if (!f) return json(409, { error_summary: "path/not_found/..." });
      return json(200, { ".tag": "file", path_display: arg.path, rev: f.rev, size: f.bytes.byteLength });
    }
    return json(404, { error_summary: "unknown_endpoint" });
  };

  private entries() {
    return [...this.files.entries()].map(([p, f]) => ({
      ".tag": "file",
      path_display: p,
      rev: f.rev,
      size: f.bytes.byteLength,
      content_hash: "deadbeef",
    }));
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
  return { provider: new DropboxProvider(auth, fake.http), auth, store };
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
    fake.seed("/notes/a.md", "hello");
    fake.seed("/b.txt", "x");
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

  it("delete removes; deleting again maps to not-found", async () => {
    const fake = new FakeDropbox();
    fake.seed("/a.md", "x");
    const { provider } = await connectedProvider(fake);
    await provider.delete("a.md");
    await expect(provider.delete("a.md")).rejects.toBeInstanceOf(ProviderError);
  });

  it("delete with parent_rev enforces the rev atomically (A-1)", async () => {
    const fake = new FakeDropbox();
    const rev = fake.seed("/a.md", "x");
    const { provider } = await connectedProvider(fake);
    // A stale planned rev: the server refuses and the file survives.
    await expect(provider.delete("a.md", "rev-999")).rejects.toMatchObject({
      code: "rev-mismatch",
    });
    expect(fake.files.has("/a.md")).toBe(true);
    // The current rev deletes.
    await provider.delete("a.md", rev);
    expect(fake.files.has("/a.md")).toBe(false);
  });

  it("getRev reads the current rev and reports absence as undefined", async () => {
    const fake = new FakeDropbox();
    const rev = fake.seed("/a.md", "x");
    const { provider } = await connectedProvider(fake);
    await expect(provider.getRev("a.md")).resolves.toBe(rev);
    await expect(provider.getRev("missing.md")).resolves.toBeUndefined();
  });

  it("a stale cursor resets to a full listing", async () => {
    const fake = new FakeDropbox();
    fake.seed("/a.md", "x");
    const { provider } = await connectedProvider(fake);
    const batch = await provider.listChanges("stale");
    expect(batch.reset).toBe(true);
    expect(batch.entries.map((e) => e.path)).toEqual(["a.md"]);
  });

  it("no cursor also yields a reset batch with a fresh cursor", async () => {
    const fake = new FakeDropbox();
    const { provider } = await connectedProvider(fake);
    const batch = await provider.listChanges(null);
    expect(batch.reset).toBe(true);
    expect(batch.cursor).toBe("cursor-1");
  });
});
