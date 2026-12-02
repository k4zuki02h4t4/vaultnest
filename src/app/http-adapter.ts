import { requestUrl } from "obsidian";
import type { HttpFunc } from "../providers/dropbox/http";

/** HttpFunc backed by Obsidian's requestUrl (required on mobile). */
export const obsidianHttp: HttpFunc = async (req) => {
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    throw: false,
  });
  return {
    status: res.status,
    headers: res.headers,
    arrayBuffer: res.arrayBuffer,
    text: res.text,
  };
};
