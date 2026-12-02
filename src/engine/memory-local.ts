import { sha256Hex } from "./hash";
import { normalizePath } from "./paths";
import type { PresentFile } from "./types";
import type { LocalAdapter } from "./executor";

/** In-memory LocalAdapter for tests. Trashed files are kept inspectable. */
export class MemoryLocalAdapter implements LocalAdapter {
  private files = new Map<string, Uint8Array>();
  readonly trashed: string[] = [];

  async read(path: string): Promise<Uint8Array | null> {
    const f = this.files.get(normalizePath(path));
    return f ? new Uint8Array(f) : null;
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.files.set(normalizePath(path), new Uint8Array(bytes));
  }

  async trash(path: string): Promise<void> {
    const key = normalizePath(path);
    if (this.files.delete(key)) this.trashed.push(key);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(normalizePath(path));
  }

  /** Snapshot with content hashes, as a real scanner would produce. */
  async listWithHashes(): Promise<Map<string, PresentFile>> {
    const out = new Map<string, PresentFile>();
    for (const [path, bytes] of this.files) {
      out.set(path, { hash: await sha256Hex(bytes), size: bytes.byteLength });
    }
    return out;
  }
}
