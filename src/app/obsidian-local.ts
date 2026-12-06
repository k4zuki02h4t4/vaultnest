import type { App, DataAdapter } from "obsidian";
import { sha256Hex } from "../engine/hash";
import type { LocalAdapter } from "../engine/executor";
import { isDefaultExcluded, normalizePath, pathKey, stripTrailingDotSpace } from "../engine/paths";
import type { PresentFile } from "../engine/types";
import type { BaseStoreData } from "../state/store";

/** The remote marker file name; never treated as vault content. */
export const MARKER_FILE = ".vaultnest.json";

/** Create every parent folder of a file path that does not exist yet. */
export async function ensureParentDir(
  adapter: DataAdapter,
  filePath: string,
): Promise<void> {
  const parts = filePath.split("/").slice(0, -1);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await adapter.exists(current))) {
      await adapter.mkdir(current);
    }
  }
}

/**
 * LocalAdapter over the vault's DataAdapter. Listing goes through the
 * adapter (not vault.getFiles) so files Obsidian ignores are still seen
 * and startup does not race the vault index (PLAN.md 7.3). The config
 * folder is never scanned: config sync is out of scope for the MVP (D5).
 *
 * All I/O uses the raw on-disk path returned by the listing: names are
 * matched in NFC for identity, but on byte-exact file systems an NFD name
 * cannot be opened under its NFC form (review N3). The scan remembers the
 * raw path for every normalized path it has seen.
 */
export class ObsidianLocalAdapter implements LocalAdapter {
  private diskPaths = new Map<string, string>();
  /** Normalized folder path -> folder path as it exists on disk. */
  private dirPaths = new Map<string, string>();
  /** pathKey(folder) -> on-disk folder path, for O(1) folded lookups. */
  private dirKeyIndex = new Map<string, string>();
  /** Whether remote paths may differ from local ones only in casing
   *  (set from the provider's capabilities; gates the folded fallback).
   *  Defaults to off so a construction site that forgets to set it gets
   *  the stricter behavior (review round 11). */
  caseInsensitiveFolders = false;

  constructor(
    private readonly app: App,
    private readonly logger?: { warn: (message: string) => void },
  ) {}

  private get adapter() {
    return this.app.vault.adapter;
  }

  private resolve(path: string): string {
    const normalized = normalizePath(path);
    const direct = this.diskPaths.get(normalized);
    if (direct) return direct;
    // A new file inside an existing folder tree: resolve the longest
    // known on-disk folder prefix and append the rest, or a twin folder
    // appears (review R4-M3). At each depth, an exact match wins, then
    // a case-folded one: a remote path whose folder casing differs from
    // the local folder (Dropbox preserves only the last component's
    // case reliably) must still land in the existing folder on
    // case-sensitive file systems, at every depth (rounds 8-9).
    const parts = normalized.split("/");
    for (let i = parts.length - 1; i >= 1; i--) {
      const prefix = parts.slice(0, i).join("/");
      const rawDir = this.dirPaths.get(prefix);
      if (rawDir) return [rawDir, ...parts.slice(i)].join("/");
      if (this.caseInsensitiveFolders) {
        const folded = this.dirKeyIndex.get(pathKey(prefix));
        if (folded) return [folded, ...parts.slice(i)].join("/");
      }
    }
    return normalized;
  }

  /** Paths that never participate in sync, on either side. */
  isExcludedPath(path: string): boolean {
    // Dot/space-stripped spelling too: "isDefaultExcluded" does the
    // same per segment, and ".obsidian./x" is the config folder on Win32.
    const p = stripTrailingDotSpace(normalizePath(path));
    // Kept in both branches: the raw spelling is the only one that sees
    // a dot-only segment ("a/.../b" strips to "a//b" and loses it), so
    // the folded check below does not subsume this one.
    if (isDefaultExcluded(path)) return true;
    const configDir = this.configDirForms();
    if (this.caseInsensitiveFolders) {
      // Exclusion follows path identity, not spelling: on a
      // case-insensitive provider a remote ".OBSIDIAN/..." IS the
      // config folder, so the tests run on folded keys (audit A-2).
      // Folding also covers the marker name and ".trash" spellings.
      const folded = pathKey(p);
      if (folded === pathKey(MARKER_FILE)) return true;
      if (isDefaultExcluded(folded)) return true;
      return folded === configDir.key || folded.startsWith(`${configDir.key}/`);
    }
    if (p === MARKER_FILE) return true;
    return p === configDir.stripped || p.startsWith(`${configDir.stripped}/`);
  }

  private configDirCache: { raw: string; stripped: string; key: string } | null = null;

  /** The config folder's stripped and folded spellings, computed once
   *  per configDir value instead of once per path tested. */
  private configDirForms(): { stripped: string; key: string } {
    const raw = this.app.vault.configDir;
    if (this.configDirCache?.raw !== raw) {
      const stripped = stripTrailingDotSpace(normalizePath(raw));
      this.configDirCache = { raw, stripped, key: pathKey(stripped) };
    }
    return this.configDirCache;
  }

  async read(path: string): Promise<Uint8Array | null> {
    const p = this.resolve(path);
    if (!(await this.adapter.exists(p))) return null;
    return new Uint8Array(await this.adapter.readBinary(p));
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    const normalized = normalizePath(path);
    const p = this.resolve(path);
    const data = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    // Prefer the Vault API: a write that goes through the vault makes
    // Obsidian itself refresh open views, the metadata cache and the
    // file index. A raw adapter write looks like an external change,
    // which mobile Obsidian does not reliably propagate to an open
    // view, so pulled changes never appeared on screen (field fix
    // F-3). The vault resolves the file's real on-disk name itself,
    // so the NFD concern behind the raw path (review NH1) does not
    // apply to files the vault already knows. The executor never
    // calls this for a file with unflushed editor edits, so a vault
    // write cannot clobber typing in progress.
    let wrote = false;
    const tfile = this.app.vault.getFileByPath(normalized);
    if (tfile) {
      await this.app.vault.modifyBinary(tfile, data);
      wrote = true;
    } else if (!(await this.adapter.exists(p))) {
      // A brand-new file: create it through the vault so it is
      // indexed (and visible) immediately. Parent folders go through
      // the adapter first, under their on-disk names, as before. The
      // path handed to the vault is the resolved one, not the raw
      // triplet path: its existing-folder prefix already carries the
      // on-disk spelling (an NFD folder, or a folder whose casing
      // differs from the remote's — rounds 8-9), and the vault
      // resolves that prefix through its index to the real folder.
      await ensureParentDir(this.adapter, p);
      try {
        await this.app.vault.createBinary(p, data);
        wrote = true;
      } catch (err) {
        // The raw write below still delivers the file, but a vault
        // that keeps refusing creations is worth a log line: its
        // files would stay invisible to open views (review SEN-8).
        this.logger?.warn(
          `vault createBinary failed for ${p} (${err instanceof Error ? err.message : String(err)}); writing through the adapter`,
        );
        wrote = false; // fall through to the raw write below
      }
    }
    if (!wrote) {
      // Files the vault index does not know (its parent folder has
      // not been indexed yet, ignored files) keep the raw adapter
      // write, to the real on-disk name: writing the NFC form next
      // to an NFD original would duplicate the file (review NH1).
      await ensureParentDir(this.adapter, p);
      await this.adapter.writeBinary(p, data);
    }
    this.diskPaths.set(normalized, p);
    // Record the folders this write used or created, so later writes in
    // the same run resolve through them too (review round 10).
    const normParts = normalized.split("/");
    const rawParts = p.split("/");
    for (let i = 1; i < rawParts.length; i++) {
      const normPrefix = normParts.slice(0, i).join("/");
      const rawPrefix = rawParts.slice(0, i).join("/");
      if (!this.dirPaths.has(normPrefix)) this.dirPaths.set(normPrefix, rawPrefix);
      const key = pathKey(normPrefix);
      if (!this.dirKeyIndex.has(key)) this.dirKeyIndex.set(key, rawPrefix);
    }
  }

  async trash(path: string): Promise<void> {
    // System trash where the platform supports it, the vault's .trash
    // folder otherwise — never fileManager.trashFile, whose behavior
    // follows the user's "Deleted files" setting and can be a permanent
    // delete (review N8).
    const p = this.resolve(path);
    if (!(await this.adapter.trashSystem(p))) {
      await this.adapter.trashLocal(p);
    }
  }

  async exists(path: string): Promise<boolean> {
    return this.adapter.exists(this.resolve(path));
  }

  async statOf(path: string): Promise<{ size: number; mtime?: number } | null> {
    const stat = await this.adapter.stat(this.resolve(path));
    if (!stat || stat.type !== "file") return null;
    return { size: stat.size, mtime: stat.mtime };
  }

  /**
   * Full scan with hashes. Files whose size and mtime still match the base
   * reuse the base hash without being read (PLAN.md 7.3).
   * Returns oversized files separately so the UI can list them.
   */
  async scan(
    base: BaseStoreData,
    maxFileSize: number,
  ): Promise<{
    files: Map<string, PresentFile>;
    oversized: string[];
    collided: string[];
    collidedFolders: string[];
  }> {
    const files = new Map<string, PresentFile>();
    const oversized: string[] = [];
    const collided: string[] = [];
    const seenRaw = new Map<string, string>();
    // The scan is the source of truth for the path maps (review R5-L3).
    this.diskPaths.clear();
    this.dirPaths.clear();
    this.dirKeyIndex.clear();
    const baseByKey = new Map<string, (typeof base.entries)[string]>();
    if (this.caseInsensitiveFolders) {
      for (const [p, entry] of Object.entries(base.entries)) {
        const key = pathKey(p);
        if (!baseByKey.has(key)) baseByKey.set(key, entry);
      }
    }
    const { files: all, folders: allFolders } = await this.listAll("");
    // Folders that differ only in normalization form: every file under
    // them is blocked, like a file-level collision (review R6-L5).
    const folderRawSeen = new Map<string, string>();
    const collidedFolders = new Set<string>();
    for (const rawFolder of allFolders) {
      const norm = normalizePath(rawFolder);
      const seen = folderRawSeen.get(norm);
      if (seen !== undefined && seen !== rawFolder) collidedFolders.add(norm);
      else folderRawSeen.set(norm, rawFolder);
    }
    for (const rawFolder of allFolders) {
      const normParts = normalizePath(rawFolder).split("/");
      const rawParts = rawFolder.split("/");
      for (let i = 1; i <= rawParts.length; i++) {
        this.dirPaths.set(normParts.slice(0, i).join("/"), rawParts.slice(0, i).join("/"));
      }
    }
    for (const rawPath of all) {
      const path = normalizePath(rawPath);
      if (this.isExcludedPath(path)) continue;
      const previousRaw = seenRaw.get(path);
      if (previousRaw !== undefined && previousRaw !== rawPath) {
        // Two real files whose names differ only in normalization form:
        // neither may participate until the user renames one (review NM1).
        if (!collided.includes(path)) collided.push(path);
        files.delete(path);
        continue;
      }
      seenRaw.set(path, rawPath);
      if (collided.includes(path)) continue;
      if (
        path
          .split("/")
          .slice(0, -1)
          .some((_, i, parts) => collidedFolders.has(parts.slice(0, i + 1).join("/")))
      ) {
        collided.push(path);
        continue;
      }
      this.diskPaths.set(path, rawPath);
      // Remember every ancestor folder's on-disk form as well.
      {
        const rawParts = rawPath.split("/");
        const normParts = path.split("/");
        for (let i = 1; i < rawParts.length; i++) {
          this.dirPaths.set(normParts.slice(0, i).join("/"), rawParts.slice(0, i).join("/"));
        }
      }
      const stat = await this.adapter.stat(rawPath);
      if (!stat || stat.type !== "file") continue;
      if (stat.size > maxFileSize) {
        oversized.push(path);
        continue;
      }
      // The base may spell this file with the remote's casing (it was
      // recorded under the triplet path when downloaded through the
      // case-folded fallback); look it up by key as well, or the
      // size/mtime shortcut never hits and the file is re-hashed on
      // every scan (review round 12).
      const baseEntry =
        base.entries[path] ??
        (this.caseInsensitiveFolders ? baseByKey.get(pathKey(path)) : undefined);
      if (
        baseEntry &&
        baseEntry.size === stat.size &&
        baseEntry.mtime !== undefined &&
        stat.mtime !== undefined &&
        baseEntry.mtime === stat.mtime
      ) {
        files.set(path, { hash: baseEntry.hash, size: stat.size, mtime: stat.mtime });
        continue;
      }
      const bytes = new Uint8Array(await this.adapter.readBinary(rawPath));
      files.set(path, { hash: await sha256Hex(bytes), size: stat.size, mtime: stat.mtime });
    }
    for (const [norm, raw] of this.dirPaths) {
      const key = pathKey(norm);
      if (!this.dirKeyIndex.has(key)) this.dirKeyIndex.set(key, raw);
    }
    return { files, oversized, collided, collidedFolders: [...collidedFolders] };
  }

  private async listAll(
    dir: string,
  ): Promise<{ files: string[]; folders: string[] }> {
    const listed = await this.adapter.list(dir);
    const files = [...listed.files];
    const folders = [...listed.folders];
    for (const folder of listed.folders) {
      const sub = await this.listAll(folder);
      // Append element-wise: spreading a whole subtree into push()
      // throws RangeError once it exceeds the engine's argument
      // limit (~131k entries), which would abort every scan
      // (audit A-11).
      for (const f of sub.files) files.push(f);
      for (const f of sub.folders) folders.push(f);
    }
    return { files, folders };
  }
}
