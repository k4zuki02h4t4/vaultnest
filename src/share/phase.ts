import { sha256Hex, fromUtf8 } from "../engine/hash";
import { isConflictCopyPath, isMarkdownFile, normalizePath, pathKey } from "../engine/paths";
import type { Logger } from "../log/log";
import { ProviderError, type ShareLink, type ShareLinks } from "../providers/provider";
import {
  approvalKey,
  CREATE_CAP_PER_RUN,
  decideOne,
  guardTrips,
  isExpired,
  planShares,
  sameAction,
  type ShareAction,
  type ShareDecision,
  type ShareNoteInput,
} from "./plan";
import { readShareProps, type SharePropsChange, type ShareProps, type YamlParser } from "./props";

export type { SharePropsChange };

/** "done", or "deferred" when the note is open where it cannot be saved. */
export type WriteOutcome = "done" | "deferred";

export interface SharePhaseDeps {
  sharing: ShareLinks;
  caseInsensitive: boolean;
  readLocal(path: string): Promise<Uint8Array | null>;
  /** Fresh provider-side existence check (re-verification). */
  fileExists(path: string): Promise<boolean>;
  writeProps(path: string, change: SharePropsChange): Promise<WriteOutcome>;
  parseYaml: YamlParser;
  /**
   * Make an open editor on the path save, so the file on disk holds the
   * editor's latest text. False when it cannot be saved. R8 calls this
   * before its pre-write re-check reads the file (6.7).
   */
  flushNote?(path: string): Promise<boolean>;
  logger: Logger;
  now(): Date;
}

export interface ShareNoteRef {
  path: string;
  /** Content hash when already known (props cache key). */
  hash?: string;
}

export interface SharePhaseInput {
  notes: readonly ShareNoteRef[];
  /** Keys (per keyOf) of files present on the provider after the sync. */
  remoteKeys: ReadonlySet<string>;
  triggerKey: string;
  paused: boolean;
  approved: ReadonlySet<string>;
  /** The first run after enabling: the create guard does not apply. */
  firstRun: boolean;
  shouldStop(): boolean;
}

export interface SharePhaseResult {
  /** Why the phase stopped as a whole, if it did. */
  stoppedBy?: "list-failed" | "missing-scope" | "auth" | "stopped";
  created: string[];
  adopted: string[];
  /**
   * R8: links added on the provider's side were adopted and publish was
   * written true. Only notes whose write succeeded (deferred ones are
   * counted when a later run writes them), so each is reported once.
   */
  adoptedPublished: string[];
  revoked: string[];
  unpublished: string[];
  removedUrl: string[];
  deferredWrites: string[];
  invalid: { path: string; reason: string }[];
  nonPublic: { path: string; key: string }[];
  failed: { path: string; kind: ShareAction["kind"]; message: string }[];
  /** Guard-stopped batches awaiting approval (SHARE-SPEC 6.5). */
  pendingCreate: ShareDecision[];
  pendingDestructive: ShareDecision[];
  /** Work the next run can advance (cap overflow, rate limit). */
  carryOver: boolean;
  retryAfterMs?: number;
  /** Approval entries still pending after this run. */
  approvedRemaining: string[];
  /**
   * Paused runs only: notes with a live own link whose sharelink could
   * not be resolved to one receipt (case-variant keys only, or broken
   * frontmatter that mentions the keys). Their links were not revoked.
   */
  unresolved: string[];
}

export interface ShareInspection {
  decisions: ShareDecision[];
  links: ShareLink[];
  /** Paths of managed notes (publish true, or a usable sharelink). */
  managed: Set<string>;
  props: Map<string, ShareProps>;
  /** The planner's input per note path (reality A/B as planned). */
  inputs: Map<string, ShareNoteInput>;
}

/** True for files the share phase may ever act on (SHARE-SPEC 5). */
export function isShareTarget(path: string): boolean {
  return isMarkdownFile(path) && !isConflictCopyPath(path);
}

const PROPS_CACHE_LIMIT = 20_000;

/**
 * The share phase (SHARE-SPEC chapter 6). Holds only a parse cache
 * keyed by content hash; every decision is re-derived from the note,
 * its receipt, and the provider's reality on each run.
 */
export class SharePhase {
  private propsCache = new Map<string, ShareProps>();

  constructor(private readonly deps: SharePhaseDeps) {}

  private keyOf(p: string): string {
    return this.deps.caseInsensitive ? pathKey(p) : normalizePath(p);
  }

  /** Parse a note's share properties, through the hash-keyed cache. */
  async propsOf(ref: ShareNoteRef, triggerKey: string): Promise<ShareProps | null> {
    if (ref.hash) {
      const hit = this.propsCache.get(`${triggerKey}\n${ref.hash}`);
      if (hit) return hit;
    }
    const bytes = await this.deps.readLocal(ref.path);
    if (!bytes) return null;
    const hash = await sha256Hex(bytes);
    const props = readShareProps(
      fromUtf8(bytes),
      triggerKey,
      this.deps.parseYaml,
      (u) => this.deps.sharing.linkKeyOf(u),
    );
    if (this.propsCache.size >= PROPS_CACHE_LIMIT) this.propsCache.clear();
    this.propsCache.set(`${triggerKey}\n${hash}`, props);
    return props;
  }

  /** Fresh props, bypassing the cache (re-check before acting). */
  private async freshProps(path: string, triggerKey: string): Promise<ShareProps | null> {
    return this.propsOf({ path }, triggerKey);
  }

  /**
   * Evaluate every note without acting: the run's decisions, and the
   * settings screen's preview and list (SHARE-SPEC 12.2, 12.3).
   * Throws when the link listing fails (R0).
   */
  async inspect(
    notes: readonly ShareNoteRef[],
    remoteKeys: ReadonlySet<string>,
    triggerKey: string,
    paused: boolean,
  ): Promise<ShareInspection> {
    const links = await this.deps.sharing.listLinks();
    const linksByKey = new Map<string, ShareLink[]>();
    for (const l of links) {
      const k = this.keyOf(l.path);
      linksByKey.set(k, [...(linksByKey.get(k) ?? []), l]);
    }
    const inputs: ShareNoteInput[] = [];
    const inputsByPath = new Map<string, ShareNoteInput>();
    const managed = new Set<string>();
    const propsByPath = new Map<string, ShareProps>();
    for (const ref of notes) {
      if (!isShareTarget(ref.path)) continue;
      const props = await this.propsOf(ref, triggerKey);
      if (!props) continue;
      const isManaged = props.publish === "T" || props.shareKey !== null;
      const ownLinks = linksByKey.get(this.keyOf(ref.path)) ?? [];
      // Unmanaged notes are never touched (SHARE-SPEC 3), except two:
      // an invalid publish is kept so it can be reported (R2), and a
      // note whose file has a link is kept as an R8 candidate (case 6).
      // Unparseable frontmatter is never an R8 candidate (6.7).
      if (!isManaged && props.publish !== "invalid" && (ownLinks.length === 0 || props.unparseable)) {
        continue;
      }
      if (isManaged) managed.add(ref.path);
      propsByPath.set(ref.path, props);
      const input: ShareNoteInput = {
        path: ref.path,
        publish: props.publish,
        ...(props.unparseable ? { unparseable: true } : {}),
        shareKey: props.shareKey,
        excluded: false,
        fileExists: remoteKeys.has(this.keyOf(ref.path)),
        links: ownLinks,
      };
      inputs.push(input);
      inputsByPath.set(ref.path, input);
    }
    const decisions = planShares({
      linksComplete: true,
      paused,
      notes: inputs,
      now: this.deps.now(),
    });
    return { decisions, links, managed, props: propsByPath, inputs: inputsByPath };
  }

  async run(input: SharePhaseInput): Promise<SharePhaseResult> {
    const result: SharePhaseResult = {
      created: [],
      adopted: [],
      adoptedPublished: [],
      revoked: [],
      unpublished: [],
      removedUrl: [],
      deferredWrites: [],
      invalid: [],
      nonPublic: [],
      failed: [],
      pendingCreate: [],
      pendingDestructive: [],
      carryOver: false,
      approvedRemaining: [...input.approved],
      unresolved: [],
    };

    // Steps 1-4: reality A (all pages), reality B, props, plan.
    let inspection: ShareInspection;
    try {
      inspection = await this.inspect(input.notes, input.remoteKeys, input.triggerKey, input.paused);
    } catch (err) {
      result.stoppedBy = stopReason(err) ?? "list-failed";
      if (err instanceof ProviderError && err.code === "rate-limited") {
        result.carryOver = true;
        result.retryAfterMs = err.retryAfterMs;
      }
      this.deps.logger.warn(`share phase skipped: link listing failed (${errCode(err)})`);
      return result;
    }
    const { decisions, props } = inspection;

    // Emergency pause revokes only receipt links. A note with a live link
    // but no single readable receipt cannot be revoked; report it so the
    // caller does not treat the pause as complete.
    if (input.paused) {
      const now = this.deps.now();
      for (const note of inspection.inputs.values()) {
        if (note.shareKey !== null) continue;
        if (!note.links.some((l) => !isExpired(l, now))) continue;
        const variants = props.get(note.path)?.shareLinkVariants ?? [];
        // "invalid" counts only for unparseable frontmatter (a receipt may
        // exist in the text but cannot be read); a type-invalid publish
        // value with no sharelink is not plugin-managed.
        if (
          note.publish === "T" ||
          (note.publish === "invalid" && note.unparseable === true) ||
          variants.length > 0
        ) {
          result.unresolved.push(note.path);
        }
      }
    }

    // Approvals stay only while their candidate is still pending in
    // the same form (SHARE-SPEC 6.5: "until processed").
    const currentKeys = new Set(
      decisions.map((d) => approvalKey(d.action.kind, this.keyOf(d.path))),
    );
    const approvedNow = new Set([...input.approved].filter((k) => currentKeys.has(k)));
    const isApproved = (d: ShareDecision): boolean =>
      approvedNow.has(approvalKey(d.action.kind, this.keyOf(d.path)));

    const creates: ShareDecision[] = [];
    const destructive: ShareDecision[] = [];
    const pausedRevokes: ShareDecision[] = [];
    const removals: ShareDecision[] = [];
    const adopts: ShareDecision[] = [];
    // R8: no approval gate (owner's decision C6-3), and not counted by
    // the create or revoke guards below.
    const adoptPublishes: ShareDecision[] = [];
    for (const d of decisions) {
      const a = d.action;
      if (a.kind === "invalid") {
        const p = props.get(d.path);
        result.invalid.push({ path: d.path, reason: p?.invalidReason ?? "type" });
      } else if (a.kind === "create") creates.push(d);
      else if (a.kind === "unpublish" || (a.kind === "revoke" && a.rule === "R5")) destructive.push(d);
      else if (a.kind === "revoke") pausedRevokes.push(d);
      else if (a.kind === "remove-url") removals.push(d);
      else if (a.kind === "adopt") adopts.push(d);
      else if (a.kind === "adopt-publish") adoptPublishes.push(d);
    }

    // Create guard: population = notes with publish true.
    const publishTrue = [...props.values()].filter((p) => p.publish === "T").length;
    const unapprovedCreates = creates.filter((d) => !isApproved(d));
    let createsToRun = creates;
    if (!input.firstRun && guardTrips(unapprovedCreates.length, publishTrue)) {
      result.pendingCreate = unapprovedCreates;
      createsToRun = creates.filter(isApproved);
    }

    let halted = false;
    const handleProviderError = (d: ShareDecision, err: unknown): void => {
      const reason = stopReason(err);
      if (err instanceof ProviderError && err.code === "rate-limited") {
        result.carryOver = true;
        result.retryAfterMs = err.retryAfterMs;
        halted = true;
        return;
      }
      if (reason) {
        result.stoppedBy = reason;
        halted = true;
        return;
      }
      result.failed.push({ path: d.path, kind: d.action.kind, message: errCode(err) });
      this.deps.logger.warn(`share ${d.action.kind} failed for ${d.path} (${errCode(err)})`);
    };
    const stopNow = (): boolean => {
      if (halted) return true;
      if (input.shouldStop()) {
        result.stoppedBy = "stopped";
        halted = true;
      }
      return halted;
    };

    // Destructive work first re-checks the one file (step 5): fresh
    // links (direct only), fresh existence, fresh note props. Any
    // disagreement with the plan leaves the note alone this run.
    // R8 uses it too: it overwrites a value the user wrote, so it gets
    // the same fresh provider-side look (6.7).
    const recheck = async (
      d: ShareDecision,
    ): Promise<{ action: ShareAction; props: ShareProps } | null> => {
      const fresh = await this.deps.sharing.listLinksForFile(d.path);
      const exists = await this.deps.fileExists(d.path);
      const p = await this.freshProps(d.path, input.triggerKey);
      if (!p) return null;
      const again = decideOne(
        {
          path: d.path,
          publish: p.publish,
          ...(p.unparseable ? { unparseable: true } : {}),
          shareKey: p.shareKey,
          excluded: false,
          fileExists: exists,
          links: fresh,
        },
        input.paused,
        this.deps.now(),
      );
      return { action: again, props: p };
    };
    const verify = async (
      d: ShareDecision,
    ): Promise<{ action: ShareAction; props: ShareProps } | null> => {
      const r = await recheck(d);
      if (!r) return null;
      if (!sameAction(r.action, d.action)) {
        this.deps.logger.debug(`share re-check disagrees; left alone this run: ${d.path}`);
        return null;
      }
      return r;
    };

    // Stale receipts get the fresh look first (6.2 step 5), before the
    // guard: a link found live there is a revoke the plan did not show,
    // and it must be counted with the planned ones.
    const checkedRemovals = new Map<string, { action: ShareAction; props: ShareProps }>();
    const discoveredRevokes: ShareDecision[] = [];
    for (const d of removals) {
      if (stopNow()) break;
      try {
        const r = await recheck(d);
        if (!r) continue;
        checkedRemovals.set(d.path, r);
        // R4 (paused) is the emergency stop: never guarded, so it runs
        // below without waiting for approval.
        if (r.action.kind === "revoke" && r.action.rule !== "R4") discoveredRevokes.push(d);
      } catch (err) {
        handleProviderError(d, err);
      }
    }

    // Revoke guard: R5 revokes plus R7 rewrites, plus the revokes the
    // remove-url re-check discovered; population = managed notes with a
    // sharelink. The population comes from the notes, not from the
    // listing, so a listing that wrongly comes back short cannot shrink
    // it: every R7 candidate has a sharelink, so it counts both in the
    // batch and in the population, and a mass rewrite trips the ratio.
    // A short listing hiding live links behind many receipts is the same
    // hazard, so those discovered revokes join the same batch. R4 is
    // never guarded.
    const receiptManaged = [...inspection.managed].filter(
      (p) => props.get(p)?.shareKey != null,
    ).length;
    const unapprovedDestructive = destructive.filter((d) => !isApproved(d));
    const unapprovedDiscovered = discoveredRevokes.filter((d) => !isApproved(d));
    let destructiveToRun = destructive;
    const blockedDiscovered = new Set<string>();
    if (guardTrips(unapprovedDestructive.length + unapprovedDiscovered.length, receiptManaged)) {
      result.pendingDestructive = [...unapprovedDestructive, ...unapprovedDiscovered];
      destructiveToRun = destructive.filter(isApproved);
      for (const d of unapprovedDiscovered) blockedDiscovered.add(d.path);
    }

    // Creation and adoption re-read the note right before acting: the
    // plan's props may come from the hash-keyed cache, and the user may
    // have edited the note since (publish turned off, a sharelink
    // pasted). The provider side is taken as planned — these are not
    // destructive — so only the note's own change can cancel the action.
    const recheckNote = async (d: ShareDecision): Promise<ShareProps | null> => {
      const planned = inspection.inputs.get(d.path);
      if (!planned) return null;
      const p = await this.freshProps(d.path, input.triggerKey);
      if (!p) return null;
      const again = decideOne(
        {
          ...planned,
          publish: p.publish,
          shareKey: p.shareKey,
          unparseable: p.unparseable === true,
        },
        input.paused,
        this.deps.now(),
      );
      if (!sameAction(again, d.action)) {
        this.deps.logger.debug(`note changed since planning; left alone this run: ${d.path}`);
        return null;
      }
      return p;
    };

    const write = async (path: string, change: SharePropsChange): Promise<boolean> => {
      const outcome = await this.deps.writeProps(path, change);
      if (outcome === "deferred") {
        result.deferredWrites.push(path);
        return false;
      }
      return true;
    };
    const dropKeysOf = (path: string): string[] => props.get(path)?.shareLinkVariants ?? [];

    // R4 and R5 revokes, R7 rewrites.
    for (const d of [...pausedRevokes, ...destructiveToRun]) {
      if (stopNow()) break;
      try {
        const checked = await verify(d);
        if (!checked) continue;
        const action = checked.action;
        if (action.kind === "revoke") {
          // sharelink goes only after the revoke succeeded: a throw here
          // skips the write (an already-gone link is success inside the
          // provider). Dropping the receipt first would let R8 adopt the
          // still-live link and flip publish back to true.
          await this.deps.sharing.revokeLink(action.link);
          result.revoked.push(d.path);
          await write(d.path, { shareLink: null, dropKeys: dropKeysOf(d.path) });
        } else if (action.kind === "unpublish") {
          const key = props.get(d.path)?.publishKey;
          if (!key) continue;
          if (await write(d.path, { shareLink: null, dropKeys: dropKeysOf(d.path), unpublishKey: key })) {
            result.unpublished.push(d.path);
          }
        }
      } catch (err) {
        handleProviderError(d, err);
      }
    }

    // Stale receipts: delete sharelink only, after the same fresh look
    // as a revoke (6.2 step 5). A short listing can make a live link
    // look gone; deleting sharelink then would leave an untracked live
    // link for R8 to adopt, flipping publish to true. A link found at
    // re-check is revoked first; sharelink goes only after that.
    for (const d of removals) {
      if (stopNow()) break;
      const r = checkedRemovals.get(d.path);
      if (!r) continue;
      // Over the guard and not approved: the note stays untouched, with
      // its sharelink, until the user approves the batch.
      if (blockedDiscovered.has(d.path)) continue;
      try {
        if (r.action.kind === "revoke") {
          await this.deps.sharing.revokeLink(r.action.link);
          result.revoked.push(d.path);
          await write(d.path, { shareLink: null, dropKeys: dropKeysOf(d.path) });
          continue;
        }
        if (r.action.kind !== "remove-url") {
          this.deps.logger.debug(`share re-check disagrees; left alone this run: ${d.path}`);
          continue;
        }
        if (await write(d.path, { shareLink: null, dropKeys: dropKeysOf(d.path) })) {
          result.removedUrl.push(d.path);
        }
      } catch (err) {
        handleProviderError(d, err);
      }
    }

    // Adoption (R6 existing link, R7 D5).
    for (const d of adopts) {
      if (stopNow()) break;
      if (d.action.kind !== "adopt") continue;
      const link = d.action.link;
      try {
        const fresh = await recheckNote(d);
        if (!fresh) continue;
        if (await write(d.path, { shareLink: link.url, dropKeys: fresh.shareLinkVariants })) {
          result.adopted.push(d.path);
        }
        if (link.audience !== "public") result.nonPublic.push({ path: d.path, key: link.key });
      } catch (err) {
        handleProviderError(d, err);
      }
    }

    // Creation, capped per run. `made` is the run's write budget, shared
    // with R8 below: creations take it first.
    let made = 0;
    for (const d of createsToRun) {
      if (stopNow()) break;
      if (made >= CREATE_CAP_PER_RUN) {
        result.carryOver = true;
        break;
      }
      try {
        const fresh = await recheckNote(d);
        if (!fresh) continue;
        const link = await this.deps.sharing.ensureLink(d.path);
        made += 1;
        result.created.push(d.path);
        if (link.audience !== "public") result.nonPublic.push({ path: d.path, key: link.key });
        // Written back at once, so other devices see the receipt as
        // soon as possible (6.2 step 7, L3).
        await write(d.path, { shareLink: link.url, dropKeys: fresh.shareLinkVariants });
      } catch (err) {
        handleProviderError(d, err);
      }
    }

    // R8 (case 6): adopt links added on the provider's side, with what
    // is left of the budget. Each candidate costs provider calls, so
    // the budget bounds attempts: a candidate that passes the re-check
    // and whose write is attempted spends one unit whether the write
    // succeeds, defers or throws. Over budget: no notice, no error —
    // the note stays a candidate and the next run is scheduled. A
    // candidate that merely failed does not ask for another run.
    for (const d of adoptPublishes) {
      if (stopNow()) break;
      if (made >= CREATE_CAP_PER_RUN) {
        result.carryOver = true;
        break;
      }
      try {
        // The editor's latest text must be on disk before the re-check
        // reads it (6.7); an unsavable view skips the adoption this
        // run. No provider call was made, so no budget is spent.
        if (this.deps.flushNote && !(await this.deps.flushNote(d.path))) {
          result.deferredWrites.push(d.path);
          continue;
        }
        const checked = await verify(d);
        if (!checked || checked.action.kind !== "adopt-publish") continue;
        made += 1;
        const link = checked.action.link;
        const p = checked.props;
        const written = await write(d.path, {
          shareLink: link.url,
          dropKeys: p.shareLinkVariants,
          publishTrueKey: p.publishKey ?? input.triggerKey,
        });
        if (link.audience !== "public") result.nonPublic.push({ path: d.path, key: link.key });
        if (written) result.adoptedPublished.push(d.path);
      } catch (err) {
        handleProviderError(d, err);
      }
    }

    // What remains approved: candidates not done this run.
    const done = new Set(
      [...result.created, ...result.revoked, ...result.unpublished].map((p) => this.keyOf(p)),
    );
    result.approvedRemaining = [...approvedNow].filter((k) => {
      const i = k.indexOf(":");
      return !done.has(k.slice(i + 1));
    });
    return result;
  }
}

function stopReason(err: unknown): SharePhaseResult["stoppedBy"] | undefined {
  if (err instanceof ProviderError) {
    if (err.code === "missing-scope") return "missing-scope";
    if (err.code === "auth") return "auth";
  }
  return undefined;
}

/** Error summary safe for the log: the code only, never a body or URL. */
function errCode(err: unknown): string {
  if (err instanceof ProviderError) return err.code;
  return err instanceof Error ? err.name : "error";
}

