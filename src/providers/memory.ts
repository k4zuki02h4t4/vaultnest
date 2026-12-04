import { sha256Hex } from "../engine/hash";
import { normalizePath, pathKey } from "../engine/paths";
import { dropboxLinkKeyOf } from "./dropbox/link-key";
import {
  linksAtPath,
  ProviderError,
  type ChangeBatch,
  type LayoutOutcome,
  type ProviderCapabilities,
  type RemoteEntry,
  type ShareLink,
  type ShareLinks,
  type SyncProvider,
  type UploadExpectation,
} from "./provider";

interface StoredFile {
  bytes: Uint8Array;
  rev: string;
  /** Display path as seeded/uploaded (case preserved). */
  displayPath: string;
  /** File identity: kept by updates and moves, new on every create. */
  id: string;
}

export interface MemoryProviderOptions {
  /** Model a case-insensitive provider such as Dropbox. */
  caseInsensitive?: boolean;
  /** Model a provider whose deletes cannot be undone. */
  trash?: boolean;
  /** Model a provider without a move operation. */
  noMove?: boolean;
  /** Model a provider without share links. */
  noSharing?: boolean;
}

interface FakeLink {
  linkId: string;
  rlkey: string;
  audience: ShareLink["audience"];
  expires?: string;
  /** Edit links are never returned by ShareLinks (SHARE-SPEC 8). */
  access: "viewer" | "editor";
}

/**
 * In-memory fake provider. Exists from day one so the provider boundary is
 * always validated against two implementations (PLAN.md section 5.2), and
 * so engine tests can inject failures (PLAN.md section 15).
 *
 * Files carry an identity, and share links hang off the identity, which
 * reproduces what was verified on Dropbox (SHARE-SPEC 11.1): a move
 * keeps the link while the URL's name segment follows the new name (V1);
 * a deleted file shows no link (V2); restoring it from the trash brings
 * the same link back (V3); ensureLink on a linked file returns the
 * existing link (V5); re-uploading a deleted file's content creates a
 * new identity without the link (U1).
 */
export class MemoryProvider implements SyncProvider {
  readonly id = "memory";
  readonly capabilities: ProviderCapabilities;
  readonly sharing?: ShareLinks;
  readonly move?: (from: string, to: string) => Promise<{ rev?: string }>;

  private files = new Map<string, StoredFile>();
  /** Deleted files by key, newest last, restorable like a trash. */
  private trashBin = new Map<string, StoredFile[]>();
  private revCounter = 0;
  private idCounter = 0;
  private linkCounter = 0;
  private failureQueue: ProviderError[] = [];
  private callCount = 0;
  private failAtCall: { at: number; error: ProviderError } | null = null;
  private readonly caseInsensitive: boolean;
  /** Links by file identity. */
  readonly links = new Map<string, FakeLink[]>();
  /** Errors to throw from the next sharing calls, by method. */
  readonly sharingFailures: Partial<Record<keyof ShareLinks, ProviderError[]>> = {};
  /** Make the next move call fail with this error. */
  moveFailure: ProviderError | null = null;
  /** Test hook run inside a move, after the source is confirmed (the race window). */
  moveHook: ((from: string, to: string) => Promise<void>) | null = null;
  /** Number of sharing calls by method, for assertions. */
  readonly sharingCalls: Record<string, number> = {};

  constructor(options: MemoryProviderOptions = {}) {
    this.caseInsensitive = options.caseInsensitive ?? false;
    this.capabilities = {
      deltaCursor: false,
      conditionalWrite: true,
      revisions: false,
      trash: options.trash ?? true,
      caseInsensitivePaths: this.caseInsensitive,
    };
    if (!options.noMove) this.move = (from, to) => this.moveFile(from, to);
    if (!options.noSharing) this.sharing = this.makeSharing();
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
    const existing = this.files.get(this.keyOf(path));
    this.files.set(this.keyOf(path), {
      bytes: new Uint8Array(bytes),
      rev,
      displayPath: normalizePath(path),
      id: existing?.id ?? this.nextId(),
    });
    return rev;
  }

  /** Test helper: read what is stored, if anything. */
  peek(path: string): { bytes: Uint8Array; rev: string; id: string } | null {
    const f = this.files.get(this.keyOf(path));
    return f ? { bytes: new Uint8Array(f.bytes), rev: f.rev, id: f.id } : null;
  }

  /** Test helper: a move done outside the engine (Dropbox web rename). */
  rename(from: string, to: string): void {
    const f = this.files.get(this.keyOf(from));
    if (!f) throw new Error(`no such file: ${from}`);
    this.files.delete(this.keyOf(from));
    this.files.set(this.keyOf(to), { ...f, displayPath: normalizePath(to), rev: this.nextRev() });
  }

  /** Test helper: delete into the trash outside the engine (Dropbox web). */
  trashFile(path: string): void {
    const key = this.keyOf(path);
    const f = this.files.get(key);
    if (!f) throw new Error(`no such file: ${path}`);
    this.files.delete(key);
    this.trashBin.set(key, [...(this.trashBin.get(key) ?? []), f]);
  }

  /** Test helper: the web's "restore from deleted files" (V3). */
  restore(path: string): void {
    const key = this.keyOf(path);
    const stack = this.trashBin.get(key);
    const f = stack?.pop();
    if (!f) throw new Error(`nothing to restore at ${path}`);
    this.files.set(key, { ...f, rev: this.nextRev() });
  }

  /** Test helper: a link made outside Vault nest (Dropbox web). */
  addLink(path: string, opts: Partial<Omit<FakeLink, "linkId" | "rlkey">> = {}): ShareLink {
    const f = this.files.get(this.keyOf(path));
    if (!f) throw new Error(`no such file: ${path}`);
    const link = this.newLink(opts);
    this.links.set(f.id, [...(this.links.get(f.id) ?? []), link]);
    return this.toShareLink(f, link);
  }

  /** Test helper: delete a file's links on the provider side (case 3). */
  removeLinks(path: string): void {
    const f = this.files.get(this.keyOf(path));
    if (f) this.links.delete(f.id);
  }

  /** Test helper: the view links currently on a file. */
  linksOf(path: string): ShareLink[] {
    const f = this.files.get(this.keyOf(path));
    if (!f) return [];
    return (this.links.get(f.id) ?? [])
      .filter((l) => l.access === "viewer")
      .map((l) => this.toShareLink(f, l));
  }

  private nextRev(): string {
    this.revCounter += 1;
    return `rev-${this.revCounter}`;
  }

  private nextId(): string {
    this.idCounter += 1;
    return `id:${this.idCounter}`;
  }

  private newLink(opts: Partial<Omit<FakeLink, "linkId" | "rlkey">> = {}): FakeLink {
    this.linkCounter += 1;
    return {
      linkId: `L${this.linkCounter}abc`,
      rlkey: `rk${this.linkCounter}`,
      audience: opts.audience ?? "public",
      expires: opts.expires,
      access: opts.access ?? "viewer",
    };
  }

  private toShareLink(f: StoredFile, l: FakeLink): ShareLink {
    const name = f.displayPath.split("/").pop() ?? f.displayPath;
    return {
      url: `https://www.dropbox.com/scl/fi/${l.linkId}/${encodeURIComponent(name)}?rlkey=${l.rlkey}&dl=0`,
      key: `${l.linkId}:${l.rlkey}`,
      path: f.displayPath,
      audience: l.audience,
      ...(l.expires ? { expires: l.expires } : {}),
    };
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

  private sharingFail(method: keyof ShareLinks): void {
    this.sharingCalls[method] = (this.sharingCalls[method] ?? 0) + 1;
    const err = this.sharingFailures[method]?.shift();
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
    this.files.set(key, {
      bytes: new Uint8Array(bytes),
      rev,
      displayPath: normalizePath(path),
      id: existing?.id ?? this.nextId(),
    });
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
    this.trashBin.set(key, [...(this.trashBin.get(key) ?? []), existing]);
  }

  /** Number of move calls made, for assertions. */
  moveCalls = 0;

  private async moveFile(from: string, to: string): Promise<{ rev?: string }> {
    this.maybeFail();
    this.moveCalls += 1;
    if (this.moveFailure) {
      const err = this.moveFailure;
      this.moveFailure = null;
      throw err;
    }
    const fromKey = this.keyOf(from);
    if (!this.files.get(fromKey)) throw new ProviderError("not-found", `no such remote file: ${from}`);
    if (this.moveHook) await this.moveHook(from, to);
    // Re-read: the hook may have replaced the file (a peer edit).
    const f = this.files.get(fromKey);
    if (!f) throw new ProviderError("not-found", `no such remote file: ${from}`);
    const toKey = this.keyOf(to);
    if (toKey !== fromKey && this.files.has(toKey)) {
      throw new ProviderError("already-exists", `remote file already exists: ${to}`);
    }
    this.files.delete(fromKey);
    // Like Dropbox, a move keeps the file's rev.
    this.files.set(toKey, { ...f, displayPath: normalizePath(to) });
    return { rev: f.rev };
  }

  private makeSharing(): ShareLinks {
    const viewLinksOf = (f: StoredFile): ShareLink[] =>
      (this.links.get(f.id) ?? [])
        .filter((l) => l.access === "viewer")
        .map((l) => this.toShareLink(f, l));
    return {
      ensureLink: async (path) => {
        this.sharingFail("ensureLink");
        const f = this.files.get(this.keyOf(path));
        if (!f) throw new ProviderError("not-found", `no such remote file: ${path}`);
        const existing = viewLinksOf(f)[0];
        if (existing) return existing; // V5
        const link = this.newLink();
        this.links.set(f.id, [...(this.links.get(f.id) ?? []), link]);
        return this.toShareLink(f, link);
      },
      listLinks: async () => {
        this.sharingFail("listLinks");
        const out: ShareLink[] = [];
        for (const f of this.files.values()) out.push(...viewLinksOf(f));
        return out;
      },
      listLinksForFile: async (path) => {
        this.sharingFail("listLinksForFile");
        const f = this.files.get(this.keyOf(path));
        return f ? linksAtPath(viewLinksOf(f), path, this.caseInsensitive) : [];
      },
      revokeLink: async (link) => {
        this.sharingFail("revokeLink");
        for (const [id, list] of this.links) {
          const kept = list.filter((l) => `${l.linkId}:${l.rlkey}` !== link.key);
          if (kept.length !== list.length) this.links.set(id, kept);
        }
      },
      linkKeyOf: (url) => dropboxLinkKeyOf(url),
    };
  }
}
