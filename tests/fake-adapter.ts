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

  async rmdir(path: string): Promise<void> {
    this.folders.delete(path);
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
}

export function fakeApp(adapter: FakeDataAdapter): App {
  return {
    vault: {
      adapter,
      configDir: ".obsidian",
      getFileByPath: () => null,
    },
    fileManager: { trashFile: async () => {} },
  } as unknown as App;
}
