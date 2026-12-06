import { clampRetryMs } from "../provider";

/**
 * Minimal HTTP abstraction so the Dropbox provider can run over Obsidian's
 * requestUrl in the app and over a fake in tests. The provider never uses
 * fetch directly (Obsidian mobile guidance, PLAN.md section 5).
 */
export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  text: string;
}

export type HttpFunc = (req: HttpRequest) => Promise<HttpResponse>;

export function jsonOf(res: HttpResponse): unknown {
  try {
    return JSON.parse(res.text) as unknown;
  } catch {
    return null;
  }
}

/** Retry-After (delta-seconds form) of a 429, as a clamped delay in ms. */
export function retryAfterMsOf(res: HttpResponse): number {
  return clampRetryMs(Number(headerOf(res, "retry-after") ?? "1") * 1000);
}

export function headerOf(res: HttpResponse, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(res.headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}
