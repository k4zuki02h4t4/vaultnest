/**
 * The remote layout (0.2.0): one Dropbox account can serve many vaults,
 * so each vault syncs into a subfolder of the app folder named after
 * the vault itself (vault "Personal" -> "Apps/VaultNest Obsidian/Personal").
 * This module decides whether a vault name can be that folder's name.
 *
 * A name is refused rather than rewritten: silently mangling a name
 * (trimming it, folding its characters) could map two different vaults
 * onto one folder. The marker file's vault id still guards the folder's
 * contents either way; this check is about not creating a misleading
 * or unusable folder at all. The one normalization applied is Unicode
 * NFC — the same normalization every synced path gets (engine/paths) —
 * because platforms disagree on the composed/decomposed form of the
 * same name (macOS reports NFD), and without it one vault would grow
 * two folders that differ only in byte representation.
 */

/** Base names Windows reserves for devices, with or without extension. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function vaultFolderName(rawName: string): string | null {
  const name = rawName.normalize("NFC");
  if (name === "" || name === "." || name === "..") return null;
  // Refused, not trimmed: " Personal" and "Personal" are different
  // vaults and must not silently share one folder.
  if (name !== name.trim()) return null;
  // Path separators would nest or escape the folder; control characters
  // and the Windows-hostile set cannot round-trip through Dropbox on
  // every platform a vault may be opened on. Control characters are
  // matched by code point, not a regex range, to keep the pattern free
  // of literal control characters.
  const hasControlChar = [...name].some((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp < 0x20 || cp === 0x7f;
  });
  if (hasControlChar || /[/\\:*?"<>|]/.test(name)) return null;
  // A trailing dot is stripped by Windows and some sync tools, which
  // would make the folder's name depend on the platform viewing it.
  if (name.endsWith(".")) return null;
  if (WINDOWS_RESERVED.test(name)) return null;
  // Vault nest's own internal names: a vault called ".vaultnest.json"
  // would collide with the marker file, and a ".vaultnest-migrating-"
  // prefix would be mistaken for a migration staging folder.
  const key = name.toLowerCase();
  if (key === ".vaultnest.json" || key.startsWith(".vaultnest-migrating-")) {
    return null;
  }
  // Dropbox limits a path segment to 255 bytes; leave headroom.
  if (new TextEncoder().encode(name).byteLength > 200) return null;
  return name;
}
