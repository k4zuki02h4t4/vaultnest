/** SHA-256 of the plaintext content. The single comparison truth (PLAN.md 5.3). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

const textEncoder = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return textEncoder.encode(text);
}

const textDecoder = new TextDecoder();

/**
 * Canonical form for comparing an editor buffer with disk text:
 * an editor may drop the BOM and present CRLF (or CR) line endings
 * as LF, so both sides are stripped and folded before comparing.
 * Used only for equality checks, never for writing.
 */
export function normalizeEditorText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function fromUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

const strictDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Decode UTF-8 strictly: throws on invalid byte sequences instead of
 * silently inserting U+FFFD. Used before merging, where a lossy decode
 * would corrupt the file on both sides (review M12).
 */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  return strictDecoder.decode(bytes);
}

const BOM_BYTES = new Uint8Array([0xef, 0xbb, 0xbf]);

export function hasBom(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 3 &&
    bytes[0] === BOM_BYTES[0] &&
    bytes[1] === BOM_BYTES[1] &&
    bytes[2] === BOM_BYTES[2]
  );
}

export function stripBom(bytes: Uint8Array): Uint8Array {
  return hasBom(bytes) ? bytes.slice(3) : bytes;
}

export function withBom(body: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.byteLength + 3);
  out.set(BOM_BYTES, 0);
  out.set(body, 3);
  return out;
}
