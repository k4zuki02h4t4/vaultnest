/**
 * Path handling shared by every provider (PLAN.md section 5.3):
 * normalization lives in the engine, not in each provider.
 */

/** Normalize a vault-relative path into the key used everywhere internally. */
export function normalizePath(path: string): string {
  let p = path.replace(/\\/g, "/");
  p = p.replace(/\/{2,}/g, "/");
  while (p.startsWith("/")) p = p.slice(1);
  while (p.endsWith("/") && p.length > 0) p = p.slice(0, -1);
  return p.normalize("NFC");
}

/**
 * Comparison key for providers/storage that are case-insensitive
 * (Dropbox treats paths case-insensitively but preserves case).
 */
export function pathKey(path: string): string {
  return normalizePath(path).toLowerCase();
}

export function isMarkdownFile(path: string): boolean {
  return /\.md$/i.test(path);
}

/** File names that are never synced by default (PLAN.md section 10.4). */
const DEFAULT_EXCLUDED_NAMES = new Set([".ds_store", "desktop.ini", "thumbs.db"]);

/**
 * Strips trailing dots and spaces from every segment. Win32 resolves
 * ".obsidian." and ".trash " to ".obsidian" and ".trash", so exclusion
 * tests compare these stripped spellings on every host (audit run-4 A3):
 * a path synced from Linux must not slip into a Windows config folder.
 */
export function stripTrailingDotSpace(path: string): string {
  if (!hasTrailingDotSpaceSegment(path)) return path;
  return path.split("/").map(trimTrailingDotSpace).join("/");
}

/**
 * One segment without its trailing dots and spaces: a backward scan,
 * no regex. Returns the input itself (no allocation) when there is
 * nothing to trim.
 */
function trimTrailingDotSpace(seg: string): string {
  let end = seg.length;
  while (end > 0) {
    const c = seg.charCodeAt(end - 1);
    if (c !== 0x2e && c !== 0x20) break;
    end--;
  }
  return end === seg.length ? seg : seg.slice(0, end);
}

/** True when some "/"-separated segment ends in a dot or a space. */
function hasTrailingDotSpaceSegment(path: string): boolean {
  for (let i = 0; i <= path.length; i++) {
    if (i < path.length && path.charCodeAt(i) !== 0x2f) continue;
    if (i === 0) continue;
    const c = path.charCodeAt(i - 1);
    if (c === 0x2e || c === 0x20) return true;
  }
  return false;
}

export function isDefaultExcluded(path: string): boolean {
  const p = normalizePath(path);
  const segments = p.split("/");
  for (const seg of segments) {
    if (trimTrailingDotSpace(seg) === ".trash") return true;
    // Dot segments never participate: no filesystem can contain a
    // real file named "." or "..", so a path carrying one arrived
    // unresolved from outside and must not reach a local write,
    // trash, or version-store sink as-is (audit A-13). Spellings made
    // only of dots and spaces count too: Win32 strips trailing dots
    // and spaces from each segment, so ".. " and "..." would resolve
    // to ".." and "." there.
    if (/^[. ]+$/.test(seg) && seg.includes(".")) return true;
  }
  const name = trimTrailingDotSpace(segments[segments.length - 1] ?? "");
  return DEFAULT_EXCLUDED_NAMES.has(name.toLowerCase());
}

/** "2026-12-02" in the device's local calendar (not UTC). */
export function localDayString(date: Date): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Make a device name safe as part of a file name on every OS. */
export function sanitizeDeviceName(deviceName: string): string {
  let name = deviceName.replace(/[\\/:*?"<>|]/g, "_").trim();
  name = name.replace(/[. ]+$/, "");
  if (!name) name = "device";
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  return name;
}

/**
 * Build the conflict-copy path for a file, e.g.
 * "notes/idea.md" -> "notes/idea (conflict 2026-12-02 MyPhone).md"
 * The date is the device's local calendar day. Uniqueness is the caller's
 * job (see uniqueConflictCopyPath in the executor): this function is pure.
 */
export function conflictCopyPath(path: string, date: Date, deviceName: string): string {
  const p = normalizePath(path);
  const slash = p.lastIndexOf("/");
  const dir = slash >= 0 ? p.slice(0, slash + 1) : "";
  const file = slash >= 0 ? p.slice(slash + 1) : p;
  const dot = file.lastIndexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  return `${dir}${stem} (conflict ${localDayString(date)} ${sanitizeDeviceName(deviceName)})${ext}`;
}

/**
 * True when the file name has exactly the shape conflictCopyPath
 * produces — "name (conflict YYYY-MM-DD device).ext", optionally
 * numbered by numberedVariant. A note that merely contains
 * "(conflict " in its name does not match (SHARE-SPEC 5).
 */
export function isConflictCopyPath(path: string): boolean {
  const name = normalizePath(path).split("/").pop() ?? "";
  return /^.* \(conflict \d{4}-\d{2}-\d{2} [^/]+\)( \d+)?(\.[^./ ]+)?$/.test(name);
}

/** "name (conflict ...).md" -> "name (conflict ...) 2.md" for n >= 2. */
export function numberedVariant(path: string, n: number): string {
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  if (dot > slash && dot > 0) return `${path.slice(0, dot)} ${n}${path.slice(dot)}`;
  return `${path} ${n}`;
}
