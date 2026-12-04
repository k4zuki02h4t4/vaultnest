import { INVALID_MARKER_ID, UNSUPPORTED_MARKER_ID } from "../engine/guard";
import { fromUtf8, utf8 } from "../engine/hash";
import { ProviderError, type SyncProvider } from "../providers/provider";
import { DEFAULT_TRIGGER_KEY, isValidTriggerKey } from "../share/props";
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
  /**
   * The vault-wide share settings (SHARE-SPEC 12.1), or null when the
   * marker has no usable "sharing" object.
   */
  sharing?: SharingMarker | null;
}

/** Vault-wide share settings kept in the marker (SHARE-SPEC 12.1). */
export interface SharingMarker {
  triggerKey: string;
  paused: boolean;
  /**
   * The pause's generation (SHARE-SPEC 12.1): a fresh nonce each time
   * the pause is raised, absent while not paused. A resume kept pending
   * on a device lowers only the pause it saw (same pauseId).
   */
  pauseId?: string;
}

/**
 * A marker change kept pending on this device (SHARE-SPEC 12.1). With
 * `paused: false` it also records which pause the user resumed:
 * `resumes` is that pause's generation (pauseGeneration), so applying
 * it later lowers only the same pause, never one raised since.
 */
export interface PendingSharingMarker {
  triggerKey?: string;
  paused?: boolean;
  resumes?: string;
}

/** Generation token of a marker state: "-" when not paused. */
export function pauseGeneration(m: SharingMarker): string {
  return m.paused ? `p:${m.pauseId ?? ""}` : "-";
}

const MAX_PAUSE_ID = 128;

export const DEFAULT_SHARING_MARKER: SharingMarker = {
  triggerKey: DEFAULT_TRIGGER_KEY,
  paused: false,
};

/**
 * The "sharing" object of a parsed marker, or null when absent or not
 * an object. Individual fields fall back to their defaults when
 * missing or invalid.
 */
export function parseSharingMarker(raw: unknown): SharingMarker | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const key = typeof o["triggerKey"] === "string" && isValidTriggerKey(o["triggerKey"])
    ? o["triggerKey"]
    : DEFAULT_TRIGGER_KEY;
  const paused = o["paused"] === true;
  const id = o["pauseId"];
  if (paused && typeof id === "string" && id.length > 0 && id.length <= MAX_PAUSE_ID) {
    return { triggerKey: key, paused, pauseId: id };
  }
  return { triggerKey: key, paused };
}

function newPauseId(): string {
  return crypto.randomUUID();
}

/**
 * Read-modify-write of the marker's "sharing" object (SHARE-SPEC
 * 12.1): every other field — including ones this version does not
 * know — is written back untouched, and formatVersion is never
 * raised. The marker must exist and be this build's format; one
 * retry on a concurrent write. Returns the sharing object written.
 *
 * `stale` is a change kept pending on this device (12.1): it is applied
 * against the latest marker under `patch`. Its `paused: false` lowers
 * the current pause only when that pause is the one the user resumed
 * (`stale.resumes` equals the current generation). A pause raised
 * since — by any device — is kept, and so is any pause when the
 * generation was not recorded.
 *
 * `resumes` applies the same rule to an online resume (`patch.paused:
 * false`): it is the generation of the marker state the user confirmed
 * against (the resume flow's read before its dialog). A pause whose
 * generation differs — raised by any device since that read — is kept,
 * and so is the stale resume's lowering. Checked against the marker
 * read on every attempt, including the re-read after a rev mismatch.
 *
 * Raising the pause (`patch.paused: true`) always starts a new
 * generation; lowering it drops the pauseId.
 */
export async function updateMarkerSharing(
  provider: SyncProvider,
  patch: Partial<SharingMarker>,
  stale: PendingSharingMarker | null = null,
  resumes?: string,
): Promise<SharingMarker> {
  for (let attempt = 0; ; attempt++) {
    const got = await provider.download(MARKER_FILE);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fromUtf8(got.bytes));
    } catch {
      throw new Error("marker is unreadable");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("marker is unreadable");
    }
    const obj = parsed as Record<string, unknown>;
    if (obj["app"] !== "vaultnest" || obj["formatVersion"] !== 1 || obj["encryption"]) {
      throw new Error("marker is not this version's format");
    }
    const current = parseSharingMarker(obj["sharing"]) ?? DEFAULT_SHARING_MARKER;
    const old: Partial<SharingMarker> = {};
    if (stale?.triggerKey !== undefined) old.triggerKey = stale.triggerKey;
    if (stale?.paused === true) old.paused = true;
    if (stale?.paused === false && (!current.paused || stale.resumes === pauseGeneration(current))) {
      old.paused = false;
    }
    let effective = patch;
    if (
      patch.paused === false &&
      resumes !== undefined &&
      current.paused &&
      pauseGeneration(current) !== resumes
    ) {
      // Paused again since the user confirmed: keep this pause (12.1).
      effective = { ...patch };
      delete effective.paused;
      delete old.paused;
    }
    const next: SharingMarker = { ...current, ...old, ...effective };
    if (!next.paused) delete next.pauseId;
    // An explicit pauseId (restoring the last-seen object) is kept;
    // otherwise raising the pause starts a new generation.
    else if (patch.pauseId === undefined && (!current.paused || patch.paused === true)) {
      next.pauseId = newPauseId();
    }
    obj["sharing"] = next;
    try {
      await provider.upload(MARKER_FILE, utf8(JSON.stringify(obj, null, 2)), {
        mode: "match",
        rev: got.rev,
      });
      return next;
    } catch (err) {
      if (attempt === 0 && err instanceof ProviderError && err.code === "rev-mismatch") continue;
      throw err;
    }
  }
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
    const sharing = parseSharingMarker((parsed as { sharing?: unknown }).sharing);
    return { marker: parsed, rev: got.rev, sharing };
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
