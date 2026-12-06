/**
 * The provider boundary (PLAN.md section 5.3). The engine only ever talks
 * to this interface; provider differences (auth, id vs path addressing,
 * hash algorithms) are contained inside each implementation.
 *
 * Implementations are compiled in statically as modules. Runtime loading of
 * external provider code is intentionally not supported (review policy and
 * safety: a broken provider must never be able to corrupt the engine).
 */

import { normalizePath, pathKey } from "../engine/paths";

export interface RemoteEntry {
  /** Display path (case preserved), vault-relative. */
  path: string;
  rev?: string;
  size: number;
  /** Provider-side hash, usable only as a download-skip optimization. */
  providerHash?: string;
}

export interface ChangeBatch {
  entries: RemoteEntry[];
  /** Provider display paths deleted since the cursor (the engine normalizes). */
  deleted: string[];
  cursor: string;
  /** True when the cursor was invalid and a full listing is required. */
  reset: boolean;
}

export type UploadExpectation = { mode: "create" } | { mode: "match"; rev?: string };

export interface ProviderCapabilities {
  deltaCursor: boolean;
  conditionalWrite: boolean;
  revisions: boolean;
  /** Deletes can be undone on the provider side (trash / version history). */
  trash: boolean;
  /** Paths differing only in letter case are the same file (Dropbox). */
  caseInsensitivePaths: boolean;
  maxSingleUpload?: number;
}

export type ProviderErrorCode =
  | "rev-mismatch"
  | "already-exists"
  | "not-found"
  | "auth"
  | "rate-limited"
  | "network"
  /** The delta cursor is invalid; a full re-listing is required. */
  | "reset"
  /** Provider-internal write conflict; upload() refines it by expectation. */
  | "conflict"
  /**
   * The token lacks a scope the call needs (Dropbox answers 401 with
   * missing_scope). Distinct from "auth": the connection still works
   * for sync; only the feature needing the scope must stop
   * (SHARE-SPEC 9.2).
   */
  | "missing-scope"
  /**
   * A temporary provider-side failure (HTTP 5xx, Dropbox
   * too_many_write_operations / internal_error): retrying later may
   * succeed, so callers must not take an irreversible fallback on it
   * (MOVE-SPEC 4.2).
   */
  | "transient"
  | "unknown";

/** Bounds for a server-supplied retry delay (audit run-4 A1). */
export const MIN_RETRY_MS = 1000;
export const MAX_RETRY_MS = 3_600_000;

/**
 * Clamps a retry delay to [1 s, 1 h]. A non-finite value (an HTTP-date
 * Retry-After parses to NaN, garbage too) falls back to the minimum, so
 * a timer can never fire at once or overflow setTimeout's 2^31 ms limit.
 */
export function clampRetryMs(ms: number): number {
  if (!Number.isFinite(ms)) return MIN_RETRY_MS;
  return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, ms));
}

export class ProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * Result of a provider's remote-layout preparation (0.2.0 folder
 * layout). Providers that scope a vault into a subfolder of a shared
 * storage root implement prepareLayout; the rest need nothing.
 */
export type LayoutOutcome =
  | { status: "ready" }
  /** Legacy root-level content was moved into the vault's folder. */
  | { status: "migrated" }
  /**
   * The caller's shouldStop fired mid-preparation: the layout is
   * left unsettled (an interrupted migration resumes on a later
   * run), and the caller abandons the run without surfacing a halt.
   */
  | { status: "stopped" }
  | {
      status: "halt";
      /**
       * foreign-root: content belonging to another vault (or written
       * by the pre-folder layout for a vault this device cannot prove
       * is its own) sits at the storage root. renamed: this vault's
       * marker was found under a different folder than the current
       * vault name produces (the vault was probably renamed).
       * blocked: a name conflict in the storage prevents settling
       * the layout (e.g. a file sits where the vault's folder must
       * go); the user can resolve it in the storage UI.
       */
      reason: "foreign-root" | "renamed" | "blocked";
      foundFolder?: string;
    };

export interface SyncProvider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;

  /**
   * One-time-per-instance layout preparation, called by the service
   * before the first plan of a run: migrate a legacy layout into the
   * vault's folder, or report a layout state the sync must not touch.
   * expectedVaultId is the vault id this device remembers, or null
   * when it has never synced. Optional: providers without a shared
   * storage root omit it.
   */
  prepareLayout?(
    expectedVaultId: string | null,
    shouldStop?: () => boolean,
  ): Promise<LayoutOutcome>;

  listAll(): Promise<RemoteEntry[]>;
  listChanges(cursor: string | null): Promise<ChangeBatch>;
  download(path: string): Promise<{ bytes: Uint8Array; rev?: string }>;
  upload(
    path: string,
    bytes: Uint8Array,
    expect: UploadExpectation,
  ): Promise<{ rev?: string }>;
  delete(path: string, expectRev?: string): Promise<void>;
  /**
   * The file's current rev, read fresh from the provider (never from a
   * cache), or undefined when the file is absent. Used where a stale
   * rev would defeat a safety check (executor delete-remote, audit
   * A-1). Optional: callers fall back to download() when absent.
   */
  getRev?(path: string): Promise<string | undefined>;
  /**
   * Move a file, keeping its identity (review/MOVE-SPEC.md 5): throws
   * already-exists when `to` is taken and not-found when `from` is
   * gone. Optional: without it, renames stay upload + delete.
   */
  move?(from: string, to: string): Promise<{ rev?: string }>;
  /**
   * Public share links (SHARE-SPEC chapter 8). The presence of this
   * member is the capability; providers without sharing omit it.
   */
  readonly sharing?: ShareLinks;
}

/** A view link attached to one file of this vault (SHARE-SPEC 8). */
export interface ShareLink {
  /** The current URL as the provider reports it. Secret: never log. */
  url: string;
  /** Link identity (the same value linkKeyOf returns for its URL). */
  key: string;
  /** Vault-relative path of the file the link is attached to. */
  path: string;
  /** The audience actually applied. */
  audience: "public" | "team-only" | "other";
  /** Expiry time (ISO 8601), when the link has one. */
  expires?: string;
}

/**
 * Provider-neutral share-link operations (SHARE-SPEC chapter 8).
 * Paths are vault-relative and matched per the provider's
 * caseInsensitivePaths. Implementations never return links outside
 * this vault's folder, folder links, or edit links. A listing that
 * fails part-way throws; partial results are never returned (R0).
 */
export interface ShareLinks {
  /** Idempotent: returns the file's existing view link, or creates one. */
  ensureLink(path: string): Promise<ShareLink>;
  /** Every view link on this vault's files, all pages. */
  listLinks(): Promise<ShareLink[]>;
  /**
   * Re-check one file's own links (never its parent folders'). Every
   * returned link's `path` must match `path` (per caseInsensitivePaths):
   * R8 adopts what this returns, so a folder's or another file's link
   * must never come back (SHARE-SPEC 8). See `linksAtPath`.
   */
  listLinksForFile(path: string): Promise<ShareLink[]>;
  /** Revoke a link; an already-gone link counts as success. */
  revokeLink(link: ShareLink): Promise<void>;
  /** Link identity from a URL, or null when the URL is not this provider's link. */
  linkKeyOf(url: string): string | null;
}

/**
 * The listLinksForFile contract (SHARE-SPEC 8): keep only the links
 * whose own path is the queried path, compared per the provider's
 * caseInsensitivePaths. Providers run their per-file results through
 * this, so a folder's link or another file's link can never reach R8.
 */
export function linksAtPath(
  links: readonly ShareLink[],
  path: string,
  caseInsensitive: boolean,
): ShareLink[] {
  const keyOf = (p: string): string => (caseInsensitive ? pathKey(p) : normalizePath(p));
  const want = keyOf(path);
  return links.filter((l) => keyOf(l.path) === want);
}
