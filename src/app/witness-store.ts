import type { WitnessedData, WitnessPersistence } from "../engine/witness";

const STORE = "witness";
const KEY = "deletes";

/**
 * Persistence for the witnessed-deletion log (engine/witness.ts), in a
 * small IndexedDB database of its own: per device, outside the vault
 * (never synced), and apart from the base store so neither can clobber
 * the other. Nothing is cached: load() and save() each open, use and
 * close a connection, so a failure surfaces to the log, which treats a
 * failed load as "nothing witnessed" and a failed save as "this
 * session only". There is no memory fallback on purpose.
 */
export class IndexedDbWitnessPersistence implements WitnessPersistence {
  constructor(private readonly dbName: string) {}

  async load(): Promise<unknown> {
    const db = await this.open();
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const req = db.transaction(STORE, "readonly").objectStore(STORE).get(KEY);
        req.onsuccess = () => resolve(req.result as unknown);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
      });
    } finally {
      db.close();
    }
  }

  async save(data: WitnessedData, isCurrent?: () => boolean): Promise<void> {
    const db = await this.open();
    try {
      // Opening may have taken long enough for this save to be superseded.
      if (isCurrent && !isCurrent()) return;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(data, KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
    } finally {
      db.close();
    }
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open the IndexedDB database"));
    });
  }
}
