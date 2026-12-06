import type { App } from "obsidian";
import type { TokenSet, TokenStore } from "../providers/dropbox/auth";

const SECRET_ID = "vaultnest-dropbox-tokens";

/** True when `v` has the shape of a stored TokenSet. */
export function isTokenSet(v: unknown): v is TokenSet {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const t = v as Record<string, unknown>;
  if (typeof t.accessToken !== "string" || t.accessToken.length === 0) return false;
  if (typeof t.refreshToken !== "string" || t.refreshToken.length === 0) return false;
  if (typeof t.expiresAt !== "number" || !Number.isFinite(t.expiresAt)) return false;
  if (t.accountId !== undefined && typeof t.accountId !== "string") return false;
  if (
    t.scopes !== undefined &&
    !(Array.isArray(t.scopes) && t.scopes.every((s) => typeof s === "string"))
  ) {
    return false;
  }
  return true;
}

/**
 * TokenStore over Obsidian's SecretStorage (PLAN.md section 11): the
 * refresh token never touches data.json or the vault.
 */
export class SecretStorageTokenStore implements TokenStore {
  constructor(private readonly app: App) {}

  async load(): Promise<TokenSet | null> {
    const raw = this.app.secretStorage.getSecret(SECRET_ID);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      // Shape-checked, not cast: a corrupt or foreign secret reads as
      // "not connected" (audit run-4 A4).
      return isTokenSet(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async save(tokens: TokenSet): Promise<void> {
    this.app.secretStorage.setSecret(SECRET_ID, JSON.stringify(tokens));
  }

  async clear(): Promise<void> {
    this.app.secretStorage.setSecret(SECRET_ID, "");
  }
}
