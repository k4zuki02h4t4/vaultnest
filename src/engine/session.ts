import { ProviderError, type RemoteEntry } from "../providers/provider";
import type { BaseStoreData, BaseEntry } from "../state/store";
import { normalizePath, pathKey } from "./paths";
import type { FileTriplet, PresentFile } from "./types";

/**
 * Builds the (base, local, remote) triplets the planner consumes.
 *
 * All three sources are matched by a normalized key first (NFC, and
 * case-folded for case-insensitive providers): a file whose name merely
 * *looks* different to a raw string comparison (NFD on macOS, different
 * casing from Dropbox) must still be recognized as the same file, or the
 * planner would treat it as deleted (review H1/M10).
 *
 * Remote hashes need care (PLAN.md 5.3): the comparison truth is our own
 * SHA-256 of the plaintext. When a remote file's rev still matches the
 * base, its content is unchanged and the base hash can be reused without
 * a download. Otherwise the caller supplies hashRemote, which downloads
 * the file (through the transform layer) and hashes the plaintext.
 */
export interface TripletBuildDeps {
  base: BaseStoreData;
  local: ReadonlyMap<string, PresentFile>;
  remote: readonly RemoteEntry[];
  hashRemote: (entry: RemoteEntry) => Promise<string>;
  /** Paths that exist locally but do not participate (oversized/excluded). */
  blockedLocalPaths?: ReadonlySet<string>;
  /** Paths that exist remotely but do not participate (oversized). */
  blockedRemotePaths?: ReadonlySet<string>;
  /** Provider treats paths case-insensitively (Dropbox, Google Drive). */
  caseInsensitive?: boolean;
  /** Called when one file's remote hash cannot be computed and the
   *  file is blocked for this run (audit A-10). Auth and rate-limit
   *  errors are NOT reported here: they abort the build instead,
   *  because they affect every file, not just this one. */
  onHashError?: (path: string, err: unknown) => void;
  /** Cooperative stop (service disposed mid-build): the per-key loop
   *  breaks before the next remote download. The result is partial;
   *  the caller checks its own stop state before planning with it. */
  shouldStop?: () => boolean;
}

export async function buildTriplets(deps: TripletBuildDeps): Promise<FileTriplet[]> {
  const keyOf = (p: string): string =>
    deps.caseInsensitive ? pathKey(p) : normalizePath(p);

  // Two distinct paths folding to one key (a.md and A.md on a
  // case-insensitive provider) cannot be synced safely: block the key.
  const collisionKeys = new Set<string>();

  const localByKey = new Map<string, { path: string; file: PresentFile }>();
  for (const [rawPath, file] of deps.local) {
    const key = keyOf(rawPath);
    const existing = localByKey.get(key);
    if (!existing) {
      localByKey.set(key, { path: normalizePath(rawPath), file });
    } else if (existing.path !== normalizePath(rawPath)) {
      collisionKeys.add(key);
    }
  }

  const remoteByKey = new Map<string, RemoteEntry>();
  for (const entry of deps.remote) {
    const key = keyOf(entry.path);
    const existing = remoteByKey.get(key);
    if (!existing) {
      remoteByKey.set(key, entry);
    } else if (normalizePath(existing.path) !== normalizePath(entry.path)) {
      collisionKeys.add(key);
    }
  }

  const baseGroups = new Map<string, { rawPath: string; path: string; entry: BaseEntry }[]>();
  for (const [rawPath, entry] of Object.entries(deps.base.entries)) {
    const key = keyOf(rawPath);
    const group = baseGroups.get(key) ?? [];
    group.push({ rawPath, path: normalizePath(rawPath), entry });
    baseGroups.set(key, group);
  }
  const baseByKey = new Map<string, { path: string; entry: BaseEntry }>();
  for (const [key, group] of baseGroups) {
    // A case-only rename can leave two base entries for one key. Keep the
    // one matching the local display path (else the first) and prune the
    // stale duplicates from the working base so they cannot resurrect
    // deleted files or poison later merges (review N5).
    const localPath = localByKey.get(key)?.path;
    const first = group[0];
    // Groups are created by pushing, so a group is never empty. Fail
    // loudly rather than silently drop the key's base entries if that
    // invariant is ever broken.
    if (!first) throw new Error(`empty base group for key ${key}`);
    const winner = group.find((g) => g.path === localPath) ?? first;
    baseByKey.set(key, { path: winner.path, entry: winner.entry });
    if (group.length > 1) {
      for (const g of group) {
        if (g !== winner) delete deps.base.entries[g.rawPath];
      }
    }
  }

  const blockedKeys = new Set<string>();
  for (const p of deps.blockedLocalPaths ?? []) blockedKeys.add(keyOf(p));
  for (const p of deps.blockedRemotePaths ?? []) blockedKeys.add(keyOf(p));

  const keys = new Set<string>([
    ...localByKey.keys(),
    ...remoteByKey.keys(),
    ...baseByKey.keys(),
  ]);

  const triplets: FileTriplet[] = [];
  for (const key of [...keys].sort()) {
    if (deps.shouldStop?.()) break;
    const localInfo = localByKey.get(key);
    const remoteEntry = remoteByKey.get(key);
    const baseInfo = baseByKey.get(key);
    const baseEntry = baseInfo?.entry;
    // Canonical display path: prefer the local casing/spelling.
    const path = localInfo?.path ?? (remoteEntry ? normalizePath(remoteEntry.path) : (baseInfo?.path ?? key));

    let remote: PresentFile | null = null;
    if (remoteEntry) {
      if (baseEntry && baseEntry.rev !== undefined && baseEntry.rev === remoteEntry.rev) {
        remote = { hash: baseEntry.hash, size: remoteEntry.size, rev: remoteEntry.rev };
      } else if (blockedKeys.has(key)) {
        // Blocked paths are never planned, so their hash is never used;
        // skip the download entirely (an oversized remote file would
        // otherwise be pulled into memory on every sync, review NM4).
        remote = { hash: baseEntry?.hash ?? "", size: remoteEntry.size, rev: remoteEntry.rev };
      } else {
        try {
          remote = {
            hash: await deps.hashRemote(remoteEntry),
            size: remoteEntry.size,
            rev: remoteEntry.rev,
          };
        } catch (err) {
          // Run-wide failures (auth, rate limit) must not be mistaken
          // for one bad file: they abort the run, whose caller already
          // knows how to surface them (audit A-10).
          if (
            err instanceof ProviderError &&
            (err.code === "auth" || err.code === "rate-limited")
          ) {
            throw err;
          }
          // One undownloadable file must not starve the whole vault:
          // block it for this run (the same treatment oversized and
          // collided paths get) and continue with the rest; it is
          // retried naturally on the next run (audit A-10).
          blockedKeys.add(key);
          deps.onHashError?.(remoteEntry.path, err);
          remote = {
            hash: baseEntry?.hash ?? "",
            size: remoteEntry.size,
            rev: remoteEntry.rev,
          };
        }
      }
    }

    triplets.push({
      path,
      base: baseEntry
        ? { hash: baseEntry.hash, size: baseEntry.size, rev: baseEntry.rev }
        : null,
      local: localInfo?.file ?? null,
      remote,
      baseContentAvailable: baseEntry?.cachedBody !== undefined,
      localBlocked: blockedKeys.has(key) || collisionKeys.has(key),
    });
  }
  return triplets;
}
