import { describe, expect, it } from "vitest";
import {
  decideScopeUpgrade,
  performScopeUpgrade,
  sharingEnableStep,
  startAuthorization,
} from "../src/app/sharing-auth";
import {
  DropboxAuth,
  hasScopes,
  MemoryTokenStore,
  SHARING_SCOPES,
  type TokenSet,
} from "../src/providers/dropbox/auth";
import type { HttpRequest, HttpResponse } from "../src/providers/dropbox/http";

const FULL = [
  "files.metadata.read",
  "files.metadata.write",
  "files.content.read",
  "files.content.write",
  "sharing.read",
  "sharing.write",
];
const SYNC_ONLY = FULL.filter((s) => !s.startsWith("sharing."));

function token(over: Partial<TokenSet> = {}): TokenSet {
  return {
    accessToken: "a",
    refreshToken: "r",
    expiresAt: 0,
    accountId: "dbid:1",
    ...over,
  };
}

function scopesOf(url: string): string[] {
  return new URL(url).searchParams.get("scope")!.split(" ");
}

const legacy = (over: Partial<TokenSet> = {}): TokenSet => token(over);

describe("connect requests the full scope set (SHARE-SPEC 9.2)", () => {
  it("the connect flow's authorize URL carries all six scopes", async () => {
    const { pending, url } = await startAuthorization("connect", "key");
    expect(pending.purpose).toBe("connect");
    const scopes = scopesOf(url);
    expect([...scopes].sort()).toEqual([...FULL].sort());
    expect(scopes).toContain("sharing.read");
    expect(scopes).toContain("sharing.write");
  });

  it("the migration re-authorization requests the identical set", async () => {
    const connect = await startAuthorization("connect", "key");
    const migrate = await startAuthorization("sharing-scope", "key");
    expect(migrate.pending.purpose).toBe("sharing-scope");
    expect(scopesOf(migrate.url)).toEqual(scopesOf(connect.url));
  });

  it("the continuation intent lives in the pending flow and defaults to off", async () => {
    expect((await startAuthorization("sharing-scope", "key")).pending.continueEnable).toBe(false);
    const withIntent = await startAuthorization("sharing-scope", "key", { continueEnable: true });
    expect(withIntent.pending.continueEnable).toBe(true);
    // A fresh flow (e.g. the settings Reconnect button) carries no intent.
    expect((await startAuthorization("sharing-scope", "key")).pending.continueEnable).toBe(false);
  });

  it("the pending flow remembers which enable flow it belongs to (resume vs enable)", async () => {
    expect((await startAuthorization("sharing-scope", "key", { continueEnable: true })).pending.enableKind).toBe(
      "sharing-enable",
    );
    const resume = await startAuthorization("sharing-scope", "key", {
      continueEnable: true,
      enableKind: "sharing-resume",
    });
    expect(resume.pending.enableKind).toBe("sharing-resume");
  });

  it("state and verifier are independent random values", async () => {
    const { pending } = await startAuthorization("connect", "key");
    expect(pending.state).not.toBe(pending.verifier);
  });
});

describe("enabling sharing (SHARE-SPEC 12.2)", () => {
  it("needs no authorization when the stored token has the sharing scopes", () => {
    expect(sharingEnableStep(token({ scopes: FULL }))).toBe("local");
  });

  it("asks for exactly one reconnect for a token with only sync scopes", () => {
    expect(sharingEnableStep(token({ scopes: SYNC_ONLY }))).toBe("reconnect-once");
  });

  it("a pre-0.4.0 token with an account ID but no scope record needs the one reconnect", () => {
    expect(token().scopes).toBeUndefined();
    expect(sharingEnableStep(token())).toBe("reconnect-once");
  });

  it("no stored token: connect first, no upgrade", () => {
    expect(sharingEnableStep(null)).toBe("not-connected");
  });

  it("a legacy token without an account ID and sharing scopes: disconnect and connect again", () => {
    expect(sharingEnableStep(legacy({ accountId: undefined }))).toBe("disconnect-reconnect");
    expect(sharingEnableStep(legacy({ accountId: undefined, scopes: SYNC_ONLY }))).toBe("disconnect-reconnect");
  });

  it("a token with the sharing scopes needs no reconnect even without an account ID", () => {
    expect(sharingEnableStep(legacy({ accountId: undefined, scopes: FULL }))).toBe("local");
  });

  it("a partial grant (one sharing scope) still needs the reconnect", () => {
    expect(sharingEnableStep(token({ scopes: [...SYNC_ONLY, "sharing.read"] }))).toBe("reconnect-once");
  });
});

describe("decideScopeUpgrade (SHARE-SPEC 9.2)", () => {
  const next = (over: Partial<TokenSet> = {}) => token({ accessToken: "new", refreshToken: "r2", scopes: FULL, ...over });

  it("same account, sharing scopes granted: accept", () => {
    expect(decideScopeUpgrade(token(), next())).toEqual({ kind: "accept" });
    expect(decideScopeUpgrade(token({ scopes: SYNC_ONLY }), next())).toEqual({ kind: "accept" });
  });

  it("an unrecorded old scope list does not by itself refuse", () => {
    expect(token().scopes).toBeUndefined();
    expect(decideScopeUpgrade(token(), next())).toEqual({ kind: "accept" });
  });

  it("refuses with a reason per account problem", () => {
    expect(decideScopeUpgrade(null, next())).toEqual({ kind: "refuse-account", reason: "not-connected" });
    expect(decideScopeUpgrade(token({ accountId: undefined }), next())).toEqual({
      kind: "refuse-account",
      reason: "previous-account-unknown",
    });
    expect(decideScopeUpgrade(token(), next({ accountId: undefined }))).toEqual({
      kind: "refuse-account",
      reason: "new-account-unconfirmed",
    });
    expect(decideScopeUpgrade(token(), next({ accountId: "dbid:2" }))).toEqual({
      kind: "refuse-account",
      reason: "different-account",
    });
  });

  it("a new token without the sharing scopes, or without a scope field, is refused", () => {
    expect(decideScopeUpgrade(token(), next({ scopes: SYNC_ONLY }))).toEqual({ kind: "refuse-scopes" });
    expect(decideScopeUpgrade(token(), next({ scopes: undefined }))).toEqual({ kind: "refuse-scopes" });
  });

  it("a new token that drops a scope the old one is known to have is refused", () => {
    const old = token({ scopes: [...FULL, "account_info.read"] });
    expect(decideScopeUpgrade(old, next())).toEqual({ kind: "refuse-scopes" });
  });
});

describe("performScopeUpgrade: the real upgrade decision", () => {
  function setup(response: Record<string, unknown>) {
    const calls: string[] = [];
    const http = async (req: HttpRequest): Promise<HttpResponse> => {
      calls.push(req.url + (req.headers?.["Authorization"] ? ` ${req.headers["Authorization"]}` : ""));
      const text = req.url.endsWith("/oauth2/token")
        ? JSON.stringify(
            typeof req.body === "string" && req.body.includes("grant_type=refresh_token")
              ? { access_token: "old-fresh", expires_in: 3600 }
              : response,
          )
        : "{}";
      return { status: 200, headers: {}, arrayBuffer: new ArrayBuffer(0), text };
    };
    const store = new MemoryTokenStore();
    return { calls, store, auth: new DropboxAuth("key", http, store) };
  }
  const grant = (scope: string, account = "dbid:1") => ({
    access_token: "new",
    refresh_token: "r2",
    expires_in: 3600,
    account_id: account,
    scope,
  });
  const revoked = (calls: string[]) => calls.filter((c) => c.includes("/auth/token/revoke"));
  // Lets fire-and-forget revocations finish however many async steps they take.
  const flush = () => new Promise<void>((r) => setTimeout(r, 0));

  it("accepts the granted case: stores the new token and revokes the old one", async () => {
    const { auth, store, calls } = setup(grant(FULL.join(" ")));
    const old = token({ scopes: SYNC_ONLY });
    await store.save(old);
    const result = await performScopeUpgrade(auth, old, "code", "v");
    expect(result.kind).toBe("accepted");
    if (result.kind === "accepted") expect(await result.oldRevoked).toBe(true);
    const stored = await store.load();
    expect(stored?.refreshToken).toBe("r2");
    expect(hasScopes(stored, SHARING_SCOPES)).toBe(true);
    expect(sharingEnableStep(stored)).toBe("local");
    expect(revoked(calls)).toEqual([expect.stringContaining("old-fresh")]);
  });

  for (const [label, prev, resp, expected] of [
    ["a different account", token(), grant(FULL.join(" "), "dbid:2"), "refused-account"],
    ["no previous account ID", token({ accountId: undefined }), grant(FULL.join(" ")), "refused-account"],
    ["a scope-losing new token", token(), grant(SYNC_ONLY.join(" ")), "refused-scopes"],
    ["a response with no scope field", token(), { ...grant(""), scope: undefined }, "refused-scopes"],
  ] as const) {
    it(`refuses ${label}: the stored token is unchanged and the NEW token is revoked`, async () => {
      const { auth, store, calls } = setup(resp);
      await store.save(prev);
      const result = await performScopeUpgrade(auth, prev, "code", "v");
      expect(result.kind).toBe(expected);
      expect(await store.load()).toEqual(prev);
      await flush();
      expect(revoked(calls)).toEqual([expect.stringContaining("Bearer new")]);
    });
  }

  it("refuses when nothing is stored, without saving anything", async () => {
    const { auth, store } = setup(grant(FULL.join(" ")));
    const result = await performScopeUpgrade(auth, null, "code", "v");
    expect(result).toEqual({ kind: "refused-account", reason: "not-connected" });
    expect(await store.load()).toBeNull();
  });

  it("revokes the new token when storing it fails", async () => {
    const { auth, calls, store } = setup(grant(FULL.join(" ")));
    const prev = token();
    await store.save(prev);
    store.save = async () => {
      throw new Error("disk full");
    };
    await expect(performScopeUpgrade(auth, prev, "code", "v")).rejects.toThrow("disk full");
    await flush();
    expect(revoked(calls)).toEqual([expect.stringContaining("Bearer new")]);
  });

  it("does not revoke the new token when the store wrote it before throwing", async () => {
    const { auth, calls, store } = setup(grant(FULL.join(" ")));
    const prev = token();
    await store.save(prev);
    const write = store.save.bind(store);
    store.save = async (t) => {
      await write(t);
      throw new Error("flush failed after write");
    };
    await expect(performScopeUpgrade(auth, prev, "code", "v")).rejects.toThrow("flush failed");
    await flush();
    expect((await store.load())?.refreshToken).toBe("r2");
    expect(revoked(calls)).toEqual([]);
  });

  it("refuses and revokes the new token when the stored token changed during the exchange", async () => {
    const { auth, calls, store } = setup(grant(FULL.join(" ")));
    const prev = token();
    const other = token({ refreshToken: "r-other" });
    await store.save(other);
    const result = await performScopeUpgrade(auth, prev, "code", "v");
    expect(result).toEqual({ kind: "refused-account", reason: "different-account" });
    await flush();
    expect(await store.load()).toEqual(other);
    expect(revoked(calls)).toEqual([expect.stringContaining("Bearer new")]);
  });

  it("refuses when the connection was removed during the exchange", async () => {
    const { auth, calls, store } = setup(grant(FULL.join(" ")));
    const result = await performScopeUpgrade(auth, token(), "code", "v");
    expect(result).toEqual({ kind: "refused-account", reason: "not-connected" });
    await flush();
    expect(await store.load()).toBeNull();
    expect(revoked(calls)).toEqual([expect.stringContaining("Bearer new")]);
  });

  it("a refresh during the exchange (same refresh token) does not count as a change", async () => {
    const { auth, store } = setup(grant(FULL.join(" ")));
    const prev = token({ scopes: SYNC_ONLY });
    await store.save({ ...prev, accessToken: "refreshed", expiresAt: 99 });
    expect((await performScopeUpgrade(auth, prev, "code", "v")).kind).toBe("accepted");
  });

  it("a refused scope-losing upgrade leaves the step unchanged, so the user is guided again, not looped", async () => {
    const { auth, store } = setup(grant(SYNC_ONLY.join(" ")));
    const old = token({ scopes: SYNC_ONLY });
    await store.save(old);
    expect((await performScopeUpgrade(auth, old, "code", "v")).kind).toBe("refused-scopes");
    expect(sharingEnableStep(await store.load())).toBe("reconnect-once");
  });
});
