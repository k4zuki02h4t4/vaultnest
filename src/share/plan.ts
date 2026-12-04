import type { ShareLink } from "../providers/provider";
import type { PublishState } from "./props";

/**
 * planShares (SHARE-SPEC 6.3): the receipt model's decision rules as a
 * pure function. Inputs are only the note's publish, the note's
 * sharelink (the receipt), and the provider's reality — whether the
 * file exists, and which view links it has. No device-side state.
 */

export interface ShareNoteInput {
  path: string;
  publish: PublishState;
  /** The note's frontmatter could not be parsed (never an R8 candidate, 6.7). */
  unparseable?: boolean;
  /** The parsed sharelink's link key (null: no usable sharelink). */
  shareKey: string | null;
  /** Excluded from sharing (conflict copies etc., SHARE-SPEC 5): R1. */
  excluded: boolean;
  /** The file exists on the provider after the sync (reality B): R3. */
  fileExists: boolean;
  /** View links on this file (from reality A). */
  links: readonly ShareLink[];
}

export type ShareAction =
  | { kind: "none"; rule: Rule }
  /** R2: publish cannot be judged; tell the user once. */
  | { kind: "invalid"; rule: "R2" }
  /** R4/R5: revoke the receipt's link, then delete sharelink. */
  | { kind: "revoke"; rule: "R4" | "R5"; link: ShareLink }
  /** R4/R5: the receipt's link is gone (or another link): delete sharelink only. */
  | { kind: "remove-url"; rule: "R4" | "R5" }
  /** R6/R7: adopt an existing link and write it into sharelink. */
  | { kind: "adopt"; rule: "R6" | "R7"; link: ShareLink }
  /** R6: create a link and write it into sharelink. */
  | { kind: "create"; rule: "R6" }
  /** R7: the link is gone on the provider: publish -> false, delete sharelink. */
  | { kind: "unpublish"; rule: "R7" }
  /**
   * R8 (case 6): a link was added on the provider's side to a note with
   * no receipt and a non-publishing value: adopt it, write publish ->
   * true (adding the key when absent) and sharelink. A kind of its own
   * so it can never be mistaken for the R6/R7 adoption, which leaves
   * the user's publish value alone.
   */
  | { kind: "adopt-publish"; rule: "R8"; link: ShareLink };

export type Rule = "R0" | "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8";

export interface SharePlanInput {
  /** Reality A was fetched completely (R0). */
  linksComplete: boolean;
  /** The vault-wide pause flag from the marker (R4). */
  paused: boolean;
  notes: readonly ShareNoteInput[];
  now: Date;
}

export interface ShareDecision {
  path: string;
  action: ShareAction;
}

export function planShares(input: SharePlanInput): ShareDecision[] {
  if (!input.linksComplete) {
    return input.notes.map(
      (n): ShareDecision => ({ path: n.path, action: { kind: "none", rule: "R0" } }),
    );
  }
  return input.notes.map(
    (n): ShareDecision => ({ path: n.path, action: decideOne(n, input.paused, input.now) }),
  );
}

/** One note's decision (also used to re-check right before acting). */
export function decideOne(n: ShareNoteInput, paused: boolean, now: Date): ShareAction {
  if (n.excluded) return { kind: "none", rule: "R1" };
  // While paused, a note with a receipt goes to R4 even when its
  // publish cannot be judged: the pause revokes every receipt link
  // whatever publish says (6.3, owner's decision 2026-12-04). Without
  // a receipt, R2 still reports the bad value.
  const pausedReceipt = paused && n.shareKey !== null;
  if (!pausedReceipt && n.publish === "invalid") return { kind: "invalid", rule: "R2" };
  // Unreadable frontmatter stays on the R2 side (6.7): never adopted
  // into, so the block is not rewritten. Whether the user hears about
  // it was decided when the props were read (publish "invalid" or not).
  if (n.unparseable) return { kind: "none", rule: "R2" };
  if (!n.fileExists) return { kind: "none", rule: "R3" };

  const live = n.links.filter((l) => !isExpired(l, now));
  const X = n.shareKey;
  const same = X !== null ? live.find((l) => l.key === X) : undefined;

  if (paused) {
    if (X === null) return { kind: "none", rule: "R4" };
    if (same) return { kind: "revoke", rule: "R4", link: same };
    return { kind: "remove-url", rule: "R4" };
  }

  if (n.publish !== "T") {
    // F, E, or no property at all. R8 comes before R5: with no receipt,
    // a live view link was added outside the plugin (case 6). Expired
    // links are not in `live`, and edit links never reach the planner,
    // so neither can start an R7/R8 flip-flop.
    if (X === null) {
      const added = pickLink(live, null);
      if (added) return { kind: "adopt-publish", rule: "R8", link: added };
      return { kind: "none", rule: "R5" };
    }
    if (same) return { kind: "revoke", rule: "R5", link: same };
    // Another link (Y) is never touched; only the stale receipt goes.
    return { kind: "remove-url", rule: "R5" };
  }

  if (X === null) {
    const pick = pickLink(live, null);
    if (pick) return { kind: "adopt", rule: "R6", link: pick };
    return { kind: "create", rule: "R6" };
  }

  if (same) return { kind: "none", rule: "R7" };
  const other = pickLink(live, null);
  if (other) return { kind: "adopt", rule: "R7", link: other };
  return { kind: "unpublish", rule: "R7" };
}

export function isExpired(link: ShareLink, now: Date): boolean {
  if (!link.expires) return false;
  const t = Date.parse(link.expires);
  return Number.isFinite(t) && t <= now.getTime();
}

/**
 * Choose among several view links on one file (SHARE-SPEC 6.3 notes):
 * the one matching the receipt first, then a public one, then the
 * smallest URL string.
 */
export function pickLink(links: readonly ShareLink[], receiptKey: string | null): ShareLink | null {
  if (links.length === 0) return null;
  if (receiptKey !== null) {
    const same = links.find((l) => l.key === receiptKey);
    if (same) return same;
  }
  const sorted = [...links].sort((a, b) => {
    const pa = a.audience === "public" ? 0 : 1;
    const pb = b.audience === "public" ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
  });
  return sorted[0] ?? null;
}

/** Equality of two actions for the re-check before acting (6.2 step 5). */
export function sameAction(a: ShareAction, b: ShareAction): boolean {
  if (a.kind !== b.kind) return false;
  if (
    (a.kind === "revoke" || a.kind === "adopt" || a.kind === "adopt-publish") &&
    (b.kind === "revoke" || b.kind === "adopt" || b.kind === "adopt-publish")
  ) {
    return a.link.key === b.link.key;
  }
  return true;
}

export interface GuardConfig {
  /** Count threshold: more than this stops the batch. */
  count: number;
  /** Ratio threshold, applied when the population is at least `count`. */
  ratio: number;
}

export const SHARE_GUARD: GuardConfig = { count: 20, ratio: 0.1 };

/**
 * Per-run write budget (SHARE-SPEC 6.5): creations and R8 adoptions
 * share it, creations first. The rest waits for the next run.
 */
export const CREATE_CAP_PER_RUN = 20;

/**
 * The create and revoke guards' shared rule (SHARE-SPEC 6.5): stop
 * when the batch exceeds `count`, or when the population is at least
 * `count` and the batch exceeds `ratio` of it. Below a population of
 * `count`, the ratio never stops anything.
 */
export function guardTrips(batch: number, population: number, g: GuardConfig = SHARE_GUARD): boolean {
  if (batch > g.count) return true;
  return population >= g.count && batch > population * g.ratio;
}

/** The approval-set entry for one candidate: "kind:pathKey". */
export function approvalKey(kind: ShareAction["kind"], pathKeyStr: string): string {
  return `${kind}:${pathKeyStr}`;
}
