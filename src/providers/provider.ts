/**
 * The provider boundary (PLAN.md section 5.3). The engine only ever talks
 * to this interface; provider differences (auth, id vs path addressing,
 * hash algorithms) are contained inside each implementation.
 *
 * Implementations are compiled in statically as modules. Runtime loading of
 * external provider code is intentionally not supported (review policy and
 * safety: a broken provider must never be able to corrupt the engine).
 */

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
  | "unknown";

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

export interface SyncProvider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;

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
}
