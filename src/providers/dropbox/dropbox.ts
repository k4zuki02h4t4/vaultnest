import { fromUtf8, utf8 } from "../../engine/hash";
import { normalizePath, pathKey } from "../../engine/paths";
import {
  ProviderError,
  type ChangeBatch,
  type LayoutOutcome,
  type ProviderCapabilities,
  type RemoteEntry,
  type ShareLinks,
  type SyncProvider,
  type UploadExpectation,
} from "../provider";
import type { DropboxAuth } from "./auth";
import { DropboxShareLinks } from "./sharing";
import { headerOf, jsonOf, retryAfterMsOf, type HttpFunc, type HttpResponse } from "./http";

const RPC_BASE = "https://api.dropboxapi.com/2";
const CONTENT_BASE = "https://content.dropboxapi.com/2";

/** Must match MARKER_FILE in app/obsidian-local.ts (the layout probe
 *  reads the marker below the provider boundary, where the app-layer
 *  constant cannot be imported from). */
const MARKER_FILE_NAME = ".vaultnest.json";

/**
 * Dropbox provider, App Folder scope (D2). Since 0.2.0 each vault syncs
 * into a subfolder of the app folder named after the vault, so one
 * Dropbox account can serve many vaults: every path the API sees is
 * "/<vaultFolder>/<vault-relative path>".
 *
 * Dropbox specifics contained here:
 *  - listing is cursor-paginated and reports deletions as entries
 *  - rev is the version id used for conditional writes (mode=update)
 *  - content_hash is a block hash, NOT a plain SHA-256: it is only ever a
 *    download-skip hint for callers, never a comparison truth (PLAN 5.3)
 */

/**
 * Control-flow signal for cooperative layout stops: thrown when the
 * caller's shouldStop fires between migration steps and caught by
 * prepareLayout, which reports "stopped". The layout is deliberately
 * left unsettled — an interrupted migration is a designed-for state
 * (the tombstone stays "in-progress") and resumes on a later run.
 */
class LayoutStopped extends Error {
  constructor() {
    super("layout preparation stopped");
    this.name = "LayoutStopped";
  }
}

function throwIfLayoutStopped(shouldStop?: () => boolean): void {
  if (shouldStop?.()) throw new LayoutStopped();
}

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

  private readonly rootPath: string;
  private layoutSettled = false;

  constructor(
    private readonly auth: DropboxAuth,
    private readonly http: HttpFunc,
    private readonly vaultFolder: string,
  ) {
    if (!vaultFolder) {
      throw new Error("DropboxProvider requires the vault's folder name");
    }
    this.rootPath = `/${vaultFolder}`;
  }

  async listAll(): Promise<RemoteEntry[]> {
    const { entries } = await this.listFolder(null);
    return entries;
  }

  async listChanges(cursor: string | null): Promise<ChangeBatch> {
    // "" is the sentinel listFolder returns for a folder that does not
    // exist yet; there is nothing to continue from, so start over.
    if (cursor === null || cursor === "") {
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
        // Push, not re-spread: accumulation stays linear (audit
        // run-4 A6b). A loop, as spreading a page into push() args
        // has an argument-count limit.
        for (const e of parsed.entries) allEntries.push(e);
        for (const d of parsed.deleted) allDeleted.push(d);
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
    return this.downloadAt(this.apiPath(path));
  }

  private async downloadAt(
    apiPathStr: string,
  ): Promise<{ bytes: Uint8Array; rev?: string }> {
    const res = await this.contentRaw("files/download", { path: apiPathStr }, undefined);
    let rev: string | undefined;
    const metaHeader = headerOf(res, "dropbox-api-result");
    if (metaHeader) {
      // The header is server/intermediary-supplied: a malformed value
      // must not escape as a raw SyntaxError — via the marker reads
      // it wedged whole sync runs (audit run-2). Treat the rev as
      // unknown and let the body decide the outcome, mirroring
      // jsonOf's defensive parsing in http.ts.
      try {
        const meta = JSON.parse(metaHeader) as { rev?: unknown } | null;
        if (meta && typeof meta.rev === "string") rev = meta.rev;
      } catch {
        rev = undefined;
      }
    }
    return { bytes: new Uint8Array(res.arrayBuffer), rev };
  }

  async upload(
    path: string,
    bytes: Uint8Array,
    expect: UploadExpectation,
  ): Promise<{ rev?: string }> {
    return this.uploadAt(this.apiPath(path), bytes, expect);
  }

  private async uploadAt(
    apiPathStr: string,
    bytes: Uint8Array,
    expect: UploadExpectation,
  ): Promise<{ rev?: string }> {
    const mode =
      expect.mode === "create"
        ? { ".tag": "add" }
        : { ".tag": "update", update: expect.rev ?? "" };
    const arg = {
      path: apiPathStr,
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
          `upload conflict for ${apiPathStr}`,
        );
      }
      throw err;
    }
  }

  async getRev(path: string): Promise<string | undefined> {
    try {
      const meta = (await this.rpc("files/get_metadata", {
        path: this.apiPath(path),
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
    const arg: { path: string; parent_rev?: string } = { path: this.apiPath(path) };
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

  /**
   * Engine move (review/MOVE-SPEC.md 4): files/move_v2 keeps the
   * file's identity, so its shared link follows (SHARE-SPEC V1). A
   * taken destination is already-exists; a vanished source is
   * not-found. move_v2 has no rev precondition; the executor
   * re-reads the source rev before calling this.
   */
  async move(from: string, to: string): Promise<{ rev?: string }> {
    try {
      const res = (await this.rpc("files/move_v2", {
        from_path: this.apiPath(from),
        to_path: this.apiPath(to),
        autorename: false,
        allow_ownership_transfer: false,
      })) as unknown as { metadata?: { rev?: unknown } } | null;
      const rev = res?.metadata?.rev;
      return { rev: typeof rev === "string" ? rev : undefined };
    } catch (err) {
      if (err instanceof ProviderError && err.code === "conflict") {
        throw new ProviderError("already-exists", `move destination exists: ${to}`);
      }
      throw err;
    }
  }

  /** Share links (SHARE-SPEC chapter 9). */
  readonly sharing: ShareLinks = new DropboxShareLinks({
    rpcRaw: (endpoint, arg) => this.rpcRaw(endpoint, arg),
    apiPath: (p) => this.apiPath(p),
    rootPath: () => this.rootPath,
    ensureOk,
  });

  /** Vault-relative path -> API path inside the vault's folder. */
  private apiPath(path: string): string {
    const p = normalizePath(path);
    return p === "" ? this.rootPath : `${this.rootPath}/${p}`;
  }

  // ---- remote layout (0.2.0 folder layout) ----

  /** Staging folder for an in-flight migration, named by vault id so
   *  every device of the vault stages into the same place. */
  private stagingPath(vaultId: string): string {
    return `/.vaultnest-migrating-${vaultId}`;
  }

  /**
   * Settle where this vault's files live before the service plans
   * anything (see LayoutOutcome). Runs its checks once per provider
   * instance; a settled layout is not re-probed on every sync (the
   * service's own marker read still validates the folder each run).
   * A halt is never cached: the next run looks again, so fixing the
   * state in Dropbox takes effect without a restart.
   *
   * The pre-folder layout kept everything at the app folder root.
   * Migrating it is a small state machine over three probes — the
   * folder marker, the root marker, the staging folder's marker —
   * designed so every step is safe to interrupt and safe to run from
   * two devices of the same vault at once:
   *  1. The root marker is replaced FIRST by a tombstone marker
   *     (same vault id, formatVersion 2, migration "in-progress").
   *     Devices still on the old version read it as "written by a
   *     newer version" and halt instead of planning deletions
   *     against a half-moved root (review round 1, H2). When the
   *     migration completes, the tombstone is rewritten with
   *     migration "done" and stays at the root: it keeps protecting
   *     old devices without ever being mistaken for live content
   *     again (round 2, H-A and M-b).
   *  2. Content moves into a staging folder named by vault id,
   *     never directly into the vault's folder, so a vault that
   *     already contains an entry named like the vault keeps its
   *     paths (H1). A fresh v1 marker is written into staging
   *     before the moves.
   *  3. The staging folder is renamed into place. If the vault's
   *     folder already exists (a concurrent device finished first,
   *     or it was created by hand), staging is merged into it entry
   *     by entry — after proving the destination is this vault's.
   * Moves tolerate entries vanishing mid-flight (the other device
   * moved them); a name conflict at the destination is a layout
   * halt, not an error loop (M4).
   */
  async prepareLayout(
    expectedVaultId: string | null,
    shouldStop?: () => boolean,
  ): Promise<LayoutOutcome> {
    try {
      return await this.prepareLayoutInner(expectedVaultId, shouldStop);
    } catch (err) {
      if (err instanceof LayoutStopped) return { status: "stopped" };
      throw err;
    }
  }

  private async prepareLayoutInner(
    expectedVaultId: string | null,
    shouldStop?: () => boolean,
  ): Promise<LayoutOutcome> {
    if (this.layoutSettled) return { status: "ready" };

    // Already in the folder layout — but a migration may have left
    // work behind: files stranded in staging by a merge that was
    // blocked after the folder gained its marker, or a tombstone
    // never flipped to "done" (round 3, H-1 and M-1). Completing
    // that work is only safe when the folder marker is verifiably
    // this device's vault's; anything else is the service's call
    // (it validates the marker's contents on every run).
    const folderMarker = await this.markerIdAt(this.apiPath(MARKER_FILE_NAME));
    if (folderMarker.state !== "absent") {
      if (
        expectedVaultId !== null &&
        folderMarker.state === "ok" &&
        folderMarker.vaultId === expectedVaultId
      ) {
        const staging = this.stagingPath(expectedVaultId);
        if ((await this.listTopLevelOrEmpty(staging)).length > 0) {
          throwIfLayoutStopped(shouldStop);
          const merged = await this.mergeStagingInto(
            staging,
            this.rootPath,
            true,
            expectedVaultId,
            shouldStop,
          );
          if (merged === "blocked") {
            return { status: "halt", reason: "blocked" };
          }
        }
        const rootProbe = await this.markerIdAt(`/${MARKER_FILE_NAME}`);
        if (
          rootProbe.state === "ok" &&
          rootProbe.vaultId === expectedVaultId &&
          rootProbe.formatVersion === 2 &&
          rootProbe.migration !== "done"
        ) {
          throwIfLayoutStopped(shouldStop);
          const clean = await this.sweepRootInto(expectedVaultId, this.rootPath, shouldStop);
          // The tombstone flips to "done" only when the root is
          // actually empty of legacy content (round 5, finding 2):
          // while anything remains, "in-progress" keeps this branch
          // sweeping on later runs.
          if (clean) {
            throwIfLayoutStopped(shouldStop);
            await this.finishMigration(expectedVaultId, rootProbe.createdAt);
          }
        }
      }
      this.layoutSettled = true;
      return { status: "ready" };
    }

    const root = await this.markerIdAt(`/${MARKER_FILE_NAME}`);

    // A live v1 marker of a vault this device cannot prove is its
    // own, and any marker this build cannot verify, block the root:
    // that content is another vault's live sync data.
    if (root.state === "unreadable") {
      return { status: "halt", reason: "foreign-root" };
    }
    if (
      root.state === "ok" &&
      root.formatVersion === 1 &&
      root.vaultId !== expectedVaultId
    ) {
      return { status: "halt", reason: "foreign-root" };
    }

    if (expectedVaultId === null) {
      // What remains is an absent root marker or a tombstone (any
      // id): neither is live content a fresh device could adopt.
      // A tombstone in particular must not block creating a new
      // vault on this account (review round 2, H-A).
      throwIfLayoutStopped(shouldStop);
      return this.freshLayout();
    }

    if (
      root.state === "ok" &&
      root.vaultId === expectedVaultId &&
      root.formatVersion === 1
    ) {
      return this.runMigration(
        expectedVaultId,
        { rev: root.rev },
        root.createdAt,
        shouldStop,
      );
    }

    if (
      root.state === "ok" &&
      root.vaultId === expectedVaultId &&
      root.formatVersion === 2
    ) {
      // Our tombstone. "done" means a migration already finished:
      // the root is never swept again (M-b) — only a finished folder
      // under another name (renamed) or a fresh start remain.
      const sibling = await this.findSiblingWithMarker(expectedVaultId);
      if (sibling !== null) {
        return { status: "halt", reason: "renamed", foundFolder: sibling };
      }
      if (root.migration === "done") return this.freshLayout();
      return this.runMigration(expectedVaultId, "already", root.createdAt, shouldStop);
    }

    // The root holds nothing of ours: no marker, or another vault's
    // tombstone (H-A). A staging folder holding our marker means a
    // migration died after its root marker was deleted externally
    // (the tombstone itself is never removed by design); resume it
    // unless the finished folder turns up under a sibling name.
    const staging = await this.markerIdAt(
      `${this.stagingPath(expectedVaultId)}/${MARKER_FILE_NAME}`,
    );
    if (staging.state === "ok" && staging.vaultId === expectedVaultId) {
      const sibling = await this.findSiblingWithMarker(expectedVaultId);
      if (sibling !== null) {
        return { status: "halt", reason: "renamed", foundFolder: sibling };
      }
      return this.runMigration(expectedVaultId, "create", staging.createdAt, shouldStop);
    }

    const sibling = await this.findSiblingWithMarker(expectedVaultId);
    if (sibling !== null) {
      return { status: "halt", reason: "renamed", foundFolder: sibling };
    }
    return this.freshLayout();
  }

  /** No legacy state anywhere: make sure the vault's folder exists. */
  private async freshLayout(): Promise<LayoutOutcome> {
    try {
      await this.createFolder(this.rootPath);
    } catch (err) {
      // createFolder only rethrows real conflicts (a file sits where
      // the folder must go): a layout halt, not an error loop.
      if (err instanceof ProviderError && err.code === "conflict") {
        return { status: "halt", reason: "blocked" };
      }
      throw err;
    }
    this.layoutSettled = true;
    return { status: "ready" };
  }

  private async runMigration(
    vaultId: string,
    tombstone: { rev?: string } | "already" | "create",
    createdAt?: string,
    shouldStop?: () => boolean,
  ): Promise<LayoutOutcome> {
    const result = await this.migrateIntoFolder(vaultId, tombstone, createdAt, shouldStop);
    if (result.kind === "blocked") return { status: "halt", reason: "blocked" };
    if (result.kind === "renamed") {
      return { status: "halt", reason: "renamed", foundFolder: result.folder };
    }
    this.layoutSettled = true;
    return { status: "migrated" };
  }

  /**
   * The migration itself (see prepareLayout for the state machine).
   * "blocked" means a name conflict needs the user to look at the
   * app folder; "renamed" means a concurrent device finished the
   * migration into a differently named folder and this device's
   * staged remainder was rescued into it. Transient provider errors
   * throw and surface as a failed sync, which the next trigger
   * retries — every step here is idempotent, so retrying converges.
   */
  private async migrateIntoFolder(
    vaultId: string,
    tombstone: { rev?: string } | "already" | "create",
    createdAt?: string,
    shouldStop?: () => boolean,
  ): Promise<MigrateResult> {
    const staging = this.stagingPath(vaultId);
    const stagingMarker = `${staging}/${MARKER_FILE_NAME}`;

    // 1. Tombstone first, before anything moves (H2). Only the two
    // conflict-shaped failures are reinterpreted (a concurrent
    // device placed it first); anything else keeps its own error
    // (round 2, L-a).
    let wePlacedTombstone = tombstone === "already" ? false : true;
    if (tombstone !== "already") {
      try {
        await this.uploadAt(
          `/${MARKER_FILE_NAME}`,
          markerBytes(vaultId, 2, createdAt, "in-progress"),
          tombstone === "create"
            ? { mode: "create" }
            : { mode: "match", rev: tombstone.rev },
        );
      } catch (err) {
        if (
          !(
            err instanceof ProviderError &&
            (err.code === "rev-mismatch" || err.code === "already-exists")
          )
        ) {
          throw err;
        }
        const now = await this.markerIdAt(`/${MARKER_FILE_NAME}`);
        if (
          now.state === "ok" &&
          now.vaultId === vaultId &&
          now.formatVersion === 2
        ) {
          // The concurrent device placed the tombstone first.
          wePlacedTombstone = false;
        } else if (
          now.state === "ok" &&
          now.vaultId === vaultId &&
          now.formatVersion === 1
        ) {
          // Unchanged and still ours: a transient failure; keep the
          // original error so the run retries (round 3, L-1).
          throw err;
        } else {
          // Vanished, foreign, or unverifiable: the root state no
          // longer matches what this migration was authorized
          // against. Halt instead of error-looping (L-1).
          return { kind: "blocked" };
        }
      }
    }

    // 2. Staging folder and its v1 marker. The marker is written
    // fresh rather than copied from the root: after the tombstone,
    // the root bytes are the tombstone itself. The original
    // createdAt is carried over (L-d).
    await this.createFolder(staging);
    let stagingPreExisted = false;
    try {
      await this.uploadAt(stagingMarker, markerBytes(vaultId, 1, createdAt), {
        mode: "create",
      });
    } catch (err) {
      if (err instanceof ProviderError && err.code === "already-exists") {
        const existing = await this.markerIdAt(stagingMarker);
        if (!(existing.state === "ok" && existing.vaultId === vaultId)) {
          return { kind: "blocked" };
        }
        stagingPreExisted = true;
      } else {
        throw err;
      }
    }

    // If the tombstone was already down (a resume, or a race this
    // device lost) yet staging had to be created from scratch, a
    // concurrent device may have renamed the previous staging
    // folder into place in between (round 3, M-3): this device's
    // fresh staging marker would otherwise defeat the step-4 check
    // and produce a second folder with the same vault id. Look for
    // the finished folder before moving anything.
    if (!stagingPreExisted && !wePlacedTombstone) {
      const rescued = await this.rescueStaging(staging, vaultId, createdAt, shouldStop);
      if (rescued !== "none") return rescued;
    }

    // 3. Move the root's content into staging (the sweep skips the
    // tombstone, the staging folder itself, and any folder holding
    // a marker — M1).
    throwIfLayoutStopped(shouldStop);
    await this.sweepRootInto(vaultId, staging, shouldStop);

    // 4. The staging marker must still be there. If a concurrent
    // device finished first, it renamed the shared staging folder
    // (with the marker) into place, and this device's later moves
    // re-created a marker-less staging folder (Dropbox creates
    // missing parents on move). Rescue the remainder into the
    // finished folder instead of renaming it into a second,
    // marker-less vault folder (round 2, H-C).
    const stagedMarker = await this.markerIdAt(stagingMarker);
    if (!(stagedMarker.state === "ok" && stagedMarker.vaultId === vaultId)) {
      const rescued = await this.rescueStaging(staging, vaultId, createdAt, shouldStop);
      return rescued === "none" ? { kind: "blocked" } : rescued;
    }

    // 4b. The same check immediately before the rename, for a
    // concurrent device that finished while this one was moving
    // entries (round 3, M-3): merging into the finished folder is
    // always safe; renaming into a second folder with the same
    // vault id is not.
    {
      const rescued = await this.rescueStaging(staging, vaultId, createdAt, shouldStop);
      if (rescued !== "none") return rescued;
    }

    // 5. Rename staging into place. A conflict means the vault's
    // folder already exists: merge staging into it — but only after
    // proving the destination is ours (round 2, H-B). A destination
    // without a marker receives staging's marker (M-c); one holding
    // a foreign or unreadable marker is never poured into.
    throwIfLayoutStopped(shouldStop);
    try {
      await this.rpc("files/move_v2", {
        from_path: staging,
        to_path: this.rootPath,
        autorename: false,
      });
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") {
        // A concurrent device renamed the shared staging folder
        // into place; the content is where it belongs — but only
        // accept that when the folder verifiably holds OUR marker
        // (round 3, M-2).
        const dest = await this.markerIdAt(this.apiPath(MARKER_FILE_NAME));
        if (dest.state === "absent") throw err;
        if (!(dest.state === "ok" && dest.vaultId === vaultId)) {
          return { kind: "blocked" };
        }
      } else if (err instanceof ProviderError && err.code === "conflict") {
        const dest = await this.markerIdAt(this.apiPath(MARKER_FILE_NAME));
        if (dest.state === "unreadable") return { kind: "blocked" };
        if (dest.state === "ok" && dest.vaultId !== vaultId) {
          return { kind: "blocked" };
        }
        const merged = await this.mergeStagingInto(
          staging,
          this.rootPath,
          dest.state === "ok",
          vaultId,
          shouldStop,
        );
        if (merged === "blocked") return { kind: "blocked" };
      } else {
        throw err;
      }
    }

    // 6. Whatever a still-running older device uploaded to the root
    // during the migration is swept in too (round 2, M-d). Anything
    // arriving later than this stays at the root, protected by the
    // tombstone; it is never planned against the folder.
    throwIfLayoutStopped(shouldStop);
    const sweptClean = await this.sweepRootInto(vaultId, this.rootPath, shouldStop);

    // 7. The folder must observably hold OUR marker before success
    // is reported (H-C, M-2).
    const finalMarker = await this.markerIdAt(this.apiPath(MARKER_FILE_NAME));
    if (!(finalMarker.state === "ok" && finalMarker.vaultId === vaultId)) {
      return { kind: "blocked" };
    }
    // The migration itself is complete either way, but the
    // tombstone only flips to "done" on a clean sweep (round 5,
    // finding 2); a leftover keeps it "in-progress" so the
    // folder-marker branch keeps sweeping on later runs.
    if (sweptClean) {
      throwIfLayoutStopped(shouldStop);
      await this.finishMigration(vaultId, createdAt);
    }
    return { kind: "migrated" };
  }

  /**
   * Move every remaining root entry that belongs to the legacy
   * layout into an API folder (staging during migration, the
   * vault's folder for the final sweep). Skips the root marker,
   * every staging folder (any vault's: the name prefix is reserved,
   * round 5 finding 6), the destination itself, and any folder
   * holding a marker (M1).
   *
   * Returns true when nothing was left behind. A file-level clash
   * does not strand the incoming entry: it is preserved inside the
   * destination under a "(from older version)" copy name (round 5,
   * findings 1-2). Whatever still cannot move (a copy name that
   * keeps colliding, a racing writer) reports false, and callers
   * then keep the tombstone "in-progress", so a later pass sweeps
   * again instead of the leftover being forgotten the moment the
   * tombstone flips to "done".
   */
  private async sweepRootInto(
    vaultId: string,
    destApiPath: string,
    shouldStop?: () => boolean,
  ): Promise<boolean> {
    const stagingPrefix = pathKey(".vaultnest-migrating-");
    let clean = true;
    for (const entry of await this.listTopLevel("")) {
      throwIfLayoutStopped(shouldStop);
      if (pathKey(entry.name) === pathKey(MARKER_FILE_NAME)) continue;
      if (pathKey(entry.name).startsWith(stagingPrefix)) continue;
      if (pathKey(`/${entry.name}`) === pathKey(destApiPath)) continue;
      if (entry.tag === "folder") {
        const probe = await this.markerIdAt(`/${entry.name}/${MARKER_FILE_NAME}`);
        if (probe.state !== "absent") continue;
        // A marker-less EMPTY folder is not legacy content: it is
        // most likely another vault's folder in the window between
        // its creation and its first marker write (round 3, M-4).
        // Empty folders carry no files, so leaving one behind loses
        // nothing; the plugin's sync is file-based and never syncs
        // an empty folder anyway.
        if (!(await this.folderHasFiles(`/${entry.name}`))) continue;
      }
      const result = await this.moveDeepSweep(
        `/${entry.name}`,
        `${destApiPath}/${entry.name}`,
      );
      if (result === "partial") clean = false;
    }
    return clean;
  }

  /** True when an API folder holds at least one file at any depth. */
  private async folderHasFiles(apiPathStr: string): Promise<boolean> {
    try {
      let page = await this.rpc("files/list_folder", {
        path: apiPathStr,
        recursive: true,
        include_deleted: false,
        limit: 2000,
      });
      for (;;) {
        if ((page.entries ?? []).some((e) => e[".tag"] === "file")) return true;
        if (page.has_more !== true) return false;
        page = await this.rpc("files/list_folder/continue", {
          cursor: page.cursor,
        });
      }
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") return false;
      throw err;
    }
  }

  /**
   * Merge a staging folder's entries into an existing destination
   * folder whose marker is known to be this vault's (destHasMarker)
   * or absent. Two rules keep a blocked merge harmless:
   *  - Clashes are detected BEFORE anything moves, at any depth
   *    (round 4, M-beta; round 5, finding 3). A folder on both sides
   *    is not a clash: its contents merge recursively. Only a
   *    file-level clash blocks, and it blocks with the destination
   *    untouched, so the halt is reproducible and a retry after the
   *    user resolves the clash converges.
   *  - The marker moves LAST (round 3, H-1): a merge blocked by a
   *    race must not leave the destination holding our marker while
   *    files are still stranded in staging, because the next run
   *    would then treat the layout as settled and plan deletions
   *    against the stranded files.
   * A clash that appears mid-merge anyway (a race past the
   * pre-check) leaves the already-moved entries in place: they are
   * in the right folder, the marker has not moved, and the next
   * run's pre-check sees only the entries still in staging.
   */
  private async mergeStagingInto(
    staging: string,
    destApiPath: string,
    destHasMarker: boolean,
    vaultId: string,
    shouldStop?: () => boolean,
  ): Promise<"done" | "blocked"> {
    const entries = await this.listTopLevelOrEmpty(staging);
    const isMarker = (name: string): boolean =>
      pathKey(name) === pathKey(MARKER_FILE_NAME);

    // Pre-check: a file-level clash at any depth blocks before
    // anything moves. The marker is exempt: its handling is
    // decided by destHasMarker below.
    if (await this.hasFileClash(staging, destApiPath, true)) {
      return "blocked";
    }

    const ordered = [
      ...entries.filter((e) => !isMarker(e.name)),
      ...entries.filter((e) => isMarker(e.name)),
    ];
    for (const entry of ordered) {
      throwIfLayoutStopped(shouldStop);
      if (isMarker(entry.name) && destHasMarker) continue;
      const result = await this.moveEntryDeep(
        `${staging}/${entry.name}`,
        `${destApiPath}/${entry.name}`,
      );
      if (result === "blocked") {
        if (isMarker(entry.name)) {
          // The marker slot filled concurrently: fine if it is ours.
          const now = await this.markerIdAt(
            `${destApiPath}/${MARKER_FILE_NAME}`,
          );
          if (now.state === "ok" && now.vaultId === vaultId) continue;
        }
        return "blocked";
      }
    }
    await this.deleteStagingQuietly(staging);
    return "done";
  }

  /**
   * True when merging fromDir into toDir would meet a file-level
   * clash at any depth (round 5, finding 3). A folder on both sides
   * is not a clash: the pair merges, so the check recurses into it.
   * The marker is exempt at the top level only (its move is handled
   * separately by the merge); a same-named file deeper down is
   * ordinary content.
   */
  private async hasFileClash(
    fromDir: string,
    toDir: string,
    topLevel: boolean,
  ): Promise<boolean> {
    const destEntries = await this.listTopLevelOrEmpty(toDir);
    const destByKey = new Map(destEntries.map((e) => [pathKey(e.name), e]));
    for (const entry of await this.listTopLevelOrEmpty(fromDir)) {
      if (topLevel && pathKey(entry.name) === pathKey(MARKER_FILE_NAME)) {
        continue;
      }
      const dest = destByKey.get(pathKey(entry.name));
      if (!dest) continue;
      if (entry.tag === "folder" && dest.tag === "folder") {
        if (
          await this.hasFileClash(
            `${fromDir}/${entry.name}`,
            `${toDir}/${entry.name}`,
            false,
          )
        ) {
          return true;
        }
      } else {
        return true;
      }
    }
    return false;
  }

  /**
   * Best-effort removal of a staging folder's marker, and of the
   * folder itself only when a fresh listing shows it empty
   * (round 4, L-alpha): delete_v2 on a folder is recursive, and a
   * concurrent device's remainder can be sitting in staging waiting
   * for its own rescue. A leftover empty staging folder is
   * harmless — sweeps skip it by name and its marker reads absent.
   */
  private async deleteStagingQuietly(staging: string): Promise<void> {
    try {
      await this.rpc("files/delete_v2", { path: `${staging}/${MARKER_FILE_NAME}` });
    } catch {
      // ignored: cleanup only
    }
    try {
      if ((await this.listTopLevelOrEmpty(staging)).length === 0) {
        await this.rpc("files/delete_v2", { path: staging });
      }
    } catch {
      // ignored: cleanup only
    }
  }

  /**
   * If a finished copy of this vault's folder already exists (ours
   * or a sibling's), merge the staging folder into it and finish
   * the migration there. Returns "none" when no finished folder
   * exists, so the caller can proceed (or block, in step 4's case).
   * The merge never deletes staging wholesale (round 4, L-alpha):
   * another device's remainder can be sitting in it.
   */
  private async rescueStaging(
    staging: string,
    vaultId: string,
    createdAt?: string,
    shouldStop?: () => boolean,
  ): Promise<MigrateResult | "none"> {
    const elsewhere = await this.finishedFolderElsewhere(vaultId);
    if (elsewhere === null) return "none";
    if (elsewhere.kind === "blocked") return { kind: "blocked" };
    const dest =
      elsewhere.kind === "ours" ? this.rootPath : `/${elsewhere.folder}`;
    const merged = await this.mergeStagingInto(staging, dest, true, vaultId, shouldStop);
    if (merged === "blocked") return { kind: "blocked" };
    // Sweep the root into the finished folder before calling the
    // migration done (round 5, finding 5): a legacy file still at
    // the root under a "done" tombstone would never be swept again.
    const clean = await this.sweepRootInto(vaultId, dest, shouldStop);
    if (clean) {
      throwIfLayoutStopped(shouldStop);
      await this.finishMigration(vaultId, createdAt);
    }
    return elsewhere.kind === "ours"
      ? { kind: "migrated" }
      : { kind: "renamed", folder: elsewhere.folder };
  }

  /**
   * A finished copy of this vault's folder, if one already exists:
   * "ours" when the vault's own folder holds our marker, "sibling"
   * when a differently named folder does, "blocked" when the
   * vault's folder name is taken by a foreign or unreadable marker
   * and no sibling finished either, and null when no finished
   * folder exists.
   */
  private async finishedFolderElsewhere(
    vaultId: string,
  ): Promise<
    | { kind: "ours" }
    | { kind: "sibling"; folder: string }
    | { kind: "blocked" }
    | null
  > {
    const dest = await this.markerIdAt(this.apiPath(MARKER_FILE_NAME));
    if (dest.state === "ok" && dest.vaultId === vaultId) {
      return { kind: "ours" };
    }
    const sibling = await this.findSiblingWithMarker(vaultId);
    if (sibling !== null) return { kind: "sibling", folder: sibling };
    if (dest.state !== "absent") return { kind: "blocked" };
    return null;
  }

  /**
   * Record the migration as finished on the tombstone (M-b). A
   * failed flip is tolerated only when the tombstone already says
   * "done" (a concurrent device flipped it); anything else rethrows
   * so the run retries — and the retry completes the flip in
   * prepareLayout's folder-marker branch (round 3, M-1).
   */
  private async finishMigration(
    vaultId: string,
    createdAt?: string,
  ): Promise<void> {
    try {
      const root = await this.markerIdAt(`/${MARKER_FILE_NAME}`);
      if (
        root.state === "ok" &&
        root.vaultId === vaultId &&
        root.formatVersion === 2 &&
        root.migration !== "done"
      ) {
        await this.uploadAt(
          `/${MARKER_FILE_NAME}`,
          markerBytes(vaultId, 2, createdAt ?? root.createdAt, "done"),
          { mode: "match", rev: root.rev },
        );
      }
    } catch (err) {
      const root = await this.markerIdAt(`/${MARKER_FILE_NAME}`);
      if (
        root.state === "ok" &&
        root.vaultId === vaultId &&
        root.migration === "done"
      ) {
        return;
      }
      throw err;
    }
  }

  /**
   * One server-side move. "gone" means the source vanished first —
   * during migration that is a concurrent device moving the same
   * entry, which is convergence, not failure. A destination conflict
   * is "blocked": a name the user has to look at.
   */
  private async moveEntry(
    from: string,
    to: string,
  ): Promise<"moved" | "gone" | "blocked"> {
    try {
      await this.rpc("files/move_v2", {
        from_path: from,
        to_path: to,
        autorename: false,
      });
      return "moved";
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") return "gone";
      if (err instanceof ProviderError && err.code === "conflict") return "blocked";
      throw err;
    }
  }

  /**
   * Move, merging recursively when a folder meets a folder
   * (round 4, M-alpha): a same-named folder on both sides is the
   * normal shape of a vault, not a name conflict. Only a
   * file-level clash (file vs file, file vs folder) is "blocked".
   * A blocked deep merge may leave some children already moved;
   * they are in the right folder, and the source folder keeps the
   * rest.
   */
  private async moveEntryDeep(
    from: string,
    to: string,
  ): Promise<"moved" | "gone" | "blocked"> {
    const result = await this.moveEntry(from, to);
    if (result !== "blocked") return result;
    if (!(await this.isFolder(from)) || !(await this.isFolder(to))) {
      // A source that vanished between the conflict and this check
      // (a concurrent device moved it) is "gone", not a clash
      // (round 5, finding 7).
      if (!(await this.existsAt(from))) return "gone";
      return "blocked";
    }
    // OrEmpty: a source folder that vanished mid-merge (a
    // concurrent device moved it) converges here instead of
    // throwing a not-found (round 6, L2).
    for (const child of await this.listTopLevelOrEmpty(from)) {
      const childResult = await this.moveEntryDeep(
        `${from}/${child.name}`,
        `${to}/${child.name}`,
      );
      if (childResult === "blocked") return "blocked";
    }
    // delete_v2 on a folder is recursive: only remove the source
    // once a fresh listing shows it empty, or a concurrent write
    // into it would be deleted unseen (round 5, finding 4 — the
    // same rule deleteStagingQuietly follows).
    if ((await this.listTopLevelOrEmpty(from)).length === 0) {
      try {
        await this.rpc("files/delete_v2", { path: from });
      } catch {
        // ignored: an empty source folder left behind is harmless
      }
    }
    return "moved";
  }

  /**
   * The sweep's move: like moveEntryDeep, but a clash never stops
   * the pass (round 5, findings 1-2). Folder pairs merge child by
   * child, continuing past a blocked child; a file-level clash
   * preserves the incoming entry inside the destination under a
   * "(from older version)" copy name instead of stranding it at
   * the root. "partial" means something is still at the source —
   * the caller keeps the migration unfinished so a later pass
   * retries it.
   */
  private async moveDeepSweep(
    from: string,
    to: string,
  ): Promise<"moved" | "gone" | "partial"> {
    const result = await this.moveEntry(from, to);
    if (result === "moved" || result === "gone") return result;
    const fromIsFolder = await this.isFolder(from);
    if (!fromIsFolder && !(await this.existsAt(from))) return "gone";
    if (fromIsFolder && (await this.isFolder(to))) {
      let partial = false;
      for (const child of await this.listTopLevelOrEmpty(from)) {
        const childResult = await this.moveDeepSweep(
          `${from}/${child.name}`,
          `${to}/${child.name}`,
        );
        if (childResult === "partial") partial = true;
      }
      if ((await this.listTopLevelOrEmpty(from)).length === 0) {
        try {
          await this.rpc("files/delete_v2", { path: from });
        } catch {
          // ignored: an empty source folder left behind is harmless
        }
      } else {
        partial = true;
      }
      return partial ? "partial" : "moved";
    }
    // A file-level clash (file vs file, file vs folder, folder vs
    // file): preserve the incoming entry under a copy name. The
    // target name is fresh, so a plain move is enough; number up
    // while even the copy name is taken. An error here (a name so
    // long the copy overflows Dropbox's limit, round 6, L3) leaves
    // the entry at the root as "partial" instead of failing every
    // sync: the tombstone stays in-progress and a later pass
    // retries, rather than the sweep throwing inside prepareLayout
    // on every run.
    for (let n = 1; n <= 10; n++) {
      let copyResult: "moved" | "gone" | "blocked";
      try {
        copyResult = await this.moveEntry(from, olderVersionTarget(to, n));
      } catch {
        return "partial";
      }
      if (copyResult === "moved") return "moved";
      if (copyResult === "gone") return "gone";
    }
    return "partial";
  }

  /** True when an API path is a folder. */
  private async isFolder(apiPathStr: string): Promise<boolean> {
    try {
      const meta = (await this.rpc("files/get_metadata", {
        path: apiPathStr,
      })) as unknown as { ".tag"?: string };
      return meta[".tag"] === "folder";
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") return false;
      throw err;
    }
  }

  /**
   * A top-level folder (other than the vault's own folder and the
   * staging folder) whose marker carries this vault's id, if any.
   */
  private async findSiblingWithMarker(vaultId: string): Promise<string | null> {
    const stagingName = this.stagingPath(vaultId).slice(1);
    for (const entry of await this.listTopLevel("")) {
      if (entry.tag !== "folder") continue;
      if (pathKey(entry.name) === pathKey(this.vaultFolder)) continue;
      if (pathKey(entry.name) === pathKey(stagingName)) continue;
      const sibling = await this.markerIdAt(`/${entry.name}/${MARKER_FILE_NAME}`);
      if (sibling.state === "ok" && sibling.vaultId === vaultId) {
        return entry.name;
      }
    }
    return null;
  }

  /** True when a file or folder exists at an exact API path. */
  private async existsAt(apiPathStr: string): Promise<boolean> {
    // Existence is a metadata question. Downloading to ask it fails
    // on folders with path/not_file on the real API, which reads as
    // an unknown error, not "absent" (round 6, L1).
    try {
      await this.rpc("files/get_metadata", { path: apiPathStr });
      return true;
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") return false;
      throw err;
    }
  }

  /**
   * Read a marker file at an exact API path and report its id.
   * A marker counts as verified ("ok") only in the formats this
   * build can act on: formatVersion 1 (a live marker) or 2 (a
   * migration tombstone written by this build), never encrypted.
   * Anything newer is another version's data and must not be
   * restructured by this build (review round 1, L2).
   */
  private async markerIdAt(apiPathStr: string): Promise<
    | { state: "absent" }
    | {
        state: "ok";
        vaultId: string;
        rev?: string;
        formatVersion: 1 | 2;
        createdAt?: string;
        migration?: string;
      }
    | { state: "unreadable" }
  > {
    let got;
    try {
      got = await this.downloadAt(apiPathStr);
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") {
        return { state: "absent" };
      }
      throw err;
    }
    try {
      const parsed = JSON.parse(fromUtf8(got.bytes)) as {
        app?: unknown;
        vaultId?: unknown;
        formatVersion?: unknown;
        encryption?: unknown;
        createdAt?: unknown;
        migration?: unknown;
      };
      if (
        parsed.app === "vaultnest" &&
        typeof parsed.vaultId === "string" &&
        parsed.encryption !== true &&
        (parsed.formatVersion === 1 || parsed.formatVersion === 2)
      ) {
        return {
          state: "ok",
          vaultId: parsed.vaultId,
          rev: got.rev,
          formatVersion: parsed.formatVersion,
          createdAt:
            typeof parsed.createdAt === "string" ? parsed.createdAt : undefined,
          migration:
            typeof parsed.migration === "string" ? parsed.migration : undefined,
        };
      }
    } catch {
      // Not JSON at all: still a marker-shaped obstacle, not an absence.
    }
    return { state: "unreadable" };
  }

  /** Direct children of an API directory; a missing folder is empty. */
  private async listTopLevelOrEmpty(
    apiDir: string,
  ): Promise<{ tag: string; name: string }[]> {
    try {
      return await this.listTopLevel(apiDir);
    } catch (err) {
      if (err instanceof ProviderError && err.code === "not-found") return [];
      throw err;
    }
  }

  /** Direct children of an API directory ("" is the app folder root). */
  private async listTopLevel(
    apiDir: string,
  ): Promise<{ tag: string; name: string }[]> {
    let page = await this.rpc("files/list_folder", {
      path: apiDir,
      recursive: false,
      include_deleted: false,
      limit: 2000,
    });
    const out: { tag: string; name: string }[] = [];
    const collect = (p: DropboxListPage): void => {
      for (const e of p.entries ?? []) {
        const display = normalizePath(e.path_display ?? "");
        const name = display.split("/").pop() ?? "";
        if (name) out.push({ tag: e[".tag"], name });
      }
    };
    collect(page);
    while (page.has_more === true) {
      page = await this.rpc("files/list_folder/continue", { cursor: page.cursor });
      collect(page);
    }
    return out;
  }

  private async createFolder(apiPathStr: string): Promise<void> {
    try {
      await this.rpc("files/create_folder_v2", { path: apiPathStr, autorename: false });
    } catch (err) {
      // Only an existing FOLDER counts as success. A file at the
      // same path is a real conflict and propagates (callers turn
      // it into a layout halt).
      if (
        err instanceof ProviderError &&
        err.code === "conflict" &&
        err.message.includes("conflict/folder")
      ) {
        return;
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
      try {
        page = await this.rpc("files/list_folder", {
          path: this.rootPath,
          recursive: true,
          include_deleted: false,
          limit: 2000,
        });
      } catch (err) {
        // The vault's folder does not exist yet (nothing was ever
        // uploaded): that is an empty remote, not an error.
        if (err instanceof ProviderError && err.code === "not-found") {
          return { entries: [], cursor: "" };
        }
        throw err;
      }
    } else {
      page = await this.rpc("files/list_folder/continue", { cursor });
    }
    const { entries } = parseEntries(page);
    let all = entries;
    let current = page;
    while (current.has_more === true) {
      current = await this.rpc("files/list_folder/continue", { cursor: current.cursor });
      for (const e of parseEntries(current).entries) all.push(e);
    }
    return { entries: all, cursor: current.cursor };
  }

  private async rpc(endpoint: string, arg: unknown): Promise<DropboxListPage> {
    const res = await this.rpcRaw(endpoint, arg);
    ensureOk(res, endpoint);
    return jsonOf(res) as DropboxListPage;
  }

  /** An RPC call whose error body the caller inspects itself. */
  private async rpcRaw(endpoint: string, arg: unknown): Promise<HttpResponse> {
    const token = await this.auth.accessToken();
    return this.http({
      url: `${RPC_BASE}/${endpoint}`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(arg),
    });
  }

  private async contentRaw(
    endpoint: string,
    arg: unknown,
    body: Uint8Array | undefined,
  ): Promise<HttpResponse> {
    const token = await this.auth.accessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Dropbox-API-Arg": apiArgHeader(arg),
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

/**
 * The copy target for a sweep clash: "a.md" keeps its folder and
 * becomes "a (from older version).md", numbered from 2 while even
 * that name is taken. The wording says where the copy came from —
 * an older version's write that landed at the root during the
 * migration — so the user can merge or discard it knowingly.
 */
function olderVersionTarget(apiPathStr: string, n: number): string {
  const slash = apiPathStr.lastIndexOf("/");
  const dir = slash >= 0 ? apiPathStr.slice(0, slash + 1) : "";
  const name = slash >= 0 ? apiPathStr.slice(slash + 1) : apiPathStr;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const suffix = n <= 1 ? "" : ` ${n}`;
  return `${dir}${stem} (from older version)${suffix}${ext}`;
}

function parseEntries(page: DropboxListPage): { entries: RemoteEntry[]; deleted: string[] } {
  const entries: RemoteEntry[] = [];
  const deleted: string[] = [];
  for (const e of page.entries ?? []) {
    const display = e.path_display ?? "";
    const path = stripRootSegment(display);
    if (e[".tag"] === "file") {
      entries.push({ path, rev: e.rev, size: e.size ?? 0, providerHash: e.content_hash });
    } else if (e[".tag"] === "deleted") {
      deleted.push(path);
    }
  }
  return { entries, deleted };
}

/** Outcome of one migration attempt (see DropboxProvider.migrateIntoFolder). */
type MigrateResult =
  | { kind: "migrated" }
  | { kind: "blocked" }
  | { kind: "renamed"; folder: string };

/**
 * Marker file bytes as the provider writes them below the app layer
 * (the layout migration and its tombstone). The field set mirrors
 * RemoteMarker in app/marker.ts; formatVersion 2 is the tombstone a
 * migrating device leaves at the root so older versions halt as
 * "written by a newer version" instead of syncing a half-moved root.
 * A tombstone carries a migration state ("in-progress" | "done") so
 * a finished migration is never mistaken for an unfinished one
 * (review round 2, M-b), and the original marker's createdAt is
 * carried over rather than regenerated (L-d).
 */
function markerBytes(
  vaultId: string,
  formatVersion: 1 | 2,
  createdAt?: string,
  migration?: "in-progress" | "done",
): Uint8Array {
  return utf8(
    JSON.stringify(
      {
        app: "vaultnest",
        vaultId,
        formatVersion,
        encryption: false,
        createdAt: createdAt ?? new Date().toISOString(),
        ...(migration ? { migration } : {}),
      },
      null,
      2,
    ),
  );
}

/**
 * Display paths returned for the vault folder start with the folder's
 * own segment (in whatever case Dropbox stored it); the engine only
 * ever sees the vault-relative remainder.
 */
function stripRootSegment(display: string): string {
  const p = normalizePath(display);
  const idx = p.indexOf("/");
  return idx === -1 ? "" : p.slice(idx + 1);
}

/**
 * JSON for the Dropbox-API-Arg header. Dropbox requires characters from
 * 0x7F up to be escaped as \uXXXX there (UTF-16 code units, so a
 * surrogate pair becomes two escapes); ASCII-only input is unchanged.
 */
export function apiArgHeader(arg: unknown): string {
  return JSON.stringify(arg).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Maps Dropbox HTTP errors onto ProviderError codes. Dropbox puts the
 * machine-readable summary in the JSON body's error_summary field.
 */
export function ensureOk(res: HttpResponse, endpoint: string): void {
  if (res.status >= 200 && res.status < 300) return;
  if (res.status === 401) {
    // Dropbox answers a token without the needed scope with 401 too;
    // the body tells the two apart (SHARE-SPEC 9.2). Only the feature
    // needing the scope stops; the connection itself is fine. Limited
    // to the sharing endpoints: the sync core keeps treating every 401
    // as auth, as before, so a scope problem there still surfaces as
    // "reconnect" instead of being swallowed by the share phase's code.
    if (endpoint.startsWith("sharing/") && /missing_scope/.test(res.text ?? "")) {
      throw new ProviderError("missing-scope", `Dropbox token lacks a required scope (${endpoint})`);
    }
    throw new ProviderError("auth", `Dropbox authentication failed (${endpoint})`);
  }
  if (res.status === 429) {
    throw new ProviderError("rate-limited", "Dropbox rate limit", retryAfterMsOf(res));
  }
  let summary: string;
  try {
    const parsed = JSON.parse(res.text) as { error_summary?: string };
    summary = parsed.error_summary ?? "";
  } catch {
    summary = "";
  }
  if (summary.startsWith("reset")) {
    throw new ProviderError("reset", "Dropbox cursor reset");
  }
  if (
    summary.includes("not_found") ||
    // Downloading a folder, or a path through a file, answers
    // path/not_file: for a download that means the same as
    // not_found — there is no file to read at this path (round 6,
    // L1). Other endpoints keep the distinction.
    (endpoint === "files/download" && summary.includes("not_file"))
  ) {
    throw new ProviderError("not-found", `Dropbox path not found (${endpoint}): ${summary}`);
  }
  if (summary.includes("too_many_write_operations") || summary.includes("internal_error") || res.status >= 500) {
    // Checked before "conflict": Dropbox can answer a write-lock clash
    // as e.g. "to/too_many_write_operations/..". Retry later.
    throw new ProviderError("transient", `Dropbox temporary failure (HTTP ${res.status}, ${endpoint}): ${summary}`);
  }
  if (summary.includes("conflict")) {
    throw new ProviderError("conflict", `Dropbox conflict (${endpoint}): ${summary}`);
  }
  throw new ProviderError("unknown", `Dropbox request failed (HTTP ${res.status}, ${endpoint}): ${summary}`);
}
