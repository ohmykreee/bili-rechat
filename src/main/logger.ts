import fs from "node:fs";
import path from "node:path";
import { inspect } from "node:util";

export interface LoggerLike {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
}

const LEVEL_LABEL = {
  debug: "DEBUG",
  info: "INFO",
  warn: "WARN",
  error: "ERROR",
} as const;

type Level = keyof typeof LEVEL_LABEL;

function formatField(value: unknown): string {
  if (typeof value === "string") {
    return /^[^\s"'=]+$/.test(value) ? value : JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value instanceof Error) return JSON.stringify(value.message);
  return JSON.stringify(inspect(value, { depth: 3, breakLength: Infinity }));
}

export class Logger implements LoggerLike {
  private readonly maxBytes: number;
  private consoleEnabled: boolean;

  constructor(
    readonly filePath: string,
    options: { maxBytes?: number; console?: boolean } = {},
  ) {
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
    this.consoleEnabled = options.console ?? true;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  setConsoleEnabled(enabled: boolean): void {
    this.consoleEnabled = enabled;
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.write("error", message, fields);
  }

  private write(level: Level, message: string, fields?: Record<string, unknown>): void {
    const parts = [
      new Date().toISOString(),
      LEVEL_LABEL[level],
      message,
    ];
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        parts.push(`${key}=${formatField(value)}`);
      }
    }
    const line = `${parts.join(" ")}\n`;
    try {
      this.rotateIfNeeded(Buffer.byteLength(line));
      fs.appendFileSync(this.filePath, line, "utf8");
    } catch {
      // Logging must never take the application down.
    }
    if (this.consoleEnabled) {
      const output = level === "error" || level === "warn" ? process.stderr : process.stdout;
      output.write(line);
    }
  }

  private rotateIfNeeded(incomingBytes: number): void {
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size + incomingBytes <= this.maxBytes) return;
      const rotated = `${this.filePath}.1`;
      fs.rmSync(rotated, { force: true });
      fs.renameSync(this.filePath, rotated);
    } catch {
      // The file does not exist yet.
    }
  }
}

export const silentLogger: LoggerLike = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};
