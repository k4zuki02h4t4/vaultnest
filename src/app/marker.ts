import { INVALID_MARKER_ID, UNSUPPORTED_MARKER_ID } from "../engine/guard";
import { fromUtf8, utf8 } from "../engine/hash";
import { ProviderError, type SyncProvider } from "../providers/provider";
import { MARKER_FILE } from "./obsidian-local";

/**
 * The remote marker file (PLAN.md section 6): identifies which vault a
 * remote folder belongs to, so "wrong folder", "recreated folder" and
 * "empty folder" are distinguishable. Lives at the remote root; local
 * scans and remote listings always exclude it.
 */
export interface RemoteMarker {
  app: "vaultnest";
  vaultId: string;
  formatVersion: 1;
  /** True when the remote content is stored encrypted (PLAN.md 13.5). */
  encryption: boolean;
  createdAt: string;
}

export interface MarkerRead {
  marker: RemoteMarker;
  rev?: string;
}

export async function readMarker(provider: SyncProvider): Promise<MarkerRead | null> {
  let got;
  try {
    got = await provider.download(MARKER_FILE);
  } catch (err) {
    if (err instanceof ProviderError && err.code === "not-found") return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(fromUtf8(got.bytes)) as RemoteMarker;
    if (parsed.app !== "vaultnest" || typeof parsed.vaultId !== "string") {
      return { marker: invalidMarker(), rev: got.rev };
    }
    if (parsed.formatVersion !== 1 || parsed.encryption) {
      // Written by a newer Vault nest (or with encryption on): syncing
      // would treat reformatted/ciphertext content as plaintext. Halt
      // via the unsupported sentinel (review R5-M2).
      return { marker: { ...parsed, vaultId: UNSUPPORTED_MARKER_ID }, rev: got.rev };
    }
    return { marker: parsed, rev: got.rev };
  } catch {
    // A marker that exists but cannot be parsed must halt as a mismatch,
    // not vanish (which would look like "folder recreated") and not throw
    // (which would error-loop every sync). Review N21.
    return { marker: invalidMarker(), rev: got.rev };
  }
}

function invalidMarker(): RemoteMarker {
  return {
    app: "vaultnest",
    vaultId: INVALID_MARKER_ID,
    formatVersion: 1,
    encryption: false,
    createdAt: "",
  };
}

export async function writeMarker(
  provider: SyncProvider,
  marker: RemoteMarker,
  existingRev?: string,
): Promise<void> {
  const bytes = utf8(JSON.stringify(marker, null, 2));
  if (existingRev) {
    await provider.upload(MARKER_FILE, bytes, { mode: "match", rev: existingRev });
  } else {
    await provider.upload(MARKER_FILE, bytes, { mode: "create" });
  }
}

export function newMarker(vaultId: string): RemoteMarker {
  return {
    app: "vaultnest",
    vaultId,
    formatVersion: 1,
    encryption: false,
    createdAt: new Date().toISOString(),
  };
}
