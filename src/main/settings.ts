import fs from "node:fs";
import path from "node:path";
import type { Bounds, CompanionSettings } from "../shared/types";

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function readBounds(value: unknown): Bounds | undefined {
  if (!value || typeof value !== "object") return undefined;
  const bounds = value as Record<string, unknown>;
  if (
    !isFiniteInteger(bounds.x) ||
    !isFiniteInteger(bounds.y) ||
    !isFiniteInteger(bounds.width) ||
    !isFiniteInteger(bounds.height)
  ) {
    return undefined;
  }
  if (bounds.width < 100 || bounds.height < 100) return undefined;
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  };
}

export function loadSettings(filePath: string): CompanionSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const settings: CompanionSettings = {};
    const mainBounds = readBounds(raw.mainBounds);
    const overlayBounds = readBounds(raw.overlayBounds);
    if (mainBounds) settings.mainBounds = mainBounds;
    if (overlayBounds) settings.overlayBounds = overlayBounds;
    if (typeof raw.overlayPinned === "boolean") {
      settings.overlayPinned = raw.overlayPinned;
    }
    return settings;
  } catch {
    return {};
  }
}

export function saveSettings(filePath: string, settings: CompanionSettings): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, filePath);
  } catch {
    // Losing window geometry is harmless.
  }
}
