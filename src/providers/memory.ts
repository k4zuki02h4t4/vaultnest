import { sha256Hex } from "../engine/hash";
import { normalizePath, pathKey } from "../engine/paths";
import {
  ProviderError,
  type ChangeBatch,
  type LayoutOutcome,
  type ProviderCapabilities,
  type RemoteEntry,
  type SyncProvider,
  type UploadExpectation,
} from "./provider";

interface StoredFile {
  bytes: Uint8Array;
  rev: string;
  /** Display path as seeded/uploaded (case preserved). */
  displayPath: string;
}

export interface MemoryProviderOptions {
  /** Model a case-insensitive provider such as Dropbox. */
  caseInsensitive?: boolean;
  /** Model a provider whose deletes cannot be undone. */
  trash?: boolean;
}

/**
 * In-memory fake provider. Exists from day one so the provider boundary is
 * always validated against two implementations (PLAN.md section 5.2), and
 * so engine tests can inject failures (PLAN.md section 15).
 */
export class MemoryProvider implements SyncProvider {
  readonly id = "memory";
  readonly capabilities: ProviderCapabilities;

  private files = new Map<string, StoredFile>();
  private revCounter = 0;
  private failureQueue: ProviderError[] = [];
  private callCount = 0;
  private failAtCall: { at: number; error: ProviderError } | null = null;
  private readonly caseInsensitive: boolean;

  constructor(options: MemoryProviderOptions = {}) {
    this.caseInsensitive = options.caseInsensitive ?? false;
    this.capabilities = {
      deltaCursor: false,
      conditionalWrite: true,
      revisions: false,
      trash: options.trash ?? true,
      caseInsensitivePaths: this.caseInsensitive,
    };
  }

  private keyOf(path: string): string {
    return this.caseInsensitive ? pathKey(path) : normalizePath(path);
  }

  /** Make the next provider call throw the given error (fault injection). */
  injectFailure(error: ProviderError): void {
    this.failureQueue.push(error);
  }

  /** Throw the given error on the Nth provider call from now (1-based). */
  failOnCall(n: number, error: ProviderError): void {
    this.failAtCall = { at: this.callCount + n, error };
  }

  /** Test helper: place a file directly, bypassing expectations. */
  seed(path: string, bytes: Uint8Array): string {
    const rev = this.nextRev();
    this.files.set(this.keyOf(path), {
      bytes: new Uint8Array(bytes),
      rev,
      displayPath: normalizePath(path),
    });
    return rev;
  }

  /** Test helper: read what is stored, if anything. */
  peek(path: string): { bytes: Uint8Array; rev: string } | null {
    const f = this.files.get(this.keyOf(path));
    return f ? { bytes: new Uint8Array(f.bytes), rev: f.rev } : null;
  }

  private nextRev(): string {
    this.revCounter += 1;
    return `rev-${this.revCounter}`;
  }

  private maybeFail(): void {
    this.callCount += 1;
    if (this.failAtCall && this.callCount === this.failAtCall.at) {
      const { error } = this.failAtCall;
      this.failAtCall = null;
      throw error;
    }
    const err = this.failureQueue.shift();
    if (err) throw err;
  }

  /** The fake models an already-scoped store: no layout work exists. */
  async prepareLayout(): Promise<LayoutOutcome> {
    return { status: "ready" };
  }

  async listAll(): Promise<RemoteEntry[]> {
    this.maybeFail();
    const out: RemoteEntry[] = [];
    for (const f of this.files.values()) {
      out.push({
        path: f.displayPath,
        rev: f.rev,
        size: f.bytes.byteLength,
        providerHash: await sha256Hex(f.bytes),
      });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async listChanges(_cursor: string | null): Promise<ChangeBatch> {
    // The fake has no cursor support; callers must fall back to listAll.
    const entries = await this.listAll();
    return { entries, deleted: [], cursor: "memory", reset: true };
  }

  async download(path: string): Promise<{ bytes: Uint8Array; rev?: string }> {
    this.maybeFail();
    const f = this.files.get(this.keyOf(path));
    if (!f) throw new ProviderError("not-found", `no such remote file: ${path}`);
    return { bytes: new Uint8Array(f.bytes), rev: f.rev };
  }

  async upload(
    path: string,
    bytes: Uint8Array,
    expect: UploadExpectation,
  ): Promise<{ rev?: string }> {
    this.maybeFail();
    const key = this.keyOf(path);
    const existing = this.files.get(key);
    if (expect.mode === "create" && existing) {
      throw new ProviderError("already-exists", `remote file already exists: ${path}`);
    }
    if (expect.mode === "match") {
      if (!existing) {
        throw new ProviderError("not-found", `cannot update a missing remote file: ${path}`);
      }
      if (expect.rev !== undefined && existing.rev !== expect.rev) {
        throw new ProviderError("rev-mismatch", `remote file changed since plan: ${path}`);
      }
    }
    const rev = this.nextRev();
    this.files.set(key, { bytes: new Uint8Array(bytes), rev, displayPath: normalizePath(path) });
    return { rev };
  }

  async getRev(path: string): Promise<string | undefined> {
    this.maybeFail();
    return this.files.get(this.keyOf(path))?.rev;
  }

  async delete(path: string, expectRev?: string): Promise<void> {
    this.maybeFail();
    const key = this.keyOf(path);
    const existing = this.files.get(key);
    if (!existing) throw new ProviderError("not-found", `no such remote file: ${path}`);
    if (expectRev !== undefined && existing.rev !== expectRev) {
      throw new ProviderError("rev-mismatch", `remote file changed since plan: ${path}`);
    }
    this.files.delete(key);
  }
}
