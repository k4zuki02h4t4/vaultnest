import {
  buildAuthorizeUrl,
  codeChallengeFor,
  generateCodeVerifier,
  generateOAuthState,
  hasScopes,
  scopeUpgradeAllowed,
  SHARING_SCOPES,
  type DropboxAuth,
  type TokenSet,
} from "../providers/dropbox/auth";

/**
 * Authorization glue for the connect flow and the sharing migration
 * fallback (SHARE-SPEC 9.2). Kept free of Obsidian so it can be tested.
 */

/** Why a PKCE flow was started. */
export type AuthPurpose = "connect" | "sharing-scope";

export interface PendingAuth {
  verifier: string;
  state: string;
  purpose: AuthPurpose;
  /**
   * Continue the enable-sharing flow once this authorization completes.
   * It lives in the pending flow, so abandoning, replacing or finishing
   * the flow discards the intent with it.
   */
  continueEnable: boolean;
  /** Which enable flow the intent belongs to (the busy label), enable or resume. */
  enableKind: EnableKind;
}

/** The two flows that finish through finishEnableSharing. */
export type EnableKind = "sharing-enable" | "sharing-resume";

/**
 * Start a PKCE flow. Both purposes request the identical full scope set
 * (buildAuthorizeUrl takes no scope argument); only `purpose` differs,
 * and it decides how the returned code is completed.
 */
export async function startAuthorization(
  purpose: AuthPurpose,
  appKey: string,
  opts: { continueEnable?: boolean; enableKind?: EnableKind } = {},
): Promise<{ pending: PendingAuth; url: string }> {
  const verifier = generateCodeVerifier();
  const state = generateOAuthState();
  const url = buildAuthorizeUrl(appKey, await codeChallengeFor(verifier), state);
  return {
    pending: {
      verifier,
      state,
      purpose,
      continueEnable: opts.continueEnable === true,
      enableKind: opts.enableKind ?? "sharing-enable",
    },
    url,
  };
}

/**
 * How enabling sharing continues:
 * - "local": the stored token already has the sharing scopes (the normal
 *   case, no authorization at all);
 * - "not-connected": nothing is stored, so connect first;
 * - "disconnect-reconnect": a legacy token with no account ID and no
 *   sharing scopes. The same-account check can never pass for it, so a
 *   browser round trip would be doomed; disconnect and connect again;
 * - "reconnect-once": a token granted before sharing scopes joined the
 *   connect step (or with no scope record): one migration re-authorization.
 */
export type SharingEnableStep =
  | "local"
  | "not-connected"
  | "disconnect-reconnect"
  | "reconnect-once";

export function sharingEnableStep(tokens: TokenSet | null): SharingEnableStep {
  if (!tokens) return "not-connected";
  if (hasScopes(tokens, SHARING_SCOPES)) return "local";
  if (!tokens.accountId) return "disconnect-reconnect";
  return "reconnect-once";
}

/** Why an upgrade was refused for the account (decides the notice copy). */
export type AccountRefusal =
  | "not-connected"
  | "previous-account-unknown"
  | "new-account-unconfirmed"
  | "different-account";

export type UpgradeDecision =
  | { kind: "accept" }
  | { kind: "refuse-account"; reason: AccountRefusal }
  /** The new token lacks the sharing scopes, or drops a known old scope. */
  | { kind: "refuse-scopes" };

/**
 * Whether a re-authorized token may replace the stored one (9.2): same
 * account, the sharing scopes granted, and no scope the old token is
 * known to have lost. Scope lists are compared only when both sides are
 * recorded; an unrecorded old list does not by itself refuse.
 */
export function decideScopeUpgrade(previous: TokenSet | null, next: TokenSet): UpgradeDecision {
  if (!scopeUpgradeAllowed(previous, next)) {
    let reason: AccountRefusal = "different-account";
    if (!previous) reason = "not-connected";
    else if (!previous.accountId) reason = "previous-account-unknown";
    else if (!next.accountId) reason = "new-account-unconfirmed";
    return { kind: "refuse-account", reason };
  }
  if (!hasScopes(next, SHARING_SCOPES)) return { kind: "refuse-scopes" };
  const had = previous?.scopes;
  const has = next.scopes;
  if (had && has && had.some((s) => !has.includes(s))) return { kind: "refuse-scopes" };
  return { kind: "accept" };
}

export type UpgradeResult =
  | {
      kind: "accepted";
      tokens: TokenSet;
      /** Revocation of the replaced token, or null when nothing was replaced. */
      oldRevoked: Promise<boolean> | null;
    }
  | { kind: "refused-account"; reason: AccountRefusal }
  | { kind: "refused-scopes" };

function sameConnection(a: TokenSet | null, b: TokenSet | null): boolean {
  if (!a || !b) return a === b;
  return a.refreshToken === b.refreshToken && a.accountId === b.accountId;
}

/**
 * Run the migration re-authorization: exchange the code without saving,
 * decide, then either store the new token (and revoke the replaced one)
 * or revoke the NEW token and leave the stored connection untouched.
 * `previous` is the token the caller loaded once; the decision and the
 * revocation act on that same value. Throws when the exchange fails or
 * the new token could not be stored (the new token is revoked first).
 */
export async function performScopeUpgrade(
  auth: DropboxAuth,
  previous: TokenSet | null,
  code: string,
  verifier: string,
): Promise<UpgradeResult> {
  const next = await auth.exchangeCode(code, verifier, { save: false });
  const decision = decideScopeUpgrade(previous, next);
  if (decision.kind !== "accept" || !previous) {
    void auth.revokeWithAccessToken(next.accessToken);
    if (decision.kind === "refuse-scopes") return { kind: "refused-scopes" };
    return {
      kind: "refused-account",
      reason: decision.kind === "refuse-account" ? decision.reason : "not-connected",
    };
  }
  // The exchange waited on the network: a disconnect or reconnect in
  // the meantime would make `previous` stale. Re-read right before
  // saving and refuse (revoking the NEW token) when the stored token
  // is no longer the one the decision was made with. A refresh in the
  // meantime keeps the refresh token, so it still matches.
  const current = await auth.loadTokens();
  if (!sameConnection(current, previous)) {
    void auth.revokeWithAccessToken(next.accessToken);
    return { kind: "refused-account", reason: current ? "different-account" : "not-connected" };
  }
  try {
    await auth.storeTokens(next);
  } catch (e) {
    // The store may have written the new token before throwing: revoke
    // it only when the store does not hold it now.
    // An unreadable store means unknown state: do not revoke what may be live.
    const stored = await auth.loadTokens().catch(() => next);
    if (stored?.refreshToken !== next.refreshToken) {
      void auth.revokeWithAccessToken(next.accessToken);
    }
    throw e;
  }
  const oldRevoked =
    previous.refreshToken !== next.refreshToken ? auth.revokeTokenSet(previous) : null;
  return { kind: "accepted", tokens: next, oldRevoked };
}
