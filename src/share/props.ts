/**
 * Reading the share properties out of a note (SHARE-SPEC chapter 4).
 * Parsing is done from the file's bytes, never from Obsidian's
 * metadata cache, which can lag right after a sync (6.2 step 3). The
 * YAML parser itself is injected: the app passes Obsidian's
 * parseYaml, so values are read exactly as Obsidian reads them.
 */

/** The fixed name of the URL property (SHARE-SPEC 3). */
export const SHARE_LINK_KEY = "sharelink";

/** The default trigger property name (SHARE-SPEC 12.1). */
export const DEFAULT_TRIGGER_KEY = "publish";

/**
 * T: true, F: false, E: empty or null, absent: no such key,
 * invalid: anything that cannot be judged (wrong type, broken YAML,
 * keys differing only in case) — rule R2 (SHARE-SPEC 4.1).
 */
export type PublishState = "T" | "F" | "E" | "absent" | "invalid";

export interface ShareProps {
  publish: PublishState;
  /** The key spelling that holds the trigger value, when one does. */
  publishKey: string | null;
  /** sharelink when it parses as one of the provider's links; else null. */
  shareLink: string | null;
  /** linkKeyOf(shareLink), non-null exactly when shareLink is. */
  shareKey: string | null;
  /** Case variants of sharelink other than the exact key (removed on write-back). */
  shareLinkVariants: string[];
  /** Why publish is invalid, for the one-time notice. */
  invalidReason?: "type" | "yaml" | "duplicate-key";
  /**
   * The frontmatter block exists but could not be parsed into a map
   * (broken YAML, or a non-map document). Set whether or not the block
   * mentions the trigger key, so the planner never treats such a note
   * as an R8 candidate (SHARE-SPEC 6.7): writing into it would rewrite
   * a block we could not read.
   */
  unparseable?: boolean;
}

export type YamlParser = (yaml: string) => unknown;

/**
 * One property write-back (SHARE-SPEC 4.2). shareLink null deletes the
 * property; dropKeys are case variants of sharelink to remove so the
 * note ends with the canonical key only. unpublishKey, when set, is
 * the trigger key spelling to set to false (rule R7). publishTrueKey,
 * when set, is the trigger key spelling to set to true (rule R8): the
 * existing spelling when the note has the key, else the configured
 * trigger name (the key is then added). R7 and R8 are the only times
 * the plugin writes publish; never both in one change.
 */
export interface SharePropsChange {
  shareLink: string | null;
  dropKeys: string[];
  unpublishKey?: string;
  publishTrueKey?: string;
}

/**
 * Apply a change to a note's frontmatter object, as processFrontMatter
 * hands it over. Only the named keys are touched; everything else
 * keeps its value and order (a key added for the first time goes last).
 */
export function applySharePropsChange(fm: Record<string, unknown>, change: SharePropsChange): void {
  // One canonical sharelink: case variants go (4.2).
  for (const k of change.dropKeys) delete fm[k];
  for (const k of Object.keys(fm)) {
    if (k !== SHARE_LINK_KEY && k.toLowerCase() === SHARE_LINK_KEY) delete fm[k];
  }
  if (change.shareLink === null) delete fm[SHARE_LINK_KEY];
  else fm[SHARE_LINK_KEY] = change.shareLink;
  if (change.unpublishKey) fm[change.unpublishKey] = false;
  // Whatever the old value was (false, "no", 0, empty), R8 writes a boolean true.
  if (change.publishTrueKey) fm[change.publishTrueKey] = true;
}

/**
 * The frontmatter block of a note, or null when the note has none.
 * Obsidian's rule: "---" on the very first line (a BOM may precede
 * it), closed by the next line that is exactly "---".
 */
export function extractFrontmatter(text: string): string | null {
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trimEnd() === "---") return lines.slice(1, i).join("\n");
  }
  return null;
}

/** Validation of a trigger key name (SHARE-SPEC 12.1). */
export function isValidTriggerKey(key: string): boolean {
  if (typeof key !== "string" || key.length === 0 || key.length > 100) return false;
  // "__proto__" is a prototype write when used as a plain-object key
  // (audit run-4 A6d).
  if (key === "__proto__") return false;
  // First branch: whitespace (\s), ':', '#' and DEL (U+007F). Second branch:
  // the C0 controls U+0000..U+001F, named through \p{Cc} (a literal range
  // trips no-control-regex); \p{Cc} also matches C1 (U+0080..U+009F), so the
  // lookahead excludes C1. Total = exactly /[\s:#\u0000-\u001f\u007f]/.
  return !/[\s:#\x7f]|(?![\x80-\x9f])\p{Cc}/u.test(key);
}

/**
 * The meaning of a trigger value (SHARE-SPEC 4.1, owner's decision
 * 2026-12-04): true, 1 and the strings "true", "yes", "on", "1"
 * publish; false, 0 and the strings "false", "no", "off", "0" do not;
 * empty or null is E. Strings match without regard to case, and are
 * not trimmed. Anything else (lists, other numbers such as 2 or 0.5,
 * other strings such as "enabled" or " yes") is null: a wrong type,
 * not judged (R2).
 */
const TRUE_STRINGS: ReadonlySet<string> = new Set(["true", "yes", "on", "1"]);
const FALSE_STRINGS: ReadonlySet<string> = new Set(["false", "no", "off", "0"]);

export function publishStateOf(v: unknown): "T" | "F" | "E" | null {
  if (v === true || v === 1) return "T";
  if (v === false || v === 0) return "F";
  if (v === null || v === undefined || v === "") return "E";
  if (typeof v === "string") {
    const s = v.toLowerCase();
    if (TRUE_STRINGS.has(s)) return "T";
    if (FALSE_STRINGS.has(s)) return "F";
  }
  return null;
}

export function readShareProps(
  text: string,
  triggerKey: string,
  parseYaml: YamlParser,
  linkKeyOf: (url: string) => string | null,
): ShareProps {
  const none: ShareProps = {
    publish: "absent",
    publishKey: null,
    shareLink: null,
    shareKey: null,
    shareLinkVariants: [],
  };
  const yaml = extractFrontmatter(text);
  if (yaml === null) return none;
  // Broken YAML is "cannot judge", never "no property" (4.1). A
  // broken block that does not even mention the trigger key or
  // sharelink is no share note at all, and is left unreported:
  // otherwise every note with broken frontmatter would raise a notice.
  const mentions = (): boolean => {
    const keys = [triggerKey, SHARE_LINK_KEY].map((k) => k.toLowerCase());
    return yaml
      .split("\n")
      .some((line) => keys.some((k) => line.trimStart().toLowerCase().startsWith(`${k}:`)));
  };
  const broken: ShareProps = mentions()
    ? { ...none, publish: "invalid", invalidReason: "yaml", unparseable: true }
    : { ...none, unparseable: true };
  let parsed: unknown;
  try {
    parsed = parseYaml(yaml);
  } catch {
    return broken;
  }
  if (parsed === null || parsed === undefined) return none;
  if (typeof parsed !== "object" || Array.isArray(parsed)) return broken;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);

  const trigger = triggerKey.toLowerCase();
  const publishKeys = keys.filter((k) => k.toLowerCase() === trigger);
  let publish: PublishState = "absent";
  let publishKey: string | null = null;
  let invalidReason: ShareProps["invalidReason"];
  if (publishKeys.length > 1) {
    publish = "invalid";
    invalidReason = "duplicate-key";
  } else if (publishKeys.length === 1) {
    publishKey = publishKeys[0]!;
    const state = publishStateOf(obj[publishKey]);
    if (state === null) {
      publish = "invalid";
      invalidReason = "type";
    } else {
      publish = state;
    }
  }

  const urlKeys = keys.filter((k) => k.toLowerCase() === SHARE_LINK_KEY);
  const exact = urlKeys.includes(SHARE_LINK_KEY) ? SHARE_LINK_KEY : null;
  const variants = urlKeys.filter((k) => k !== SHARE_LINK_KEY);
  // The exact key wins; a lone variant counts as the property.
  const sourceKey = exact ?? (variants.length === 1 ? variants[0]! : null);
  let shareLink: string | null = null;
  let shareKey: string | null = null;
  if (sourceKey !== null) {
    const v = obj[sourceKey];
    if (typeof v === "string") {
      const k = linkKeyOf(v);
      if (k !== null) {
        shareLink = v;
        shareKey = k;
      }
    }
  }
  return {
    publish,
    publishKey,
    shareLink,
    shareKey,
    shareLinkVariants: variants,
    ...(invalidReason ? { invalidReason } : {}),
  };
}
