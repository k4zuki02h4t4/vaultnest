/**
 * Link identity for Dropbox shared links (SHARE-SPEC 4.2, 9.1):
 * https://www.dropbox.com/scl/fi/<link id>/<file name>?rlkey=<key>...
 * The file-name segment follows renames (V1), so identity is the
 * pair (link id, rlkey) and the name is never compared. Anything not
 * of this form is not a link this provider manages: null.
 */
export function dropboxLinkKeyOf(url: string): string | null {
  if (typeof url !== "string" || url.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "www.dropbox.com" && host !== "dropbox.com") return null;
  const segs = parsed.pathname.split("/").filter((s) => s !== "");
  if (segs.length < 3 || segs[0] !== "scl" || segs[1] !== "fi") return null;
  const linkId = segs[2]!;
  if (!/^[A-Za-z0-9_-]+$/.test(linkId)) return null;
  const rlkey = parsed.searchParams.get("rlkey");
  if (!rlkey || !/^[A-Za-z0-9_-]+$/.test(rlkey)) return null;
  return `${linkId}:${rlkey}`;
}
