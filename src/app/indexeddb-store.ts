import { emptyBase, type BaseEntry, type BaseStore, type BaseStoreData } from "../state/store";

const META_STORE = "meta";
const ENTRY_STORE = "entries";
const META_KEY = "base";

/**
 * IndexedDB reports failures as DOMException, which is not an Error
 * instance. Wrap it (kept as the cause) so every rejection from this
 * store is an Error, as callers and linters expect.
 */
function asError(error: DOMException | null, message: string): Error {
  return error
    ? new Error(`${message}: ${error.name}: ${error.message}`, { cause: error })
    : new Error(message);
}

interface BaseMeta {
  formatVersion: 1;
  vaultId: string | null;
  cursor: string | null;
  /** Account the base was built against (audit A-4); absent in bases
   *  written before account binding existed. */
  accountId?: string | null;
}

const isStringOrNull = (v: unknown): boolean => v === null || typeof v === "string";

export function isBaseMeta(v: unknown): v is BaseMeta {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const m = v as Record<string, unknown>;
  return (
    m.formatVersion === 1 &&
    isStringOrNull(m.vaultId) &&
    isStringOrNull(m.cursor) &&
    (m.accountId === undefined || isStringOrNull(m.accountId))
  );
}

/** Realm-safe: a Uint8Array from another JS realm fails `instanceof`. */
function isUint8Array(v: unknown): boolean {
  return ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === "[object Uint8Array]";
}

export function isBaseEntry(v: unknown): v is BaseEntry {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.hash === "string" &&
    typeof e.size === "number" &&
    Number.isFinite(e.size) &&
    (e.rev === undefined || typeof e.rev === "string") &&
    (e.mtime === undefined || (typeof e.mtime === "number" && Number.isFinite(e.mtime))) &&
    (e.cachedBody === undefined || isUint8Array(e.cachedBody)) &&
    (e.encrypted === undefined || typeof e.encrypted === "boolean")
  );
}

/**
 * BaseStore backed by IndexedDB (PLAN.md section 6): per-device, outside
 * data.json, and outside the vault so nothing else can sync it away.
 *
 * The database name carries a per-vault instance id: every vault on a
 * device shares one origin, so a fixed name would leak one vault's base
 * into another (review N7). Entries are stored as individual records and
 * save() writes only the diff against the last saved snapshot, so the
 * per-operation commits the executor makes stay cheap on large vaults
 * (review N11).
 *
 * If IndexedDB is unavailable the store degrades to memory-only; losing
 * the base is safe by design (the next sync falls back to the
 * no-deletion initial-integration mode, invariant I5).
 */
export class IndexedDbBaseStore implements BaseStore {
  private memoryFallback: BaseStoreData | null = null;
  private useMemory = false;
  /** Snapshot of what IndexedDB currently holds, for diff writes. A copy
   *  of the key set: callers keep mutating their working object. */
  private savedEntries = new Map<string, BaseEntry>();
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly dbName: string) {}

  async load(): Promise<BaseStoreData | null> {
    return this.loadAttempt(false);
  }

  private async loadAttempt(retried: boolean): Promise<BaseStoreData | null> {
    if (this.useMemory) return this.memoryFallback;
    try {
      const db = await this.open();
      const meta = await this.get<unknown>(db, META_STORE, META_KEY);
      if (meta === undefined) return null;
      const { entries, corrupt } = await this.getAllEntries(db);
      // Shape-checked, not cast (audit run-4 A4): a corrupt record is
      // wiped so it cannot resurface; the next sync falls back to the
      // no-deletion initial integration.
      if (!isBaseMeta(meta)) {
        await this.clear();
        return null;
      }
      if (corrupt) {
        // Only the entries are bad: keep the vault id, which the
        // vault-mismatch halt compares the remote marker against.
        // Dropping it would make the next sync adopt the remote's id.
        await this.resetKeepingVaultId(db, meta.vaultId);
        return { ...emptyBase(), vaultId: meta.vaultId };
      }
      this.savedEntries = new Map(Object.entries(entries));
      return {
        formatVersion: 1,
        vaultId: meta.vaultId,
        cursor: meta.cursor,
        accountId: meta.accountId ?? null,
        entries,
      };
    } catch {
      // One retry on a fresh connection before degrading (review R5-L4).
      if (!retried) {
        this.dbPromise = null;
        return this.loadAttempt(true);
      }
      this.enterMemoryFallback();
      return this.memoryFallback;
    }
  }

  /**
   * The entry paths only. Unlike load() this leaves `savedEntries`
   * alone (the next save would otherwise rewrite every entry once) and
   * never switches the store to its memory fallback: a failure is just
   * "unknown" (null).
   */
  async loadKeys(): Promise<ReadonlySet<string> | null> {
    if (this.useMemory) {
      return this.memoryFallback ? new Set(Object.keys(this.memoryFallback.entries)) : null;
    }
    try {
      const db = await this.open();
      const meta = await this.get<BaseMeta>(db, META_STORE, META_KEY);
      if (!meta) return null;
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = db.transaction(ENTRY_STORE, "readonly").objectStore(ENTRY_STORE).getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(asError(req.error, "IndexedDB read failed"));
      });
      return new Set(keys as string[]);
    } catch {
      return null;
    }
  }

  async save(data: BaseStoreData): Promise<void> {
    return this.saveAttempt(data, false);
  }

  private async saveAttempt(data: BaseStoreData, retried: boolean): Promise<void> {
    if (this.useMemory) {
      this.memoryFallback = data;
      return;
    }
    try {
      const db = await this.open();
      const prev = this.savedEntries;
      const changed: [string, BaseEntry][] = [];
      const removed: string[] = [];
      for (const [path, entry] of Object.entries(data.entries)) {
        if (prev.get(path) !== entry) changed.push([path, entry]);
      }
      for (const path of prev.keys()) {
        // Own-key check, not `in`: a path named like an Object.prototype
        // member ("toString") is not an entry just because the prototype
        // chain has the name (audit A-7).
        if (!Object.hasOwn(data.entries, path)) removed.push(path);
      }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([META_STORE, ENTRY_STORE], "readwrite");
        tx.objectStore(META_STORE).put(
          {
            formatVersion: 1,
            vaultId: data.vaultId,
            cursor: data.cursor,
            accountId: data.accountId ?? null,
          } satisfies BaseMeta,
          META_KEY,
        );
        const entryStore = tx.objectStore(ENTRY_STORE);
        for (const [path, entry] of changed) entryStore.put(entry, path);
        for (const path of removed) entryStore.delete(path);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(asError(tx.error, "IndexedDB transaction failed"));
        // A commit-time abort (e.g. quota) fires abort, not error; without
        // this the promise never settles and sync wedges (review NM2).
        tx.onabort = () => reject(asError(tx.error, "IndexedDB transaction aborted"));
      });
      for (const [path, entry] of changed) prev.set(path, entry);
      for (const path of removed) prev.delete(path);
    } catch {
      if (!retried) {
        this.dbPromise = null;
        return this.saveAttempt(data, true);
      }
      this.memoryFallback = data;
      this.enterMemoryFallback();
    }
  }

  /**
   * On any IndexedDB failure: drop the cached connection and make a
   * best-effort attempt to clear the on-disk base. A stale on-disk base
   * must not be resurrected by the next launch after this session worked
   * from memory (review R4-L2).
   */
  private enterMemoryFallback(): void {
    this.useMemory = true;
    this.dbPromise = null;
    void (async () => {
      try {
        const db = await this.open();
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([META_STORE, ENTRY_STORE], "readwrite");
          tx.objectStore(META_STORE).clear();
          tx.objectStore(ENTRY_STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(asError(tx.error, "IndexedDB transaction failed"));
          tx.onabort = () => reject(asError(tx.error, "IndexedDB transaction aborted"));
        });
        this.savedEntries = new Map();
      } catch {
        // Best effort only; the in-memory state remains authoritative
        // for this session.
      }
    })();
  }

  async clear(): Promise<void> {
    this.memoryFallback = null;
    this.savedEntries = new Map();
    if (this.useMemory) return;
    try {
      const db = await this.open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([META_STORE, ENTRY_STORE], "readwrite");
        tx.objectStore(META_STORE).clear();
        tx.objectStore(ENTRY_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(asError(tx.error, "IndexedDB transaction failed"));
        tx.onabort = () => reject(asError(tx.error, "IndexedDB transaction aborted"));
      });
    } catch {
      this.enterMemoryFallback();
    }
  }

  private get<T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      const req = db.transaction(store, "readonly").objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(asError(req.error, "IndexedDB read failed"));
    });
  }

  /** Empty the entries and re-save the meta with only the vault id. */
  private async resetKeepingVaultId(db: IDBDatabase, vaultId: string | null): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([META_STORE, ENTRY_STORE], "readwrite");
      tx.objectStore(ENTRY_STORE).clear();
      tx.objectStore(META_STORE).put(
        { formatVersion: 1, vaultId, cursor: null, accountId: null } satisfies BaseMeta,
        META_KEY,
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(asError(tx.error, "IndexedDB transaction failed"));
      tx.onabort = () => reject(asError(tx.error, "IndexedDB transaction aborted"));
    });
    this.savedEntries = new Map();
  }

  private getAllEntries(
    db: IDBDatabase,
  ): Promise<{ entries: Record<string, BaseEntry>; corrupt: boolean }> {
    return new Promise((resolve, reject) => {
      const store = db.transaction(ENTRY_STORE, "readonly").objectStore(ENTRY_STORE);
      const keysReq = store.getAllKeys();
      const valsReq = store.getAll();
      let keys: IDBValidKey[] | null = null;
      let vals: unknown[] | null = null;
      const done = () => {
        if (keys === null || vals === null) return;
        // Keys are always string file paths by construction
        // (entryStore.put(entry, path)), so narrow at the type level.
        const ks = keys as string[];
        const vs = vals;
        // Prototype-free: entry keys are file names, and "__proto__"
        // must be data, not a prototype write (audit A-8).
        const out = Object.create(null) as Record<string, BaseEntry>;
        // Validated in the same pass, without copying the values.
        let corrupt = false;
        for (let i = 0; i < ks.length; i++) {
          const v = vs[i];
          if (!isBaseEntry(v)) {
            corrupt = true;
            break;
          }
          out[ks[i]!] = v;
        }
        resolve({ entries: out, corrupt });
      };
      keysReq.onsuccess = () => {
        keys = keysReq.result;
        done();
      };
      valsReq.onsuccess = () => {
        vals = valsReq.result as unknown[];
        done();
      };
      keysReq.onerror = () => reject(asError(keysReq.error, "IndexedDB read failed"));
      valsReq.onerror = () => reject(asError(valsReq.error, "IndexedDB read failed"));
    });
  }

  private open(): Promise<IDBDatabase> {
    // One shared connection per store instance: opening a connection per
    // commit would leak thousands of them on a large first sync (NM2).
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore(META_STORE);
          req.result.createObjectStore(ENTRY_STORE);
        };
        req.onsuccess = () => {
          req.result.onclose = () => {
            this.dbPromise = null;
          };
          resolve(req.result);
        };
        req.onerror = () => {
          this.dbPromise = null;
          reject(asError(req.error, "Failed to open the IndexedDB database"));
        };
      });
    }
    return this.dbPromise;
  }
}
