import { fromUtf8, utf8 } from "../src/engine/hash";
import type { SharePropsChange, WriteOutcome } from "../src/share/phase";
import { applySharePropsChange, extractFrontmatter } from "../src/share/props";
import type { FakeDataAdapter } from "./fake-adapter";

/**
 * A small YAML subset parser standing in for Obsidian's parseYaml in
 * tests: flat "key: value" maps, block lists, inline [a, b] lists,
 * quoted strings, booleans, null, numbers. Lines it cannot read
 * throw, like a real parser on broken YAML. Duplicate keys: last wins.
 */
export function miniYaml(text: string): unknown {
  const out: Record<string, unknown> = {};
  let lastKey: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && lastKey !== null) {
      const cur = out[lastKey];
      const list = Array.isArray(cur) ? cur : [];
      list.push(scalar(item[1]!));
      out[lastKey] = list;
      continue;
    }
    const m = /^([^\s:#][^:]*?):(?:\s+(.*))?$/.exec(line);
    if (!m) throw new Error(`cannot parse line: ${line}`);
    lastKey = m[1]!;
    out[lastKey] = m[2] === undefined ? null : scalar(m[2]);
  }
  return Object.keys(out).length === 0 ? null : out;
}

function scalar(v: string): unknown {
  const s = v.trim();
  if (s === "" || s === "~" || s === "null") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"')) return JSON.parse(s) as unknown;
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith("[")) {
    if (!s.endsWith("]")) throw new Error(`bad list: ${s}`);
    const inner = s.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(",").map((x) => scalar(x));
  }
  return s;
}

function dump(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (Array.isArray(v)) return `[${v.map(dump).join(", ")}]`;
  if (typeof v === "string") return JSON.stringify(v);
  // Objects and other exotic values: the same "[object X]" text String(v) gave, without implicit stringification.
  return JSON.stringify(Object.prototype.toString.call(v));
}

/** Build a note with frontmatter from an ordered record. */
export function note(fm: Record<string, unknown> | null, body = "body\n"): string {
  if (fm === null) return body;
  const lines = Object.entries(fm).map(([k, v]) => (v === undefined ? `${k}:` : `${k}: ${dump(v)}`));
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

/** Read a note's frontmatter back as a record (miniYaml). */
export function frontmatterOf(text: string): Record<string, unknown> {
  const yaml = extractFrontmatter(text);
  if (yaml === null) return {};
  return (miniYaml(yaml) as Record<string, unknown> | null) ?? {};
}

/**
 * processFrontMatter stand-in over the FakeDataAdapter: rewrites the
 * whole frontmatter (as the real API does), keeping key order.
 * Paths in `defer` answer "deferred" (an unflushable open view).
 */
export function fakePropsWriter(
  adapter: FakeDataAdapter,
  defer: Set<string> = new Set(),
  log: { path: string; change: SharePropsChange }[] = [],
): (path: string, change: SharePropsChange) => Promise<WriteOutcome> {
  return async (path, change) => {
    if (defer.has(path)) return "deferred";
    const f = adapter.files.get(path);
    if (!f) return "deferred";
    log.push({ path, change });
    const text = fromUtf8(f.bytes);
    const yaml = extractFrontmatter(text);
    const fm: Record<string, unknown> =
      yaml === null ? {} : ((miniYaml(yaml) as Record<string, unknown> | null) ?? {});
    let body = text;
    if (yaml !== null) {
      const end = text.indexOf("\n---", 4);
      body = text.slice(text.indexOf("\n", end + 1) + 1);
    }
    applySharePropsChange(fm, change);
    adapter.put(path, note(fm, body));
    return "done";
  };
}

export function textOf(adapter: FakeDataAdapter, path: string): string {
  const f = adapter.files.get(path);
  if (!f) throw new Error(`no local file ${path}`);
  return fromUtf8(f.bytes);
}

export { utf8 };
