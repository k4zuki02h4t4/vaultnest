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
}
