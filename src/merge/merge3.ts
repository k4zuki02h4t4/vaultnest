import { diff3Merge } from "node-diff3";

export interface MergeOutcome {
  clean: boolean;
  /** Merged text. Only meaningful when clean is true. */
  text: string;
}

/**
 * Three-way merge for markdown (PLAN.md section 9).
 *
 * Strategy:
 *  1. Whole-text line-based diff3. Adjacent-line edits on both sides
 *     conflict here, as with any line-based diff3.
 *  2. If that conflicts — or would introduce a duplicate frontmatter key —
 *     and all three versions have frontmatter, retry as: diff3 on the body
 *     + a key-level merge of the frontmatter. The key-level merge works on
 *     raw lines and never re-serializes YAML, so quoting and comments
 *     survive untouched (PLAN.md 9.2). List values get a 3-way set merge
 *     so a tag deleted on one side does not resurrect.
 *
 * Returns clean=false when the sides cannot be combined safely; the caller
 * must then fall back to a conflict copy. We never emit conflict markers
 * into the user's notes.
 */
export function mergeMarkdown(base: string, local: string, remote: string): MergeOutcome {
  const whole = diff3Lines(base, local, remote);
  if (whole.clean && !introducesDuplicateKeys(base, whole.text)) return whole;

  const b = splitFrontmatter(base);
  const l = splitFrontmatter(local);
  const r = splitFrontmatter(remote);
  if (!b || !l || !r) return { clean: false, text: "" };

  const body = diff3Lines(b.body, l.body, r.body);
  if (!body.clean) return { clean: false, text: "" };
  const mergedFm = mergeFrontmatterKeys(b.fmLines, l.fmLines, r.fmLines);
  if (mergedFm === null) return { clean: false, text: "" };

  // Keep one line-ending style: the base file's. Lines merged in from the
  // other sides (and lines rebuilt by the set merge) adopt it (review NL3).
  const crlf = base.includes("\r\n");
  const fm = mergedFm.map((line) => {
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    return crlf ? `${bare}\r` : bare;
  });

  const head = [b.opening, ...fm, b.closing].join("\n");
  // A file that ends exactly at the closing marker has no body at all;
  // reassembling must not invent a trailing newline (review N18).
  const anyBody = b.hasBody || l.hasBody || r.hasBody;
  const text = body.text === "" && !anyBody ? head : `${head}\n${body.text}`;
  if (introducesDuplicateKeys(base, text)) return { clean: false, text: "" };
  return { clean: true, text };
}

function diff3Lines(base: string, local: string, remote: string): MergeOutcome {
  const regions = diff3Merge(splitLines(local), splitLines(base), splitLines(remote), {
    excludeFalseConflicts: true,
  });
  const out: string[] = [];
  for (const region of regions) {
    if (region.ok) {
      // Append element-wise: spreading an unbounded region into push()
      // throws RangeError past the engine's argument limit (~131k
      // lines), which would silently degrade the merge (audit A-12).
      for (const line of region.ok) out.push(line);
    } else {
      return { clean: false, text: "" };
    }
  }
  return { clean: true, text: out.join("\n") };
}

function splitLines(text: string): string[] {
  // split/join with "\n" round-trips exactly, including a trailing newline
  // (which becomes a final empty element).
  return text.split("\n");
}

interface FrontmatterSplit {
  /** The opening marker line as written ("---", CR kept). */
  opening: string;
  /** Lines between the --- markers, markers excluded. */
  fmLines: string[];
  /** The closing marker line as written ("---" or "...", CR kept). */
  closing: string;
  /** Everything after the closing marker line, markers excluded. */
  body: string;
  /** False when the file ends exactly at the closing marker line. */
  hasBody: boolean;
}

function bareMarker(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function splitFrontmatter(text: string): FrontmatterSplit | null {
  const lines = text.split("\n");
  if (bareMarker(lines[0] as string) !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    const bare = bareMarker(lines[i] as string);
    if (bare === "---" || bare === "...") {
      return {
        opening: lines[0] as string,
        fmLines: lines.slice(1, i),
        closing: lines[i] as string,
        body: lines.slice(i + 1).join("\n"),
        hasBody: i + 1 < lines.length,
      };
    }
  }
  return null;
}

const KEY_LINE = /^([^\s:#][^:]*?):(?:\s|$)/;

function keyOfLine(line: string): string | null {
  // A list item is a continuation line, never a key (review N17).
  if (/^\s*-\s/.test(line)) return null;
  const m = KEY_LINE.exec(line);
  return m ? (m[1] as string).trim() : null;
}

function frontmatterKeys(text: string): string[] {
  const fm = splitFrontmatter(text);
  if (!fm) return [];
  const keys: string[] = [];
  for (const line of fm.fmLines) {
    const key = keyOfLine(line);
    if (key !== null) keys.push(key);
  }
  return keys;
}

function introducesDuplicateKeys(base: string, merged: string): boolean {
  const baseKeys = frontmatterKeys(base);
  const baseDupes = new Set(baseKeys.filter((k, i) => baseKeys.indexOf(k) !== i));
  const mergedKeys = frontmatterKeys(merged);
  return mergedKeys.some((k, i) => mergedKeys.indexOf(k) !== i && !baseDupes.has(k));
}

/**
 * Key-level three-way merge of frontmatter lines. Each entry is a key line
 * plus any continuation lines that follow it (list items, comments), so
 * multi-line values move as a unit. When both sides changed the same key
 * differently, a 3-way set merge is attempted for list values; anything
 * else is a real conflict and returns null.
 */
function mergeFrontmatterKeys(
  base: string[],
  local: string[],
  remote: string[],
): string[] | null {
  const b = toEntries(base);
  const l = toEntries(local);
  const r = toEntries(remote);

  const order: string[] = [];
  for (const e of [...b, ...l, ...r]) {
    if (!order.includes(e.key)) order.push(e.key);
  }
  // All blocks carrying this key, concatenated: a key written twice on one
  // side must not silently lose its second block (review L14).
  const byKey = (entries: FmEntry[], key: string): string[] | undefined => {
    const found = entries.filter((e) => e.key === key);
    if (found.length === 0) return undefined;
    return found.flatMap((e) => e.lines);
  };
  const same = (x?: string[], y?: string[]) =>
    (x ?? []).join("\n") === (y ?? []).join("\n");

  const out: string[] = [];
  for (const key of order) {
    const bl = byKey(b, key);
    const ll = byKey(l, key);
    const rl = byKey(r, key);
    let chosen: string[] | undefined;
    if (same(ll, bl) && same(rl, bl)) chosen = bl;
    else if (same(rl, bl)) chosen = ll; // only local changed (or deleted)
    else if (same(ll, bl)) chosen = rl; // only remote changed (or deleted)
    else if (same(ll, rl)) chosen = ll; // both changed the same way
    else {
      // Both sides changed the same key differently: only a list set
      // merge can still save this; anything else is a real conflict.
      const merged = setMergeEntry(key, bl, ll, rl);
      if (merged === null) return null;
      chosen = merged;
    }
    if (chosen) {
      // Element-wise append, as in diff3Lines (audit A-12).
      for (const line of chosen) out.push(line);
    }
  }
  return out;
}

/**
 * 3-way set merge for a list-valued key:
 * result = (base ∩ local ∩ remote) ∪ (local − base) ∪ (remote − base),
 * so deletions on either side stick and additions from both sides land.
 * Handles single-line flow lists ("tags: [a, b]") and block lists whose
 * continuation lines are all "- item" lines. Returns null when the value
 * is not a recognizable list on all sides.
 */
function setMergeEntry(
  key: string,
  base: string[] | undefined,
  local: string[] | undefined,
  remote: string[] | undefined,
): string[] | null {
  if (!base || !local || !remote) return null;

  const flow = (lines: string[]): string[] | null => {
    if (lines.length !== 1) return null;
    const m = /^[^:]*:\s*\[(.*)\]\s*$/.exec(lines[0] as string);
    if (!m) return null;
    const inner = (m[1] as string).trim();
    return inner === "" ? [] : splitFlowItems(inner);
  };
  const bf = flow(base);
  const lf = flow(local);
  const rf = flow(remote);
  if (bf && lf && rf) {
    const merged = setMerge(bf, lf, rf);
    return [`${key}: [${merged.join(", ")}]`];
  }

  const block = (lines: string[]): { head: string; items: string[]; indent: string } | null => {
    if (lines.length < 1) return null;
    const head = lines[0] as string;
    if (!/^[^:]*:\s*$/.test(head)) return null;
    const items: string[] = [];
    let indent = "  ";
    for (const line of lines.slice(1)) {
      const m = /^(\s*)-\s+(.*)$/.exec(line);
      if (!m) return null;
      indent = m[1] as string;
      items.push((m[2] as string).trim());
    }
    return { head, items, indent };
  };
  const bb = block(base);
  const lb = block(local);
  const rb = block(remote);
  if (bb && lb && rb) {
    const merged = setMerge(bb.items, lb.items, rb.items);
    return [bb.head, ...merged.map((item) => `${bb.indent}- ${item}`)];
  }
  return null;
}

/** Split a flow-list body on commas that are not inside quotes. */
function splitFlowItems(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "" || items.length > 0) items.push(current.trim());
  return items.filter((s) => s !== "");
}

function setMerge(base: string[], local: string[], remote: string[]): string[] {
  const inBase = new Set(base);
  const inLocal = new Set(local);
  const inRemote = new Set(remote);
  const kept = base.filter((x) => inLocal.has(x) && inRemote.has(x));
  const addedLocal = local.filter((x) => !inBase.has(x));
  const addedRemote = remote.filter((x) => !inBase.has(x) && !inLocal.has(x));
  return [...kept, ...addedLocal, ...addedRemote];
}

interface FmEntry {
  /** "" for lines before the first key. */
  key: string;
  lines: string[];
}

function toEntries(lines: string[]): FmEntry[] {
  const entries: FmEntry[] = [];
  let current: FmEntry = { key: "", lines: [] };
  entries.push(current);
  for (const line of lines) {
    const key = keyOfLine(line);
    if (key !== null) {
      current = { key, lines: [line] };
      entries.push(current);
    } else {
      current.lines.push(line);
    }
  }
  return entries.filter((e) => e.key !== "" || e.lines.length > 0);
}
