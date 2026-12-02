import type { App } from "obsidian";
import type { VersionSink } from "../engine/executor";
import { localDayString, normalizePath } from "../engine/paths";
import { ensureParentDir } from "./obsidian-local";

const RETENTION_DAYS = 30;

/**
 * Keeps pre-merge versions inside the plugin's own config folder (never
 * synced, PLAN.md 9.2) so an automatic merge can be undone by hand.
 * Layout: <configDir>/plugins/vaultnest/versions/<day>/<time>/<side>/<path>
 * The time folder keeps two merges of the same note on one day from
 * overwriting each other (review N10).
 */
export class FileVersionStore implements VersionSink {
  constructor(private readonly app: App) {}

  private get root(): string {
    return normalizePath(`${this.app.vault.configDir}/plugins/vaultnest/versions`);
  }

  async save(path: string, side: "local" | "remote", bytes: Uint8Array): Promise<void> {
    const now = new Date();
    const stamp = [
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");
    const target = normalizePath(
      `${this.root}/${localDayString(now)}/${stamp}/${side}/${path}`,
    );
    await ensureParentDir(this.app.vault.adapter, target);
    const data = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    await this.app.vault.adapter.writeBinary(target, data);
  }

  /** Remove day folders older than the retention window. Best effort. */
  async prune(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.root))) return;
    const listed = await adapter.list(this.root);
    const cutoff = localDayString(
      new Date(Date.now() - RETENTION_DAYS * 24 * 3600 * 1000),
    );
    for (const folder of listed.folders) {
      const name = folder.split("/").pop() ?? "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(name) && name < cutoff) {
        await adapter.rmdir(folder, true);
      }
    }
  }
}
