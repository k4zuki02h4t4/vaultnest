import type { Logger } from "../log/log";
import { ProviderError, type SyncProvider } from "../providers/provider";
import type { BaseStoreData } from "../state/store";
import type { ContentTransform } from "../transform/transform";
import {
  decodeUtf8Strict,
  hasBom,
  sha256Hex,
  stripBom,
  utf8,
  withBom,
} from "./hash";
import { conflictCopyPath, isMarkdownFile, numberedVariant } from "./paths";
import type { FileTriplet, Operation } from "./types";
import type { MergeOutcome } from "../merge/merge3";

/** The vault side of the world. Implemented over Obsidian's adapter in the
 *  app, and in memory for tests. */
export interface LocalAdapter {
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  /** Delete via the user's trash, never a hard delete (PLAN.md 10.3). */
  trash(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

/** Where pre-merge versions are kept so a merge can be undone (PLAN.md 9.2). */
export interface VersionSink {
  save(path: string, side: "local" | "remote", bytes: Uint8Array): Promise<void>;
  /** Optional housekeeping (age/count/size retention). Called at sync start. */
  prune?: () => Promise<void>;
}

export interface ExecutorDeps {
  provider: SyncProvider;
  local: LocalAdapter;
  transform: ContentTransform;
  /** Working copy of the base; committed via commitBase after every op. */
  base: BaseStoreData;
  commitBase: (base: BaseStoreData) => Promise<void>;
  versions: VersionSink;
  mergeText: (base: string, local: string, remote: string) => MergeOutcome;
  deviceName: string;
  now: () => Date;
  logger: Logger;
  /** Optional stat source so base entries can record mtime for the
   *  scanner's hash-skip optimization (PLAN.md 7.3). */
  localStat?: (path: string) => Promise<{ size: number; mtime?: number } | null>;
  /** Upper bound for caching a markdown body as a future merge base. */
  mergeBaseCacheLimit: number;
  /**
   * Cooperative stop (plugin unload / service dispose): checked before
   * each op; ops already committed stay committed (I4), the rest are
   * left for the next plan (audit A-6).
   */
  shouldStop?: () => boolean;
  /**
   * Make a path safe to overwrite or trash: flush any open view's
   * unflushed edits to disk (the view's own save), returning false
   * when the file is open somewhere that cannot be flushed.
   * Consulted immediately before writing, because disk checks cannot
   * see unflushed keystrokes (field-fix review M-1). Flushing first
   * and merging second — instead of deferring on a dirty guess — is
   * what keeps pulls working on files that stay open (field fix
   * F-3, discussion round 1).
   */
  prepareOpenFile?: (path: string) => Promise<boolean>;
}

export interface ExecutionReport {
  applied: Operation[];
  /** Ops that failed with an ordinary error; the rest of the plan continued. */
  failed: { op: Operation; error: Error }[];
  /**
   * Ops stopped because an open view of the file could not be
   * flushed (review SEN-24). Distinct from "the world changed":
   * replanning cannot help, so these do not set needsReplan; the
   * service reports them as deferred instead.
   */
  blocked: Operation[];
  /**
   * True when the world changed while the plan ran (rev mismatch, content
   * changed under us). The caller should rebuild the plan and run again
   * rather than forcing anything.
   */
  needsReplan: boolean;
}

/** Thrown inside the executor when a flush is refused; caught by
 *  executePlan and recorded as a blocked op (review SEN-24). */
export class FlushBlockedError extends Error {
  constructor(path: string) {
    super(`open file could not be flushed: ${path}`);
    this.name = "FlushBlockedError";
  }
}

/**
 * Executes a plan op by op. Invariants honored here:
 *  - I2: remote overwrites are always conditional (rev-checked by provider)
 *  - I3: a local overwrite happens only after re-verifying that the local
 *        content is still exactly what the planner saw
 *  - I4: the base is committed after each confirmed op, so an interruption
 *        at any point leaves a consistent, resumable state
 */
export async function executePlan(
  ops: readonly Operation[],
  triplets: readonly FileTriplet[],
  deps: ExecutorDeps,
): Promise<ExecutionReport> {
  const byPath = new Map(triplets.map((t) => [t.path, t]));
  const report: ExecutionReport = { applied: [], failed: [], blocked: [], needsReplan: false };

  for (const op of ops) {
    if (deps.shouldStop?.()) {
      deps.logger.debug("execution stopped (service disposed)");
      break;
    }
    const triplet = byPath.get(op.path);
    if (!triplet) {
      report.failed.push({ op, error: new Error(`no triplet for ${op.path}`) });
      continue;
    }
    try {
      const done = await executeOp(op, triplet, deps);
      if (done) {
        report.applied.push(op);
        await deps.commitBase(deps.base);
      } else {
        report.needsReplan = true;
        deps.logger.debug(`op skipped (world changed): ${op.type} ${op.path}`);
      }
    } catch (err) {
      if (err instanceof FlushBlockedError) {
        report.blocked.push(op);
        deps.logger.debug(`op blocked (open file not flushable): ${op.type} ${op.path}`);
      } else if (
        err instanceof ProviderError &&
        (err.code === "rev-mismatch" || err.code === "already-exists")
      ) {
        report.needsReplan = true;
        deps.logger.debug(`op needs replan: ${op.type} ${op.path} (${err.code})`);
      } else {
        report.failed.push({ op, error: err instanceof Error ? err : new Error(String(err)) });
        deps.logger.warn(`op failed: ${op.type} ${op.path}: ${String(err)}`);
      }
    }
  }
  return report;
}

/** Returns false when the op was skipped because the world moved on. */
async function executeOp(
  op: Operation,
  t: FileTriplet,
  deps: ExecutorDeps,
): Promise<boolean> {
  switch (op.type) {
    case "upload-new":
      return upload(op, t, deps, { mode: "create" });
    case "upload-update":
      return upload(op, t, deps, { mode: "match", rev: op.expectRev });
    case "download":
      return download(op, t, deps);
    case "delete-local":
      return deleteLocal(op, t, deps);
    case "delete-remote":
      return deleteRemote(op, deps);
    case "move-remote":
      return moveRemote(op, t, deps);
    case "drop-base": {
      delete deps.base.entries[op.path];
      return true;
    }
    case "converge": {
      if (!t.local || !t.remote) return false;
      const bytes = await deps.local.read(op.path);
      // The cached body must be exactly the content the base hash names:
      // if the user typed since planning, skip instead of poisoning the
      // merge base (review H3).
      if (!bytes || (await sha256Hex(bytes)) !== t.local.hash) return false;
      await recordBase(deps, op.path, t.local.hash, t.remote.rev, t.local.size, t.local, bytes);
      return true;
    }
    case "conflict":
      return resolveConflict(op, t, deps);
    case "merge":
      return merge(op, t, deps);
  }
}

/**
 * move-remote (review/MOVE-SPEC.md 4): carry a local rename to the
 * remote as a move, so the remote file keeps its identity. The move
 * itself has no rev precondition on Dropbox, so the source rev is
 * re-read first, and the rev the move returns is compared with that
 * verified freshRev afterwards: a mismatch (a peer edit slipped into
 * the window) keeps the base entry with its rev unset and replans instead of pairing the
 * old hash with an unverified rev. A destination clash or a vanished source replans; a
 * temporary failure fails the op (retried next run); only a definite
 * refusal falls back to the old upload + delete (MOVE-SPEC 4.2), which
 * loses the file's identity but never content.
 */
async function moveRemote(
  op: Extract<Operation, { type: "move-remote" }>,
  t: FileTriplet,
  deps: ExecutorDeps,
): Promise<boolean> {
  if (!t.local) return false;
  // The old path must still be gone locally, and the new one still
  // hold what the planner saw.
  if ((await deps.local.read(op.from)) !== null) return false;
  const bytes = await deps.local.read(op.path);
  if (!bytes || (await sha256Hex(bytes)) !== t.local.hash) return false;
  const oldBase = deps.base.entries[op.from];
  if (!oldBase) return false;

  if (!deps.provider.move) return fallbackMove(op, t, deps);
  const freshRev = deps.provider.getRev
    ? await deps.provider.getRev(op.from)
    : await deps.provider
        .download(op.from)
        .then((g) => g.rev)
        .catch((err: unknown) => {
          if (err instanceof ProviderError && err.code === "not-found") return undefined;
          throw err;
        });
  if (freshRev === undefined) return false;
  if (op.expectRev !== undefined && freshRev !== op.expectRev) return false;

  let moved: { rev?: string };
  try {
    moved = await deps.provider.move(op.from, op.path);
  } catch (err) {
    if (
      err instanceof ProviderError &&
      (err.code === "not-found" || err.code === "already-exists" || err.code === "conflict")
    ) {
      return false;
    }
    // Only a definite refusal by the provider (e.g. a case-only rename
    // move_v2 does not accept) falls back. Anything that may succeed
    // on a retry — auth, rate limit, 5xx, too_many_write_operations, a
    // network exception — fails the op instead, so the next run tries
    // the move again rather than losing the file's identity and its
    // shared link (MOVE-SPEC 4.2, D1).
    if (!(err instanceof ProviderError) || err.code !== "unknown") throw err;
    deps.logger.warn(`move failed, falling back to upload + delete: ${op.from} -> ${op.path}: ${String(err)}`);
    return fallbackMove(op, t, deps);
  }

  // The move has no rev precondition: a peer edit landing between the
  // rev read above and the move would travel to the new path. Verify
  // the rev the move left behind before pairing it with the old hash.
  // (Nothing in the base is mutated until this is settled.)
  let movedRev = moved.rev;
  if (movedRev === undefined && deps.provider.getRev) {
    try {
      movedRev = await deps.provider.getRev(op.path);
    } catch (err) {
      if (!(err instanceof ProviderError && err.code === "not-found")) throw err;
    }
  }
  if (movedRev !== undefined && movedRev !== freshRev) {
    // Keep the entry at the new path with its rev unset (like the
    // unverified branch below): the next session re-hashes the remote
    // instead of trusting the old hash, so an unchanged local file
    // becomes a clean download and an edited one can still three-way
    // merge from oldBase.cachedBody. The old hash is never paired with
    // the peer's rev.
    delete deps.base.entries[op.from];
    deps.base.entries[op.path] = { ...oldBase, rev: undefined, mtime: undefined };
    await deps.commitBase(deps.base);
    deps.logger.warn(
      `move raced a remote change, base entry dropped for a replan: ${op.from} -> ${op.path}`,
    );
    return false;
  }
  if (movedRev === undefined) {
    // The pairing cannot be verified: never trust it with a rev.
    delete deps.base.entries[op.from];
    if (t.local.hash !== oldBase.hash) {
      deps.base.entries[op.path] = { ...oldBase, rev: undefined, mtime: undefined };
      await deps.commitBase(deps.base);
      return false;
    }
    await recordBase(deps, op.path, oldBase.hash, undefined, bytes.byteLength, t.local, bytes);
    deps.logger.debug(`moved (rev unverified): ${op.from} -> ${op.path}`);
    return true;
  }

  // The remote now holds the OLD content under the new path: record
  // exactly that, so an interruption below leaves a consistent base
  // (the next plan sees a plain local edit).
  delete deps.base.entries[op.from];
  deps.base.entries[op.path] = {
    ...oldBase,
    rev: movedRev,
    mtime: undefined,
  };
  await deps.commitBase(deps.base);

  if (t.local.hash !== oldBase.hash) {
    // Renamed, then edited before the sync: upload the edit on top.
    const stored = await deps.transform.encode(bytes);
    const result = await deps.provider.upload(op.path, stored, {
      mode: "match",
      rev: movedRev,
    });
    await recordBase(deps, op.path, t.local.hash, result.rev, bytes.byteLength, t.local, bytes);
  } else {
    await recordBase(deps, op.path, oldBase.hash, movedRev, bytes.byteLength, t.local, bytes);
  }
  deps.logger.debug(`moved: ${op.from} -> ${op.path}`);
  return true;
}

/** The pre-0.4.0 behavior for a rename: upload the new path, delete the old. */
async function fallbackMove(
  op: Extract<Operation, { type: "move-remote" }>,
  t: FileTriplet,
  deps: ExecutorDeps,
): Promise<boolean> {
  const uploaded = await upload(
    { type: "upload-new", path: op.path },
    t,
    deps,
    { mode: "create" },
  );
  if (!uploaded) return false;
  await deps.commitBase(deps.base);
  return deleteRemote({ type: "delete-remote", path: op.from, expectRev: op.expectRev }, deps);
}

async function deleteRemote(
  op: Extract<Operation, { type: "delete-remote" }>,
  deps: ExecutorDeps,
): Promise<boolean> {
  {
      // Re-check: if the user recreated the file since planning, keep it
      // and let the next plan decide (nothing is lost either way).
      if ((await deps.local.read(op.path)) !== null) return false;
      // Enforce expectRev against the CURRENT remote state, read
      // fresh: a rev served from this run's download cache can be the
      // triplet-time rev, which would make the check pass trivially
      // while a peer edit made since (e.g. while a confirmation modal
      // sat open) gets deleted (I1, audit A-1). Providers whose delete
      // is itself rev-conditional (Dropbox parent_rev) still get the
      // atomic server-side check as the last word.
      let downloaded: { bytes: Uint8Array; rev?: string } | null = null;
      let freshRev: string | undefined;
      if (deps.provider.getRev) {
        freshRev = await deps.provider.getRev(op.path);
        if (freshRev === undefined) {
          // Already gone remotely: the delete's end state is reached.
          delete deps.base.entries[op.path];
          return true;
        }
      } else {
        try {
          downloaded = await deps.provider.download(op.path);
        } catch (err) {
          if (err instanceof ProviderError && err.code === "not-found") {
            delete deps.base.entries[op.path];
            return true;
          }
          throw err;
        }
        freshRev = downloaded.rev;
      }
      if (
        op.expectRev !== undefined &&
        freshRev !== undefined &&
        freshRev !== op.expectRev
      ) {
        return false; // changed since planning: replan, changed side wins
      }
      if (!deps.provider.capabilities.trash) {
        // The provider cannot undo this delete, so keep a safety copy of
        // the remote body in the version store first (I1). The body
        // must be the version just rev-checked: if the download reports
        // a different rev, the file moved again — replan instead.
        const got = downloaded ?? (await deps.provider.download(op.path));
        if (
          got.rev !== undefined &&
          freshRev !== undefined &&
          got.rev !== freshRev
        ) {
          return false;
        }
        const bytes = await deps.transform.decode(got.bytes);
        await deps.versions.save(op.path, "remote", bytes);
      }
      await deps.provider.delete(op.path, op.expectRev);
      delete deps.base.entries[op.path];
      return true;
  }
}

async function upload(
  op: Operation,
  t: FileTriplet,
  deps: ExecutorDeps,
  expect: { mode: "create" } | { mode: "match"; rev?: string },
): Promise<boolean> {
  const bytes = await deps.local.read(op.path);
  if (!bytes || !t.local) return false;
  // I3-style re-verification: upload only what the planner saw.
  if ((await sha256Hex(bytes)) !== t.local.hash) return false;
  const stored = await deps.transform.encode(bytes);
  const result = await deps.provider.upload(op.path, stored, expect);
  await recordBase(deps, op.path, t.local.hash, result.rev, bytes.byteLength, t.local, bytes);
  return true;
}

async function download(op: Operation, t: FileTriplet, deps: ExecutorDeps): Promise<boolean> {
  // I3: never overwrite local content that changed since planning.
  if (!(await localStillAsPlanned(op.path, t, deps))) return false;
  const got = await deps.provider.download(op.path);
  const bytes = await deps.transform.decode(got.bytes);
  const hash = await sha256Hex(bytes);
  // The remote may have moved past the plan (rev/hash changed): do not
  // write a version the planner never saw; the next plan will handle it.
  if (t.remote && hash !== t.remote.hash) return false;
  // Re-verify immediately before writing: the download took network time,
  // during which the user may have typed (review H4, TOCTOU).
  if (!(await localStillAsPlanned(op.path, t, deps))) return false;
  await deps.local.write(op.path, bytes);
  await recordBase(deps, op.path, hash, got.rev, bytes.byteLength, null, bytes);
  return true;
}

/**
 * True when the local file is still exactly what the planner saw.
 * The flush comes FIRST, the disk read second (review SEN-12): an
 * open view's save is asked for before anything is compared, so
 * edits it writes out are seen by the comparison — and stop the op
 * like any other change — instead of being overwritten by it.
 */
async function localStillAsPlanned(
  path: string,
  t: FileTriplet,
  deps: ExecutorDeps,
): Promise<boolean> {
  await openEditsClear(path, deps);
  const current = await deps.local.read(path);
  if (t.local) {
    if (current === null || (await sha256Hex(current)) !== t.local.hash) {
      return false;
    }
  } else if (current !== null) {
    return false;
  }
  return true;
}

/**
 * The disk half of localStillAsPlanned cannot see keystrokes that
 * autosave has not flushed yet (Obsidian saves about 2s after typing
 * stops), so before overwriting or trashing a file, any open view
 * is first asked to save: its edits land on disk and join the plan
 * as ordinary local content (field-fix review M-1, discussion
 * round 1). A file that is not open, or whose views all flushed,
 * is clear; a view that cannot be flushed stops the op with a
 * FlushBlockedError, which executePlan records as blocked rather
 * than as a world change (review SEN-24).
 */
async function openEditsClear(path: string, deps: ExecutorDeps): Promise<void> {
  if (!deps.prepareOpenFile) return;
  if (!(await deps.prepareOpenFile(path))) throw new FlushBlockedError(path);
}

async function deleteLocal(op: Operation, t: FileTriplet, deps: ExecutorDeps): Promise<boolean> {
  // The planner only plans this when local == base. Flush first,
  // then re-verify (I3, review SEN-12): if an open view's save —
  // or the user's typing behind it — changed the file, keep it and
  // let the next plan decide.
  await openEditsClear(op.path, deps);
  const current = await deps.local.read(op.path);
  if (!current) {
    delete deps.base.entries[op.path];
    return true;
  }
  const currentHash = await sha256Hex(current);
  if (!t.base || currentHash !== t.base.hash) return false;
  // Soft delete. A delete-local op is UNWITNESSED by definition: it
  // comes from the remote side and nobody was seen deleting the file
  // here (guard.ts, witnessed vs unwitnessed). So before the file goes
  // to the trash, its bytes are copied into the version store, which
  // guarantees a copy no older than its freshness bound (a duplicate
  // is only reused while fresh) and never evicts it early. If the copy
  // cannot be saved the op fails (executePlan logs "op failed" and
  // lists it in report.failed), the file is NOT trashed, and the base
  // entry stays, so the next sync retries. An unwitnessed delete never
  // proceeds without its copy. The error names the cause (store full,
  // path too long, ...) because that line is what the user can find.
  // There is deliberately no "witnessed" variant: a deletion the plugin
  // saw the user make is a delete-remote, which needs no local copy.
  try {
    await deps.versions.save(op.path, "local", current);
  } catch (err) {
    throw new Error(
      `not deleted, the safety copy could not be saved (${err instanceof Error ? err.message : String(err)}): ${op.path}`,
      { cause: err },
    );
  }
  // Re-verify right before trashing (SEC-2): the copy took time, and
  // what gets trashed must be exactly the bytes that were copied. A
  // changed, replaced or vanished file fails the op instead; the next
  // plan works from the file as it is now.
  const beforeTrash = await deps.local.read(op.path);
  if (!beforeTrash || (await sha256Hex(beforeTrash)) !== currentHash) {
    throw new Error(`not deleted, the file changed after its safety copy was saved: ${op.path}`);
  }
  await deps.local.trash(op.path);
  delete deps.base.entries[op.path];
  return true;
}

async function resolveConflict(
  op: { path: string; expectRev?: string },
  t: FileTriplet,
  deps: ExecutorDeps,
): Promise<boolean> {
  // Flush before reading, as in merge (review SEN-12): the local
  // side of a conflict must include what the open view holds.
  await openEditsClear(op.path, deps);
  const localBytes = await deps.local.read(op.path);
  if (!localBytes || !t.local) return false;
  if ((await sha256Hex(localBytes)) !== t.local.hash) return false;

  const got = await deps.provider.download(op.path);
  const remoteBytes = await deps.transform.decode(got.bytes);

  // The local file may have changed during the download; if so, stop and
  // let the next plan work from the fresh state.
  const localNow = await deps.local.read(op.path);
  if (!localNow || (await sha256Hex(localNow)) !== t.local.hash) return false;

  // Preserve the remote body as a conflict copy first (I1), then let the
  // local file stay canonical with a rev-checked upload (I2). The copy
  // name is made unique so an earlier conflict copy is never overwritten
  // (review H2); an existing copy with identical content is reused instead
  // of piling up duplicates after a failed attempt (review N20).
  const copyPath = await uniqueConflictPath(op.path, deps, remoteBytes);
  const existingCopy = await deps.local.read(copyPath);
  let preservedInStore = false;
  if (existingCopy === null) {
    await deps.local.write(copyPath, remoteBytes);
  } else if ((await sha256Hex(existingCopy)) !== (await sha256Hex(remoteBytes))) {
    // Every candidate name is taken by different content: keep the
    // remote body in the version store instead of losing it (I1,
    // audit A-9). If this save throws, the op fails before the upload
    // and the remote stays untouched. The copy then lives under the
    // version store's retention, like pre-merge versions (PLAN 9.2).
    await deps.versions.save(op.path, "remote", remoteBytes);
    preservedInStore = true;
    deps.logger.warn(
      `conflict copy names exhausted for ${op.path}; remote version kept in the version store`,
    );
  }
  const stored = await deps.transform.encode(localBytes);
  const result = await deps.provider.upload(op.path, stored, {
    mode: "match",
    rev: op.expectRev,
  });
  await recordBase(deps, op.path, t.local.hash, result.rev, localBytes.byteLength, t.local, localBytes);
  deps.logger.info(
    preservedInStore
      ? `conflict kept both versions: ${op.path} (remote saved to the version store)`
      : `conflict kept both versions: ${op.path} (remote saved as ${copyPath})`,
  );
  return true;
}

async function uniqueConflictPath(
  path: string,
  deps: ExecutorDeps,
  content: Uint8Array,
): Promise<string> {
  const base = conflictCopyPath(path, deps.now(), deps.deviceName);
  const contentHash = await sha256Hex(content);
  const candidates = [base];
  for (let n = 2; n < 1000; n++) candidates.push(numberedVariant(base, n));
  for (const candidate of candidates) {
    const existing = await deps.local.read(candidate);
    if (existing === null) return candidate;
    if ((await sha256Hex(existing)) === contentHash) return candidate;
  }
  return numberedVariant(base, 1000);
}

async function merge(
  op: { path: string; expectRev?: string },
  t: FileTriplet,
  deps: ExecutorDeps,
): Promise<boolean> {
  // Flush before reading anything: the merge must run against what
  // the open view actually holds, not a pre-save snapshot of it
  // (review SEN-12).
  await openEditsClear(op.path, deps);
  const baseEntry = deps.base.entries[op.path];
  if (!baseEntry?.cachedBody) return resolveConflict(op, t, deps);

  const localBytes = await deps.local.read(op.path);
  if (!localBytes || !t.local) return false;
  if ((await sha256Hex(localBytes)) !== t.local.hash) return false;

  const got = await deps.provider.download(op.path);
  const remoteBytes = await deps.transform.decode(got.bytes);

  // Decode strictly: a lossy decode would corrupt non-UTF-8 content on
  // both sides. BOM is remembered and restored on the merged output.
  let outcome;
  let bom: boolean;
  try {
    // The merged result replaces the local file, so the local side's BOM
    // decides: if the user removed the BOM locally it stays removed.
    bom = hasBom(localBytes);
    outcome = deps.mergeText(
      decodeUtf8Strict(stripBom(baseEntry.cachedBody)),
      decodeUtf8Strict(stripBom(localBytes)),
      decodeUtf8Strict(stripBom(remoteBytes)),
    );
  } catch {
    return resolveConflict(op, t, deps);
  }
  if (!outcome.clean) return resolveConflict(op, t, deps);

  // The user may have typed during the download/merge; never overwrite
  // keystrokes that exist nowhere else (review H4, I1/I3). This final
  // verification comes before the version saves on purpose: when it
  // stops the op, no unused pre-merge copies are left behind
  // (review SEN-22).
  if (!(await localStillAsPlanned(op.path, t, deps))) return false;

  // Keep both pre-merge versions before anything is overwritten (PLAN 9.2).
  await deps.versions.save(op.path, "local", localBytes);
  await deps.versions.save(op.path, "remote", remoteBytes);

  const mergedBody = utf8(outcome.text);
  const mergedBytes = bom ? withBom(mergedBody) : mergedBody;
  await deps.local.write(op.path, mergedBytes);
  const stored = await deps.transform.encode(mergedBytes);
  const result = await deps.provider.upload(op.path, stored, {
    mode: "match",
    rev: op.expectRev,
  });
  const hash = await sha256Hex(mergedBytes);
  await recordBase(deps, op.path, hash, result.rev, mergedBytes.byteLength, null, mergedBytes);
  deps.logger.info(`auto-merged: ${op.path}`);
  return true;
}

async function recordBase(
  deps: ExecutorDeps,
  path: string,
  hash: string,
  rev: string | undefined,
  size: number,
  _localSnapshot: FileTriplet["local"],
  bodyForCache?: Uint8Array,
): Promise<void> {
  const cacheable =
    bodyForCache && isMarkdownFile(path) && bodyForCache.byteLength <= deps.mergeBaseCacheLimit
      ? new Uint8Array(bodyForCache)
      : undefined;
  // Only record an mtime that provably belongs to the recorded hash: stat
  // the file, then re-read it and confirm the content still hashes to the
  // value being stored. A same-size edit made during the operation would
  // otherwise pair the new mtime with the old hash and hide the edit from
  // every later scan (review N4).
  let mtime: number | undefined;
  const stat = deps.localStat ? await deps.localStat(path) : null;
  if (stat?.mtime !== undefined && stat.size === size) {
    const current = await deps.local.read(path);
    if (current && (await sha256Hex(current)) === hash) mtime = stat.mtime;
  }
  deps.base.entries[path] = {
    hash,
    rev,
    size,
    mtime,
    cachedBody: cacheable,
    encrypted: deps.transform.enabled || undefined,
  };
}
