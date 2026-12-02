import { normalizePath } from "../../engine/paths";
import {
  ProviderError,
  type ChangeBatch,
  type ProviderCapabilities,
  type RemoteEntry,
  type SyncProvider,
  type UploadExpectation,
} from "../provider";
import type { DropboxAuth } from "./auth";
import { headerOf, jsonOf, type HttpFunc, type HttpResponse } from "./http";

const RPC_BASE = "https://api.dropboxapi.com/2";
const CONTENT_BASE = "https://content.dropboxapi.com/2";

/**
 * Dropbox provider, App Folder scope (D2): every path the API sees is
 * relative to the app folder, so vault paths map 1:1 with a leading slash.
 *
 * Dropbox specifics contained here:
 *  - listing is cursor-paginated and reports deletions as entries
 *  - rev is the version id used for conditional writes (mode=update)
 *  - content_hash is a block hash, NOT a plain SHA-256: it is only ever a
 *    download-skip hint for callers, never a comparison truth (PLAN 5.3)
 */
export class DropboxProvider implements SyncProvider {
  readonly id = "dropbox";
  readonly capabilities: ProviderCapabilities = {
    deltaCursor: true,
    conditionalWrite: true,
    revisions: true,
    trash: true,
    caseInsensitivePaths: true,
    // Single-shot upload limit. Larger files need upload sessions (beta).
    maxSingleUpload: 150 * 1024 * 1024,
  };

  constructor(
    private readonly auth: DropboxAuth,
    private readonly http: HttpFunc,
  ) {}

  async listAll(): Promise<RemoteEntry[]> {
    const { entries } = await this.listFolder(null);
    return entries;
  }

  async listChanges(cursor: string | null): Promise<ChangeBatch> {
    if (cursor === null) {
      const first = await this.listFolder(null);
      return { entries: first.entries, deleted: [], cursor: first.cursor, reset: true };
    }
    try {
      const page = await this.rpc("files/list_folder/continue", { cursor });
      const { entries, deleted } = parseEntries(page);
      let hasMore = page.has_more === true;
      let current: DropboxListPage = page;
      let allEntries = entries;
      let allDeleted = deleted;
      while (hasMore) {
        current = await this.rpc("files/list_folder/continue", { cursor: current.cursor });
        const parsed = parseEntries(current);
        allEntries = [...allEntries, ...parsed.entries];
        allDeleted = [...allDeleted, ...parsed.deleted];
        hasMore = current.has_more === true;
      }
      return { entries: allEntries, deleted: allDeleted, cursor: current.cursor, reset: false };
    } catch (err) {
      if (err instanceof ProviderError && err.code === "reset") {
        const fresh = await this.listFolder(null);
        return { entries: fresh.entries, deleted: [], cursor: fresh.cursor, reset: true };
      }
      throw err;
    }
  }

  async download(path: string): Promise<{ bytes: Uint8Array; rev?: string }> {
    const res = await this.contentRaw("files/download", { path: apiPath(path) }, undefined);
    let rev: string | undefined;
    const metaHeader = headerOf(res, "dropbox-api-result");
    if (metaHeader) {
      const meta = JSON.parse(metaHeader) as { rev?: string };
      rev = meta.rev;
    }
    return { bytes: new Uint8Array(res.arrayBuffer), rev };
  }

  async upload(
    path: string,
    bytes: Uint8Array,
    expect: UploadExpectation,
  ): Promise<{ rev?: string }> {
    const mode =
      expect.mode === "create"
        ? { ".tag": "add" }
        : { ".tag": "update", update: expect.rev ?? "" };
    const arg = {
      path: apiPath(path),
      mode,
      autorename: false,
      mute: true,
      strict_conflict: true,
    };
    try {
      const res = await this.contentRaw("files/upload", arg, bytes);
      const meta = jsonOf(res) as { rev?: string } | null;
      return { rev: meta?.rev };
    } catch (err) {
      if (err instanceof ProviderError && err.code === "conflict") {
        throw new ProviderError(
          expect.mode === "create" ? "already-exists" : "rev-mismatch",
          `upload conflict for ${path}`,
        );
      }
      throw err;
    }
  }

  async getRev(path: string): Promise<string | undefined> {
    try {
      const meta = (await this.rpc("files/get_metadata", {
        path: apiPath(path),
      })) as unknown as { ".tag"?: string; rev?: string };
      return meta[".tag"] === "file" ? meta.rev : undefined;
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") return undefined;
      throw err;
    }
  }

  async delete(path: string, expectRev?: string): Promise<void> {
    // files/delete_v2 DOES have a rev precondition for files: the
    // (misleadingly named) parent_rev argument — "perform delete if
    // the given rev matches the existing file's latest rev" (Dropbox
    // API spec, DeleteArg). Pass it so the check is atomic on the
    // server. The spec's DeleteError has no dedicated rev variant, so
    // a mismatch surfaces as path_write/conflict, which ensureOk maps
    // to "conflict"; surface that (or any summary naming parent_rev)
    // as rev-mismatch so the executor replans instead of failing the
    // op (audit A-1). The executor additionally re-checks the rev
    // itself for providers without such a guard.
    const arg: { path: string; parent_rev?: string } = { path: apiPath(path) };
    if (expectRev !== undefined) arg.parent_rev = expectRev;
    try {
      await this.rpc("files/delete_v2", arg);
    } catch (err) {
      if (
        expectRev !== undefined &&
        err instanceof ProviderError &&
        (err.code === "conflict" || err.message.includes("parent_rev"))
      ) {
        throw new ProviderError(
          "rev-mismatch",
          `remote file changed since plan: ${path}`,
        );
      }
      throw err;
    }
  }

  // ---- internals ----

  private async listFolder(
    cursor: string | null,
  ): Promise<{ entries: RemoteEntry[]; cursor: string }> {
    let page: DropboxListPage;
    if (cursor === null) {
      page = await this.rpc("files/list_folder", {
        path: "",
        recursive: true,
        include_deleted: false,
        limit: 2000,
      });
    } else {
      page = await this.rpc("files/list_folder/continue", { cursor });
    }
    const { entries } = parseEntries(page);
    let all = entries;
    let current = page;
    while (current.has_more === true) {
      current = await this.rpc("files/list_folder/continue", { cursor: current.cursor });
      all = [...all, ...parseEntries(current).entries];
    }
    return { entries: all, cursor: current.cursor };
  }

  private async rpc(endpoint: string, arg: unknown): Promise<DropboxListPage> {
    const token = await this.auth.accessToken();
    const res = await this.http({
      url: `${RPC_BASE}/${endpoint}`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(arg),
    });
    ensureOk(res, endpoint);
    return jsonOf(res) as DropboxListPage;
  }

  private async contentRaw(
    endpoint: string,
    arg: unknown,
    body: Uint8Array | undefined,
  ): Promise<HttpResponse> {
    const token = await this.auth.accessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Dropbox-API-Arg": JSON.stringify(arg),
    };
    let payload: ArrayBuffer | undefined;
    if (body) {
      headers["Content-Type"] = "application/octet-stream";
      payload = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
    }
    const res = await this.http({
      url: `${CONTENT_BASE}/${endpoint}`,
      method: "POST",
      headers,
      body: payload,
    });
    ensureOk(res, endpoint);
    return res;
  }
}

interface DropboxListPage {
  entries: DropboxEntry[];
  cursor: string;
  has_more: boolean;
}

interface DropboxEntry {
  ".tag": string;
  path_display?: string;
  rev?: string;
  size?: number;
  content_hash?: string;
}

function parseEntries(page: DropboxListPage): { entries: RemoteEntry[]; deleted: string[] } {
  const entries: RemoteEntry[] = [];
  const deleted: string[] = [];
  for (const e of page.entries ?? []) {
    const display = e.path_display ?? "";
    const path = normalizePath(display);
    if (e[".tag"] === "file") {
      entries.push({ path, rev: e.rev, size: e.size ?? 0, providerHash: e.content_hash });
    } else if (e[".tag"] === "deleted") {
      deleted.push(path);
    }
  }
  return { entries, deleted };
}

function apiPath(path: string): string {
  const p = normalizePath(path);
  return p === "" ? "" : `/${p}`;
}

/**
 * Maps Dropbox HTTP errors onto ProviderError codes. Dropbox puts the
 * machine-readable summary in the JSON body's error_summary field.
 */
function ensureOk(res: HttpResponse, endpoint: string): void {
  if (res.status >= 200 && res.status < 300) return;
  if (res.status === 401) {
    throw new ProviderError("auth", `Dropbox authentication failed (${endpoint})`);
  }
  if (res.status === 429) {
    const retry = Number(headerOf(res, "retry-after") ?? "1");
    throw new ProviderError("rate-limited", "Dropbox rate limit", retry * 1000);
  }
  let summary = "";
  try {
    const parsed = JSON.parse(res.text) as { error_summary?: string };
    summary = parsed.error_summary ?? "";
  } catch {
    summary = "";
  }
  if (summary.startsWith("reset")) {
    throw new ProviderError("reset", "Dropbox cursor reset");
  }
  if (summary.includes("not_found")) {
    throw new ProviderError("not-found", `Dropbox path not found (${endpoint}): ${summary}`);
  }
  if (summary.includes("conflict")) {
    throw new ProviderError("conflict", `Dropbox conflict (${endpoint}): ${summary}`);
  }
  throw new ProviderError("unknown", `Dropbox request failed (HTTP ${res.status}, ${endpoint}): ${summary}`);
}
