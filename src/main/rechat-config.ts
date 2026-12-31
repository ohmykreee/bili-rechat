import fs from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
import { DEFAULT_APP_ID } from "./args";

export class RechatConfigError extends Error {
  override name = "RechatConfigError";
}

export interface RechatConfigOverrides {
  signUrl: string;
  appId?: string;
  code?: string;
}

export interface RechatRuntimeConfig {
  preferredPort: number;
  https: boolean;
}

type TomlRecord = Record<string, unknown>;

function isRecord(value: unknown): value is TomlRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(text: string): TomlRecord {
  try {
    const parsed = parse(text) as unknown;
    if (!isRecord(parsed)) throw new Error("configuration root is not a table");
    return parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RechatConfigError(`rechat 配置无法解析：${message}`);
  }
}

export function parseRechatConfig(text: string): TomlRecord {
  return parseRecord(text);
}

export function readRechatRuntimeConfig(text: string): RechatRuntimeConfig {
  const config = parseRecord(text);
  const server = isRecord(config.server) ? config.server : {};
  const port = server.port;
  return {
    preferredPort:
      typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535
        ? port
        : 8420,
    https: server.https === true,
  };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function readBilibiliTable(text: string): TomlRecord | undefined {
  const config = parseRecord(text);
  const sources = isRecord(config.sources) ? config.sources : undefined;
  const bilibili = sources && isRecord(sources.bilibili) ? sources.bilibili : undefined;
  return bilibili;
}

/**
 * Updates only the keys owned by the companion while leaving comments and the
 * rest of the rechat configuration untouched. Missing keys are inserted into
 * the existing [sources.bilibili] table, or into a new table at the end.
 */
export function applyRechatOverrides(
  text: string,
  overrides: RechatConfigOverrides,
): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const headerIndex = lines.findIndex((line) =>
    /^\s*\[\s*sources\.bilibili\s*\]\s*(?:#.*)?$/.test(line),
  );

  const updates: Array<[string, string]> = [];
  if (overrides.code !== undefined) {
    updates.push(["enabled", "true"]);
    updates.push(["identity_code", tomlString(overrides.code)]);
  }
  updates.push(["app_id", tomlString(overrides.appId ?? DEFAULT_APP_ID)]);
  updates.push(["sign_url", tomlString(overrides.signUrl)]);

  const output = [...lines];
  if (headerIndex === -1) {
    while (output.length > 0 && output[output.length - 1] === "") output.pop();
    if (output.length > 0) output.push("");
    output.push("[sources.bilibili]");
    for (const [key, value] of updates) {
      output.push(`  ${key} = ${value}`);
    }
    output.push("");
  } else {
    let sectionEnd = headerIndex + 1;
    while (sectionEnd < output.length && !/^\s*\[/.test(output[sectionEnd] ?? "")) {
      sectionEnd += 1;
    }
    const keyLinePattern = /^(\s*)([A-Za-z0-9_-]+)\s*=/;
    let indent = `${/^(\s*)/.exec(output[headerIndex] ?? "")?.[1] ?? ""}  `;
    for (let index = headerIndex + 1; index < sectionEnd; index += 1) {
      const match = keyLinePattern.exec(output[index] ?? "");
      if (match?.[1] !== undefined) {
        indent = match[1];
        break;
      }
    }
    let insertAt = sectionEnd;
    while (insertAt > headerIndex + 1 && (output[insertAt - 1] ?? "").trim() === "") {
      insertAt -= 1;
    }
    for (const [key, value] of updates) {
      const keyPattern = new RegExp(`^(\\s*)${key}\\s*=`);
      let foundIndex = -1;
      for (let index = headerIndex + 1; index < sectionEnd; index += 1) {
        if (keyPattern.test(output[index] ?? "")) {
          foundIndex = index;
          break;
        }
      }
      if (foundIndex !== -1) {
        output[foundIndex] = `${indent}${key} = ${value}`;
      } else {
        output.splice(insertAt, 0, `${indent}${key} = ${value}`);
        insertAt += 1;
        sectionEnd += 1;
      }
    }
  }

  const result = `${output.join("\n").replace(/\n*$/, "")}\n`;
  const bilibili = readBilibiliTable(result);
  if (!bilibili) throw new RechatConfigError("rechat 配置缺少 [sources.bilibili]");
  if (bilibili.sign_url !== overrides.signUrl) {
    throw new RechatConfigError("未能写入签名服务器配置");
  }
  if (bilibili.app_id !== (overrides.appId ?? DEFAULT_APP_ID)) {
    throw new RechatConfigError("未能写入内置 app_id");
  }
  if (overrides.code !== undefined) {
    if (bilibili.identity_code !== overrides.code || bilibili.enabled !== true) {
      throw new RechatConfigError("未能写入直播身份码配置");
    }
  }
  return result;
}

export function readConfigFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RechatConfigError(`无法读取 rechat 配置：${message}`);
  }
}

export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.companion.tmp`;
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}

export function hasUsableBilibiliConfig(text: string): boolean {
  try {
    const config = parseRecord(text);
    if (!isRecord(config.server)) return false;
    const server = config.server;
    if (typeof server.port !== "number") return false;
    const sources = config.sources;
    if (!isRecord(sources) || !isRecord(sources.bilibili)) return false;
    return true;
  } catch {
    return false;
  }
}
