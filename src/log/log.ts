export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  at: number;
  level: LogLevel;
  message: string;
}

const MAX_ENTRIES = 500;

/**
 * On-device ring-buffer log (PLAN.md section 14). Nothing is ever sent
 * anywhere. Debug output is gated behind a setting that defaults to off
 * (house rule); info/warn/error are always recorded so bug reports have
 * something to attach.
 *
 * Callers must never pass secrets (tokens, passphrases) into the log.
 */
export class Logger {
  private entries: LogEntry[] = [];

  constructor(private readonly isDebugEnabled: () => boolean) {}

  debug(message: string): void {
    if (!this.isDebugEnabled()) return;
    this.push("debug", message);
  }

  info(message: string): void {
    this.push("info", message);
  }

  warn(message: string): void {
    this.push("warn", message);
  }

  error(message: string): void {
    this.push("error", message);
  }

  all(): readonly LogEntry[] {
    return this.entries;
  }

  clear(): void {
    this.entries = [];
  }

  private push(level: LogLevel, message: string): void {
    this.entries.push({ at: Date.now(), level, message });
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
  }
}
