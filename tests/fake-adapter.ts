import type { App } from "obsidian";
import { utf8 } from "../src/engine/hash";

/**
 * Minimal in-memory DataAdapter with byte-exact file-name semantics (like
 * ext4): an NFD name cannot be opened under its NFC form. Only the surface
 * ObsidianLocalAdapter and FileVersionStore use is implemented.
 */
export class FakeDataAdapter {
  files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  folders = new Set<string>();
  private clock = 1;

  put(path: string, text: string): void {
    this.files.set(path, { bytes: utf8(text), mtime: this.clock++ });
  }

  async exists(path: string): Promise<boolean> {
    return path === "" || this.files.has(path) || this.folders.has(path);
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const f = this.files.get(path);
    if (!f) throw new Error(`no such file: ${path}`);
    return f.bytes.buffer.slice(
      f.bytes.byteOffset,
      f.bytes.byteOffset + f.bytes.byteLength,
    ) as ArrayBuffer;
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, { bytes: new Uint8Array(data), mtime: this.clock++ });
  }

  async stat(path: string) {
    const f = this.files.get(path);
    if (f) {
      return { type: "file" as const, ctime: 0, mtime: f.mtime, size: f.bytes.byteLength };
    }
    if (this.folders.has(path)) {
      return { type: "folder" as const, ctime: 0, mtime: 0, size: 0 };
    }
    return null;
  }

  async list(dir: string) {
    const prefix = dir === "" ? "" : `${dir}/`;
    const files: string[] = [];
    const folders = new Set<string>();
    const consider = (path: string, isFile: boolean) => {
      if (dir !== "" && !path.startsWith(prefix)) return;
      const rest = path.slice(prefix.length);
      if (rest === "") return;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        if (isFile) files.push(path);
        else folders.add(path);
      } else {
        folders.add(prefix + rest.slice(0, slash));
      }
    };
    for (const path of this.files.keys()) consider(path, true);
    for (const path of this.folders) consider(path, false);
    return { files, folders: [...folders] };
  }

  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
  }

  async trashSystem(path: string): Promise<boolean> {
    return this.files.delete(path);
  }

  async trashLocal(path: string): Promise<void> {
    this.files.delete(path);
  }

  async rmdir(path: string, recursive?: boolean): Promise<void> {
    this.folders.delete(path);
    if (!recursive) return;
    const prefix = `${path}/`;
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(prefix)) this.files.delete(key);
    }
    for (const key of [...this.folders]) {
      if (key.startsWith(prefix)) this.folders.delete(key);
    }
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
}

export interface FakeVaultCalls {
  modified: string[];
  created: string[];
}

/**
 * A fake App whose vault models Obsidian's index: it knows the files
 * the adapter holds under their normalized (NFC) names, resolves a
 * TFile to its real on-disk location, and resolves a new file's
 * parent folders through the index (an NFD folder on disk is found
 * by its NFC vault path). Vault writes land in the same adapter, so
 * tests observe one file system.
 */
export function fakeApp(
  adapter: FakeDataAdapter,
  opts?: { calls?: FakeVaultCalls; failCreateBinary?: boolean; failModifyBinary?: boolean },
): App {
  const diskKeyFor = (vaultPath: string): string | null => {
    for (const key of adapter.files.keys()) {
      if (key.normalize("NFC") === vaultPath) return key;
    }
    return null;
  };
  const resolveNewPath = (vaultPath: string): string => {
    // Longest existing folder prefix, matched by normalized name —
    // the same resolution the real vault index performs.
    const parts = vaultPath.split("/");
    const known = new Set<string>([...adapter.folders]);
    for (const key of adapter.files.keys()) {
      const segs = key.split("/");
      for (let i = 1; i < segs.length; i++) known.add(segs.slice(0, i).join("/"));
    }
    for (let i = parts.length - 1; i >= 1; i--) {
      const prefix = parts.slice(0, i).join("/");
      for (const folder of known) {
        if (folder.normalize("NFC") === prefix) {
          return [folder, ...parts.slice(i)].join("/");
        }
      }
    }
    return vaultPath;
  };
  return {
    vault: {
      adapter,
      configDir: ".obsidian",
      getFileByPath: (path: string) => {
        const key = diskKeyFor(path);
        return key ? { path: key } : null;
      },
      modifyBinary: async (file: { path: string }, data: ArrayBuffer) => {
        if (opts?.failModifyBinary) throw new Error("modify failed");
        opts?.calls?.modified.push(file.path);
        await adapter.writeBinary(file.path, data);
      },
      createBinary: async (path: string, data: ArrayBuffer) => {
        if (opts?.failCreateBinary) throw new Error("vault cannot create");
        opts?.calls?.created.push(path);
        const diskPath = resolveNewPath(path);
        await adapter.writeBinary(diskPath, data);
        return { path: diskPath };
      },
    },
    fileManager: { trashFile: async () => {} },
  } as unknown as App;
}

/**
 * Timers for tests that do not exercise a timeout: nothing ever fires, so
 * the bounded reads simply wait for the real answer. Tests of the bound
 * pass their own timers.
 */
export const testTimers = {
  set: (): unknown => ({}),
  clear: (): void => {},
};
