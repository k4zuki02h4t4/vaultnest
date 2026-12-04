import { ProviderError } from "../provider";
import { headerOf, jsonOf, type HttpFunc } from "./http";

/**
 * Dropbox OAuth2 with PKCE (PLAN.md section 11). No client secret exists:
 * the plugin is a public client. The refresh token is the only long-lived
 * secret; the app stores it in Obsidian's SecretStorage via TokenStore.
 */

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
  accountId?: string;
  /**
   * Scopes granted to this token, as the token response reported them
   * (SHARE-SPEC 9.2). Undefined for tokens stored before 0.4.0.
   */
  scopes?: string[];
}

export interface TokenStore {
  load(): Promise<TokenSet | null>;
  save(tokens: TokenSet): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  private tokens: TokenSet | null = null;
  async load(): Promise<TokenSet | null> {
    return this.tokens;
  }
  async save(tokens: TokenSet): Promise<void> {
    this.tokens = tokens;
  }
  async clear(): Promise<void> {
    this.tokens = null;
  }
}

const AUTHORIZE_URL = "https://www.dropbox.com/oauth2/authorize";
const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
export const DROPBOX_SCOPES = [
  "files.metadata.read",
  "files.metadata.write",
  "files.content.read",
  "files.content.write",
  "account_info.read",
].join(" ");

/** Scopes the sharing feature adds on demand (SHARE-SPEC 9.2). */
export const SHARING_SCOPES = ["sharing.read", "sharing.write"];

/** True when the token was granted every scope in `needed`. */
export function hasScopes(tokens: TokenSet | null, needed: readonly string[]): boolean {
  const granted = tokens?.scopes;
  if (!granted) return false;
  return needed.every((s) => granted.includes(s));
}

/**
 * Whether a token from a scope upgrade may replace the stored one
 * (SHARE-SPEC 9.2): only with a connection to upgrade, and only for
 * the same Dropbox account. Both account IDs must be known: a missing
 * one cannot prove the account is the same, so it refuses (callers
 * fill missing IDs first, see DropboxAuth.checkUpgradeAccount).
 */
export function scopeUpgradeAllowed(previous: TokenSet | null, next: TokenSet): boolean {
  if (!previous) return false;
  if (!previous.accountId || !next.accountId) return false;
  return previous.accountId === next.accountId;
}

const CURRENT_ACCOUNT_URL = "https://api.dropboxapi.com/2/users/get_current_account";

function parseScopes(scope: unknown): string[] | undefined {
  if (typeof scope !== "string") return undefined;
  const list = scope.split(/\s+/).filter((s) => s !== "");
  return list.length > 0 ? list : undefined;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateCodeVerifier(): string {
  const bytes = new Uint8Array(48);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function codeChallengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/**
 * App key of the registered Dropbox app "VaultNest Obsidian" (App Folder
 * scope). With PKCE this is a public identifier, not a secret: it ships
 * inside the plugin and only identifies the app to Dropbox. Registered
 * by the developer; end users never enter it.
 */
export const DROPBOX_APP_KEY = "e8ruptmfa4tv8pk";

/**
 * Where Dropbox sends the user back after authorization: Obsidian's
 * protocol handler for this plugin. Must be registered verbatim in the
 * Dropbox app's Redirect URIs, or Dropbox rejects the authorize request.
 */
export const AUTH_REDIRECT_URI = "obsidian://vaultnest-auth";

export function buildAuthorizeUrl(
  appKey: string,
  challenge: string,
  state: string,
  extraScopes: readonly string[] = [],
): string {
  const scope = [DROPBOX_SCOPES, ...extraScopes].join(" ");
  const params = new URLSearchParams({
    client_id: appKey,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    token_access_type: "offline",
    scope,
    redirect_uri: AUTH_REDIRECT_URI,
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}


interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  account_id?: string;
  scope?: string;
}

export class DropboxAuth {
  constructor(
    private readonly appKey: string,
    private readonly http: HttpFunc,
    private readonly store: TokenStore,
  ) {}

  /** Exchange an authorization code (delivered via the obsidian://
   *  redirect) for tokens and persist them. The token request must
   *  repeat the same redirect_uri the code was issued for. */
  async exchangeCode(
    code: string,
    verifier: string,
    opts: { save?: boolean } = {},
  ): Promise<TokenSet> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: this.appKey,
      redirect_uri: AUTH_REDIRECT_URI,
    });
    const res = await this.postToken(body);
    const data = res as TokenResponse;
    if (!data.refresh_token) {
      throw new ProviderError("auth", "Dropbox did not return a refresh token");
    }
    const tokens: TokenSet = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      accountId: data.account_id,
      scopes: parseScopes(data.scope),
    };
    // A scope upgrade exchanges first and saves only after the caller
    // has checked the account did not change (SHARE-SPEC 9.2).
    if (opts.save !== false) await this.store.save(tokens);
    return tokens;
  }

  /**
   * The account a token belongs to, from users/get_current_account
   * (account_info.read is in the default scopes). Null when the lookup
   * fails or the answer carries no ID.
   */
  async lookupAccountId(access: string): Promise<string | null> {
    try {
      const res = await this.http({
        url: CURRENT_ACCOUNT_URL,
        method: "POST",
        headers: { Authorization: `Bearer ${access}` },
      });
      if (res.status < 200 || res.status >= 300) return null;
      const body = jsonOf(res) as { account_id?: unknown } | null;
      const id = body?.account_id;
      return typeof id === "string" && id !== "" ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * Account check for a scope upgrade (SHARE-SPEC 9.2), against the
   * token currently stored. An account ID missing on either side is
   * looked up with that token; if it still cannot be learned, the
   * upgrade is refused rather than assumed to be the same account.
   * `accountId` is the upgraded token's ID, to store with it.
   */
  async checkUpgradeAccount(next: TokenSet): Promise<{ allowed: boolean; accountId?: string }> {
    const stored = await this.store.load();
    if (!stored) return { allowed: false };
    let previousId = stored.accountId ?? null;
    if (!previousId) {
      try {
        // The store still holds the old token (the upgrade exchanged
        // with save: false), so this is the old connection's token.
        previousId = await this.lookupAccountId(await this.accessToken());
      } catch {
        previousId = null;
      }
    }
    const nextId = next.accountId ?? (await this.lookupAccountId(next.accessToken));
    const allowed = scopeUpgradeAllowed(
      { ...stored, accountId: previousId ?? undefined },
      { ...next, accountId: nextId ?? undefined },
    );
    return allowed && nextId ? { allowed, accountId: nextId } : { allowed: false };
  }

  /** Persist a token set obtained with exchangeCode(..., { save: false }). */
  async storeTokens(tokens: TokenSet): Promise<void> {
    await this.store.save(tokens);
  }

  /** A currently valid access token, refreshing when needed. */
  async accessToken(): Promise<string> {
    const tokens = await this.store.load();
    if (!tokens) throw new ProviderError("auth", "Dropbox is not connected");
    if (Date.now() < tokens.expiresAt - 30_000) return tokens.accessToken;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
      client_id: this.appKey,
    });
    const data = (await this.postToken(body)) as TokenResponse;
    const refreshed: TokenSet = {
      ...tokens,
      accessToken: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      scopes: parseScopes(data.scope) ?? tokens.scopes,
    };
    await this.store.save(refreshed);
    return refreshed.accessToken;
  }

  /**
   * Best-effort revocation of one access token at Dropbox (which also
   * kills its refresh token). Returns false when the attempt was made
   * and did not succeed — transport error or a non-2xx response, which
   * the HTTP layer does not throw on — so the caller can tell the
   * user the app may still be linked on Dropbox's side (audit A-5).
   */
  async revokeWithAccessToken(access: string): Promise<boolean> {
    try {
      const res = await this.http({
        url: "https://api.dropboxapi.com/2/auth/token/revoke",
        method: "POST",
        headers: { Authorization: `Bearer ${access}` },
      });
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  /**
   * Revoke a whole token set that is no longer the stored one (a
   * replaced connection). The set's stored access token is usually
   * expired, so mint a fresh one from its refresh token first, then
   * revoke that — revoking an access token closes its refresh token
   * too. Never touches the token store (review round 2, N3).
   */
  async revokeTokenSet(tokens: TokenSet): Promise<boolean> {
    try {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: this.appKey,
      });
      const data = (await this.postToken(body)) as TokenResponse;
      return this.revokeWithAccessToken(data.access_token);
    } catch {
      return false;
    }
  }

  /**
   * Revoke the stored token at Dropbox, then clear the local copy.
   * The local clear always happens — a failed revocation must not
   * trap the user in a connected state — and the return value reports
   * whether the server-side authorization is actually closed: true
   * when revoked or when nothing was stored, false when the attempt
   * failed (audit A-5).
   */
  async disconnect(): Promise<boolean> {
    const tokens = await this.store.load();
    let revoked = true;
    if (tokens) {
      try {
        // accessToken() refreshes first when the stored one expired.
        const access = await this.accessToken();
        revoked = await this.revokeWithAccessToken(access);
      } catch {
        revoked = false;
      }
    }
    await this.store.clear();
    return revoked;
  }

  private async postToken(body: URLSearchParams): Promise<unknown> {
    const res = await this.http({
      url: TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (res.status === 429) {
      const retry = Number(headerOf(res, "retry-after") ?? "1");
      throw new ProviderError("rate-limited", "Dropbox rate limit", retry * 1000);
    }
    if (res.status < 200 || res.status >= 300) {
      // Never include the body verbatim: token endpoints can echo secrets.
      throw new ProviderError("auth", `Dropbox token request failed (HTTP ${res.status})`);
    }
    return jsonOf(res);
  }
}
