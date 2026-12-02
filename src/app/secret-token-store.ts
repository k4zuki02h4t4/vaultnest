import type { App } from "obsidian";
import type { TokenSet, TokenStore } from "../providers/dropbox/auth";

const SECRET_ID = "vaultnest-dropbox-tokens";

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
      return JSON.parse(raw) as TokenSet;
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
