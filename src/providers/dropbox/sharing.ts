import { normalizePath } from "../../engine/paths";
import { isExpired, pickLink } from "../../share/plan";
import { linksAtPath, ProviderError, type ShareLink, type ShareLinks } from "../provider";
import { jsonOf, type HttpResponse } from "./http";
import { dropboxLinkKeyOf } from "./link-key";

/** What the share-link client needs from the provider. */
export interface DropboxShareTransport {
  rpcRaw(endpoint: string, arg: unknown): Promise<HttpResponse>;
  /** Vault-relative path -> API path inside the vault's folder. */
  apiPath(path: string): string;
  /** "/<vault folder>". */
  rootPath(): string;
  ensureOk(res: HttpResponse, endpoint: string): void;
}

interface DropboxLinkMetadata {
  ".tag"?: string;
  url?: string;
  name?: string;
  path_lower?: string;
  expires?: string;
  link_permissions?: {
    resolved_visibility?: { ".tag"?: string };
    effective_audience?: { ".tag"?: string };
    link_access_level?: { ".tag"?: string };
  };
}

/** Upper bound on listing pages: a runaway cursor must not loop forever. */
const MAX_PAGES = 1000;

/**
 * Dropbox share links (SHARE-SPEC chapter 9). Every call needs the
 * sharing.read / sharing.write scopes, which are requested at connect
 * together with the sync scopes (9.2); only a connection made before
 * that change re-authorizes once. A token without them fails with
 * missing-scope.
 */
export class DropboxShareLinks implements ShareLinks {
  constructor(private readonly t: DropboxShareTransport) {}

  linkKeyOf(url: string): string | null {
    return dropboxLinkKeyOf(url);
  }

  /** All pages, without a path: the account's links, filtered to this vault. */
  async listLinks(): Promise<ShareLink[]> {
    const out: ShareLink[] = [];
    let arg: Record<string, unknown> = {};
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.t.rpcRaw("sharing/list_shared_links", arg);
      this.t.ensureOk(res, "sharing/list_shared_links");
      const body = jsonOf(res) as {
        links?: DropboxLinkMetadata[];
        has_more?: boolean;
        cursor?: string;
      } | null;
      if (!body || !Array.isArray(body.links)) {
        throw new ProviderError("unknown", "malformed shared link listing");
      }
      for (const m of body.links) {
        const link = this.toShareLink(m);
        if (link) out.push(link);
      }
      if (body.has_more !== true) return out;
      if (typeof body.cursor !== "string" || body.cursor === "") {
        throw new ProviderError("unknown", "shared link listing has more pages but no cursor");
      }
      arg = { cursor: body.cursor };
    }
    // Never return a partial listing (R0).
    throw new ProviderError("unknown", "shared link listing did not finish");
  }

  async listLinksForFile(path: string): Promise<ShareLink[]> {
    // direct_only is mandatory: without it the parent folders' links
    // come back too, and revoking one would unpublish a whole folder
    // (SHARE-SPEC 9.1).
    const res = await this.t.rpcRaw("sharing/list_shared_links", {
      path: this.t.apiPath(path),
      direct_only: true,
    });
    if (res.status === 409 && /not_found/.test(res.text ?? "")) return [];
    this.t.ensureOk(res, "sharing/list_shared_links");
    const body = jsonOf(res) as { links?: DropboxLinkMetadata[] } | null;
    if (!body || !Array.isArray(body.links)) {
      throw new ProviderError("unknown", "malformed shared link listing");
    }
    // Dropbox paths are case-insensitive. Only links on exactly this
    // file come back (SHARE-SPEC 8): R8 adopts what is returned here.
    const own = body.links
      .map((m) => this.toShareLink(m))
      .filter((l): l is ShareLink => l !== null);
    return linksAtPath(own, path, true);
  }

  async ensureLink(path: string): Promise<ShareLink> {
    const res = await this.t.rpcRaw("sharing/create_shared_link_with_settings", {
      path: this.t.apiPath(path),
      settings: {
        audience: { ".tag": "public" },
        access: { ".tag": "viewer" },
        allow_download: true,
      },
    });
    if (res.status === 409 && /shared_link_already_exists/.test(res.text ?? "")) {
      // The file already has a link (V5): adopt it as-is, settings
      // unchanged (SHARE-SPEC 9.1). The error may carry the metadata;
      // when it does not, ask for the file's own links.
      const body = jsonOf(res) as {
        error?: { shared_link_already_exists?: { metadata?: DropboxLinkMetadata } };
      } | null;
      const meta = body?.error?.shared_link_already_exists?.metadata;
      const now = new Date();
      const fromError = meta ? this.toShareLink(meta) : null;
      // An expired link in the error is not adopted (audit run-4 A6c):
      // fall through to the live-link choice below.
      if (fromError && !isExpired(fromError, now)) return fromError;
      // Same choice as the planner's (SHARE-SPEC 6.3 notes): a live
      // link, public first, then the smallest URL — never just the
      // first one the listing happened to return.
      const listed = await this.listLinksForFile(path);
      const picked = pickLink(listed.filter((l) => !isExpired(l, now)), null);
      if (picked) return picked;
      throw new ProviderError("unknown", "existing shared link could not be read");
    }
    this.t.ensureOk(res, "sharing/create_shared_link_with_settings");
    const link = this.toShareLink(jsonOf(res) as DropboxLinkMetadata);
    if (!link) throw new ProviderError("unknown", "created shared link could not be read");
    return link;
  }

  async revokeLink(link: ShareLink): Promise<void> {
    const res = await this.t.rpcRaw("sharing/revoke_shared_link", { url: link.url });
    if (res.status === 409 && /shared_link_not_found/.test(res.text ?? "")) return;
    this.t.ensureOk(res, "sharing/revoke_shared_link");
  }

  /**
   * Keep only view links on files inside this vault's folder; the
   * path becomes vault-relative. Matching is on path_lower; the last
   * segment takes the link's case-preserved name when it has one.
   */
  private toShareLink(m: DropboxLinkMetadata | null | undefined): ShareLink | null {
    if (!m || m[".tag"] !== "file") return null;
    if (typeof m.url !== "string" || typeof m.path_lower !== "string") return null;
    const access = m.link_permissions?.link_access_level?.[".tag"];
    if (access !== undefined && access !== "viewer") return null;
    const key = dropboxLinkKeyOf(m.url);
    if (!key) return null;
    const rootLower = this.t.rootPath().toLowerCase();
    const lower = normalizePath(m.path_lower);
    const rootNorm = normalizePath(rootLower);
    if (!lower.startsWith(`${rootNorm}/`)) return null;
    let rel = lower.slice(rootNorm.length + 1);
    if (rel === "") return null;
    if (typeof m.name === "string" && m.name.toLowerCase() === rel.split("/").pop()) {
      const slash = rel.lastIndexOf("/");
      rel = slash >= 0 ? `${rel.slice(0, slash + 1)}${m.name}` : m.name;
    }
    const tag =
      m.link_permissions?.effective_audience?.[".tag"] ??
      m.link_permissions?.resolved_visibility?.[".tag"];
    const audience: ShareLink["audience"] =
      tag === "public" ? "public" : tag === "team" || tag === "team_only" ? "team-only" : "other";
    return {
      url: m.url,
      key,
      path: rel,
      audience,
      ...(typeof m.expires === "string" ? { expires: m.expires } : {}),
    };
  }
}
