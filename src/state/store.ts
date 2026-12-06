import type { PresentFile } from "../engine/types";

/**
 * Per-device sync state ("base", PLAN.md section 6). Stored outside
 * data.json (IndexedDB in the real implementation) so that syncing the
 * config folder by other means can never overwrite one device's base with
 * another's.
 */
export interface BaseEntry extends PresentFile {
  /**
   * Cached plaintext body for markdown files (size-capped), used as the
   * merge base. Kept out of the entry hash: hash always describes the full
   * file content at the agreed state.
   */
  cachedBody?: Uint8Array;
  /** True when the remote side stores this file transformed (encrypted). */
  encrypted?: boolean;
}

export interface BaseStoreData {
  formatVersion: 1;
  /** Vault id of the connected remote, once known. */
  vaultId: string | null;
  /** Provider delta cursor, when the provider supports it. */
  cursor: string | null;
  /**
   * Account the base was built against, when the provider has account
   * identity (Dropbox). A base planned from one account's folder must
   * never be reused against another account's (audit A-4).
   */
  accountId?: string | null;
  entries: Record<string, BaseEntry>;
}

export interface BaseStore {
  load(): Promise<BaseStoreData | null>;
  /**
   * Optional read of the entry paths only. It must not change what a
   * later save() diffs against, which load() may (IndexedDbBaseStore
   * snapshots the entries it loads). Resolves null when there is no base
   * or it cannot be read. Used to answer "is this path known?" without
   * disturbing the working copy of a run.
   */
  loadKeys?(): Promise<ReadonlySet<string> | null>;
  save(data: BaseStoreData): Promise<void>;
  clear(): Promise<void>;
}

export function emptyBase(): BaseStoreData {
  // The entries record is prototype-free: file names are attacker-shaped
  // keys, and a plain object would treat "__proto__" as a prototype
  // write instead of data (audit A-8).
  return {
    formatVersion: 1,
    vaultId: null,
    cursor: null,
    accountId: null,
    entries: Object.create(null) as Record<string, BaseEntry>,
  };
}

/** Copy entries into a prototype-free record (see emptyBase). */
export function prototypeFreeEntries(
  entries: Record<string, BaseEntry>,
): Record<string, BaseEntry> {
  return Object.assign(
    Object.create(null) as Record<string, BaseEntry>,
    entries,
  );
}

/**
 * True when a stored base must be forgotten before use because it was
 * built against a different account than the current connection
 * (audit A-4). A base with no recorded account id — written before
 * account binding existed — counts as foreign when the connection
 * does have an identity: forgetting it costs one deletion-suppressed
 * initial integration, while trusting it could plan deletions from
 * another account's snapshot.
 */
export function baseNeedsAccountReset(
  base: BaseStoreData | null,
  accountId: string | undefined,
): boolean {
  if (!base || !accountId) return false;
  return base.accountId !== accountId;
}

/**
 * True only on a real identity change: the base was stamped with an
 * account and the connection is a different one. A null stored account
 * (legacy base, or one the first sync after connect has not stamped
 * yet) is "unknown", not "different", so it must not wipe per-device
 * state; an unknown current account cannot be compared either.
 */
export function accountBoundStateNeedsReset(
  storedAccountId: string | null | undefined,
  currentAccountId: string | null | undefined,
): boolean {
  if (!storedAccountId || !currentAccountId) return false;
  return storedAccountId !== currentAccountId;
}

/**
 * The base to keep after an account switch: entries and cursor are
 * dropped (they describe the old account's folder), but the vault id
 * is KEPT. The vault id is not snapshot data — it is the identity the
 * vault-mismatch halt compares the remote marker against, and wiping
 * it would disable that halt exactly when the new account's folder
 * might belong to a different vault (review round 2, N2). The
 * account id is left null; the next sync stamps the new one.
 */
export function baseForAccountSwitch(base: BaseStoreData): BaseStoreData {
  return { ...emptyBase(), vaultId: base.vaultId };
}

/** In-memory store for tests and dry runs. */
export class MemoryBaseStore implements BaseStore {
  private data: BaseStoreData | null = null;

  async load(): Promise<BaseStoreData | null> {
    if (!this.data) return null;
    const copy = structuredClone(this.data);
    // structuredClone returns a plain-prototype record; restore the
    // prototype-free entries record the engine relies on (audit A-8).
    copy.entries = prototypeFreeEntries(copy.entries);
    return copy;
  }

  async loadKeys(): Promise<ReadonlySet<string> | null> {
    return this.data ? new Set(Object.keys(this.data.entries)) : null;
  }

  async save(data: BaseStoreData): Promise<void> {
    const copy = structuredClone(data);
    copy.entries = prototypeFreeEntries(copy.entries);
    this.data = copy;
  }

  async clear(): Promise<void> {
    this.data = null;
  }
}
