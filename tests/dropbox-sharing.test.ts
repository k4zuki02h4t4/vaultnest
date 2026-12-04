import { describe, expect, it } from "vitest";
import {
  buildAuthorizeUrl,
  DropboxAuth,
  hasScopes,
  MemoryTokenStore,
  scopeUpgradeAllowed,
  SHARING_SCOPES,
  type TokenSet,
} from "../src/providers/dropbox/auth";
import { ensureOk } from "../src/providers/dropbox/dropbox";
import type { HttpResponse } from "../src/providers/dropbox/http";
import { DropboxShareLinks } from "../src/providers/dropbox/sharing";
import { ProviderError } from "../src/providers/provider";

function res(status: number, body: unknown): HttpResponse {
  return {
    status,
    headers: {},
    arrayBuffer: new ArrayBuffer(0),
    text: typeof body === "string" ? body : JSON.stringify(body),
  };
}

type Handler = (endpoint: string, arg: Record<string, unknown>) => HttpResponse;

function client(handler: Handler) {
  const calls: { endpoint: string; arg: Record<string, unknown> }[] = [];
  const links = new DropboxShareLinks({
    rpcRaw: async (endpoint, arg) => {
      calls.push({ endpoint, arg: arg as Record<string, unknown> });
      return handler(endpoint, arg as Record<string, unknown>);
    },
    apiPath: (p) => `/MyVault/${p}`,
    rootPath: () => "/MyVault",
    ensureOk,
  });
  return { links, calls };
}

let n = 0;
function meta(pathLower: string, opts: Record<string, unknown> = {}): Record<string, unknown> {
  n += 1;
  const name = (opts["name"] as string | undefined) ?? pathLower.split("/").pop();
  return {
    ".tag": "file",
    url: `https://www.dropbox.com/scl/fi/id${n}/${name}?rlkey=rk${n}&dl=0`,
    name,
    path_lower: pathLower,
    link_permissions: {
      resolved_visibility: { ".tag": "public" },
      link_access_level: { ".tag": "viewer" },
    },
    ...opts,
  };
}

describe("DropboxShareLinks.listLinks (SHARE-SPEC 9.1)", () => {
  it("keeps only view links on files inside this vault's folder, vault-relative", async () => {
    const mine = meta("/myvault/notes/a.md", { name: "A.md" });
    const { links } = client(() =>
      res(200, {
        links: [
          mine,
          meta("/othervault/x.md"),
          meta("/myvault2/x.md"), // a prefix trap
          meta("/myvault/folder", { ".tag": "folder" }),
          meta("/myvault/edit.md", {
            link_permissions: { link_access_level: { ".tag": "editor" } },
          }),
          { ...meta("/myvault/old.md"), url: "https://www.dropbox.com/s/abc/old.md?dl=0" },
        ],
        has_more: false,
      }),
    );
    const out = await links.listLinks();
    expect(out).toEqual([
      { url: mine["url"], key: links.linkKeyOf(mine["url"] as string), path: "notes/A.md", audience: "public" },
    ]);
  });

  it("follows the cursor through every page", async () => {
    const a = meta("/myvault/a.md");
    const b = meta("/myvault/b.md");
    const { links, calls } = client((_e, arg) =>
      arg["cursor"] === "c1"
        ? res(200, { links: [b], has_more: false })
        : res(200, { links: [a], has_more: true, cursor: "c1" }),
    );
    const out = await links.listLinks();
    expect(out.map((l) => l.path)).toEqual(["a.md", "b.md"]);
    expect(calls.map((c) => c.arg)).toEqual([{}, { cursor: "c1" }]);
  });

  it("never returns a partial listing (R0)", async () => {
    const { links } = client((_e, arg) =>
      arg["cursor"] ? res(500, "oops") : res(200, { links: [meta("/myvault/a.md")], has_more: true, cursor: "c1" }),
    );
    await expect(links.listLinks()).rejects.toBeInstanceOf(ProviderError);

    const { links: noCursor } = client(() => res(200, { links: [], has_more: true }));
    await expect(noCursor.listLinks()).rejects.toBeInstanceOf(ProviderError);
  });

  it("maps team audiences and keeps expiry", async () => {
    const m = meta("/myvault/a.md", {
      expires: "2027-01-01T00:00:00Z",
      link_permissions: { effective_audience: { ".tag": "team" } },
    });
    const { links } = client(() => res(200, { links: [m], has_more: false }));
    const [l] = await links.listLinks();
    expect(l!.audience).toBe("team-only");
    expect(l!.expires).toBe("2027-01-01T00:00:00Z");
  });

  it("missing_scope surfaces as missing-scope, not auth", async () => {
    const { links } = client(() => res(401, { error_summary: "missing_scope/..", error: { ".tag": "missing_scope" } }));
    await expect(links.listLinks()).rejects.toMatchObject({ code: "missing-scope" });
  });
});

describe("DropboxShareLinks.listLinksForFile", () => {
  it("asks for direct links only and returns that file's links", async () => {
    const own = meta("/myvault/dir/a.md");
    const { links, calls } = client(() =>
      res(200, { links: [own, meta("/myvault/dir", { ".tag": "folder" }), meta("/myvault/dir/b.md")] }),
    );
    const out = await links.listLinksForFile("dir/a.md");
    expect(calls[0]).toEqual({
      endpoint: "sharing/list_shared_links",
      arg: { path: "/MyVault/dir/a.md", direct_only: true },
    });
    expect(out.map((l) => l.url)).toEqual([own["url"]]);
  });

  it("never returns a link whose path is not the queried path (R8 adopts the result)", async () => {
    const own = meta("/myvault/dir/a.md");
    const { links } = client(() =>
      res(200, {
        links: [
          meta("/myvault/dir", { ".tag": "folder" }), // the parent folder
          meta("/myvault/dir/a.md.bak"), // a different file with a similar name
          meta("/myvault/other/a.md"), // same name, another folder
          meta("/other-vault/dir/a.md"), // outside this vault
          own,
        ],
      }),
    );
    const out = await links.listLinksForFile("dir/a.md");
    expect(out.map((l) => l.url)).toEqual([own["url"]]);
    expect(out.every((l) => l.path.toLowerCase() === "dir/a.md")).toBe(true);
  });

  it("matches the path without regard to case (Dropbox paths are case-insensitive)", async () => {
    const own = meta("/myvault/dir/a.md", { name: "A.md" });
    const { links } = client(() => res(200, { links: [own] }));
    const out = await links.listLinksForFile("Dir/a.MD");
    expect(out.map((l) => l.url)).toEqual([own["url"]]);
  });

  it("a missing file has no links", async () => {
    const { links } = client(() => res(409, { error_summary: "path/not_found/.." }));
    expect(await links.listLinksForFile("gone.md")).toEqual([]);
  });
});

describe("DropboxShareLinks.ensureLink and revokeLink", () => {
  it("creates a public, downloadable view link", async () => {
    const m = meta("/myvault/a.md");
    const { links, calls } = client(() => res(200, m));
    const l = await links.ensureLink("a.md");
    expect(l.url).toBe(m["url"]);
    expect(calls[0]!.arg).toEqual({
      path: "/MyVault/a.md",
      settings: { audience: { ".tag": "public" }, access: { ".tag": "viewer" }, allow_download: true },
    });
  });

  it("adopts the existing link from shared_link_already_exists (V5)", async () => {
    const m = meta("/myvault/a.md");
    const { links } = client(() =>
      res(409, {
        error_summary: "shared_link_already_exists/metadata/..",
        error: { ".tag": "shared_link_already_exists", shared_link_already_exists: { metadata: m } },
      }),
    );
    expect((await links.ensureLink("a.md")).url).toBe(m["url"]);
  });

  it("falls back to the file's own links when the error carries no metadata", async () => {
    const m = meta("/myvault/a.md");
    const { links, calls } = client((endpoint) =>
      endpoint === "sharing/create_shared_link_with_settings"
        ? res(409, { error_summary: "shared_link_already_exists/.." })
        : res(200, { links: [m] }),
    );
    expect((await links.ensureLink("a.md")).url).toBe(m["url"]);
    expect(calls[1]!.arg).toEqual({ path: "/MyVault/a.md", direct_only: true });
  });

  it("the fallback picks like the planner (pickLink), not the listing's first entry (Low 9)", async () => {
    const team = {
      ...meta("/myvault/a.md"),
      url: "https://www.dropbox.com/scl/fi/aaa/a.md?rlkey=k1&dl=0",
      link_permissions: { effective_audience: { ".tag": "team" }, link_access_level: { ".tag": "viewer" } },
    };
    const expired = {
      ...meta("/myvault/a.md"),
      url: "https://www.dropbox.com/scl/fi/bbb/a.md?rlkey=k2&dl=0",
      expires: "2000-01-01T00:00:00Z",
    };
    const pub = { ...meta("/myvault/a.md"), url: "https://www.dropbox.com/scl/fi/ccc/a.md?rlkey=k3&dl=0" };
    const { links } = client((endpoint) =>
      endpoint === "sharing/create_shared_link_with_settings"
        ? res(409, { error_summary: "shared_link_already_exists/.." })
        : res(200, { links: [team, expired, pub] }),
    );
    expect((await links.ensureLink("a.md")).url).toBe(pub.url);
  });

  it("revoking an already-gone link succeeds; other failures throw", async () => {
    const link = { url: "https://www.dropbox.com/scl/fi/x/a.md?rlkey=k", key: "x:k", path: "a.md", audience: "public" as const };
    const gone = client(() => res(409, { error_summary: "shared_link_not_found/.." }));
    await expect(gone.links.revokeLink(link)).resolves.toBeUndefined();
    expect(gone.calls[0]!.arg).toEqual({ url: link.url });
    const denied = client(() => res(409, { error_summary: "shared_link_access_denied/.." }));
    await expect(denied.links.revokeLink(link)).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("ensureOk: 401 classification (SHARE-SPEC 9.2)", () => {
  const codeOf = (r: HttpResponse, endpoint = "x"): string | null => {
    try {
      ensureOk(r, endpoint);
    } catch (err) {
      return err instanceof ProviderError ? err.code : "not-a-provider-error";
    }
    return null;
  };
  it("a plain 401 stays auth", () => {
    expect(codeOf(res(401, { error_summary: "expired_access_token/" }))).toBe("auth");
  });
  it("missing_scope is its own code on the sharing endpoints", () => {
    expect(codeOf(res(401, { error_summary: "missing_scope/" }), "sharing/list_shared_links")).toBe("missing-scope");
    expect(codeOf(res(401, { error_summary: "missing_scope/" }), "sharing/revoke_shared_link")).toBe("missing-scope");
  });
  it("missing_scope on a sync-core endpoint stays auth (Low 3)", () => {
    expect(codeOf(res(401, { error_summary: "missing_scope/" }), "files/upload")).toBe("auth");
    expect(codeOf(res(401, { error_summary: "missing_scope/" }), "files/list_folder")).toBe("auth");
  });
  it("5xx and too_many_write_operations are transient, not unknown (MOVE-SPEC 4.2)", () => {
    expect(codeOf(res(500, { error_summary: "" }))).toBe("transient");
    expect(codeOf(res(503, { error_summary: "" }))).toBe("transient");
    expect(codeOf(res(409, { error_summary: "to/too_many_write_operations/.." }))).toBe("transient");
    expect(codeOf(res(409, { error_summary: "too_many_write_operations/.." }))).toBe("transient");
    expect(codeOf(res(409, { error_summary: "internal_error/.." }))).toBe("transient");
    // Definite refusals keep their codes.
    expect(codeOf(res(409, { error_summary: "to/conflict/file/.." }))).toBe("conflict");
    expect(codeOf(res(409, { error_summary: "cant_move_folder_into_itself/.." }))).toBe("unknown");
  });
});

describe("scope upgrade (SHARE-SPEC 9.2)", () => {
  const tokens = (over: Partial<TokenSet> = {}): TokenSet => ({
    accessToken: "a",
    refreshToken: "r",
    expiresAt: 0,
    accountId: "dbid:1",
    ...over,
  });

  it("hasScopes needs every sharing scope; tokens from before 0.4.0 have none", () => {
    expect(hasScopes(tokens({ scopes: ["files.content.read", ...SHARING_SCOPES] }), SHARING_SCOPES)).toBe(true);
    expect(hasScopes(tokens({ scopes: ["sharing.read"] }), SHARING_SCOPES)).toBe(false);
    expect(hasScopes(tokens(), SHARING_SCOPES)).toBe(false);
    expect(hasScopes(null, SHARING_SCOPES)).toBe(false);
  });

  it("a different account never replaces the token", () => {
    expect(scopeUpgradeAllowed(tokens(), tokens())).toBe(true);
    expect(scopeUpgradeAllowed(tokens(), tokens({ accountId: "dbid:2" }))).toBe(false);
    expect(scopeUpgradeAllowed(null, tokens())).toBe(false);
  });

  it("a missing account ID on either side is never taken as the same account (Low 4)", () => {
    expect(scopeUpgradeAllowed(tokens(), tokens({ accountId: undefined }))).toBe(false);
    expect(scopeUpgradeAllowed(tokens({ accountId: undefined }), tokens())).toBe(false);
    expect(scopeUpgradeAllowed(tokens({ accountId: undefined }), tokens({ accountId: undefined }))).toBe(false);
  });

  describe("checkUpgradeAccount confirms missing IDs through the account info (9.2)", () => {
    /** Token endpoint refreshes; get_current_account answers per bearer token. */
    const authWith = (accounts: Record<string, string | null>) => {
      const calls: string[] = [];
      const http = async (req: { url: string; headers: Record<string, string> }): Promise<HttpResponse> => {
        calls.push(req.url);
        if (req.url.endsWith("/oauth2/token")) {
          return res(200, { access_token: "old-fresh", expires_in: 3600 });
        }
        if (req.url.endsWith("/users/get_current_account")) {
          const bearer = (req.headers["Authorization"] ?? "").replace(/^Bearer /, "");
          const id = accounts[bearer];
          return id ? res(200, { account_id: id }) : res(401, { error_summary: "invalid_access_token/" });
        }
        return res(404, "");
      };
      return { http, calls };
    };

    it("both IDs known and equal: allowed without a lookup", async () => {
      const store = new MemoryTokenStore();
      await store.save(tokens());
      const { http, calls } = authWith({});
      const auth = new DropboxAuth("key", http, store);
      expect(await auth.checkUpgradeAccount(tokens({ accessToken: "new" }))).toEqual({
        allowed: true,
        accountId: "dbid:1",
      });
      expect(calls).toEqual([]);
    });

    it("the new token lacks an ID: looked up; same account allowed, another refused", async () => {
      const store = new MemoryTokenStore();
      await store.save(tokens());
      const same = new DropboxAuth("key", authWith({ new: "dbid:1" }).http, store);
      expect(await same.checkUpgradeAccount(tokens({ accessToken: "new", accountId: undefined }))).toEqual({
        allowed: true,
        accountId: "dbid:1",
      });
      const other = new DropboxAuth("key", authWith({ new: "dbid:2" }).http, store);
      expect((await other.checkUpgradeAccount(tokens({ accessToken: "new", accountId: undefined }))).allowed).toBe(false);
    });

    it("the stored token lacks an ID: looked up with the stored connection's token", async () => {
      const store = new MemoryTokenStore();
      await store.save(tokens({ accountId: undefined, accessToken: "old", expiresAt: Date.now() + 3_600_000 }));
      const auth = new DropboxAuth("key", authWith({ old: "dbid:1" }).http, store);
      expect((await auth.checkUpgradeAccount(tokens({ accessToken: "new" }))).allowed).toBe(true);
      const wrong = new DropboxAuth("key", authWith({ old: "dbid:9" }).http, store);
      expect((await wrong.checkUpgradeAccount(tokens({ accessToken: "new" }))).allowed).toBe(false);
    });

    it("an ID that cannot be learned refuses the upgrade", async () => {
      const store = new MemoryTokenStore();
      await store.save(tokens());
      const auth = new DropboxAuth("key", authWith({}).http, store);
      expect((await auth.checkUpgradeAccount(tokens({ accessToken: "new", accountId: undefined }))).allowed).toBe(false);
      const empty = new DropboxAuth("key", authWith({}).http, new MemoryTokenStore());
      expect((await empty.checkUpgradeAccount(tokens())).allowed).toBe(false);
    });
  });

  it("the authorize URL asks for the sharing scopes only when requested", () => {
    const plain = new URL(buildAuthorizeUrl("key", "ch", "st"));
    expect(plain.searchParams.get("scope")).not.toContain("sharing.");
    const up = new URL(buildAuthorizeUrl("key", "ch", "st", SHARING_SCOPES));
    const scopes = up.searchParams.get("scope")!.split(" ");
    for (const s of SHARING_SCOPES) expect(scopes).toContain(s);
  });

  it("an upgrade exchange records the granted scopes and saves nothing until asked", async () => {
    const store = new MemoryTokenStore();
    const auth = new DropboxAuth("key", async () =>
      res(200, {
        access_token: "new",
        refresh_token: "r2",
        expires_in: 3600,
        account_id: "dbid:1",
        scope: "account_info.read sharing.read sharing.write",
      }), store);
    const t = await auth.exchangeCode("code", "verifier", { save: false });
    expect(t.scopes).toEqual(["account_info.read", "sharing.read", "sharing.write"]);
    expect(await store.load()).toBeNull();
    await auth.storeTokens(t);
    expect((await store.load())?.accessToken).toBe("new");
  });
});
