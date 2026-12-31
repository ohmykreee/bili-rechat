import { OVERLAY_TITLEBAR_HEIGHT, type Bounds } from "../shared/types";

export const OVERLAY_EDGE_BAND = 12;
export const OVERLAY_HIDE_DELAY_MS = 240;

export interface OverlayPoint {
  x: number;
  y: number;
}

export interface OverlayChromeInput {
  autoHide: boolean;
  visible: boolean;
  msSinceHover: number;
  bounds: Bounds;
  cursor: OverlayPoint;
}

export interface OverlayChromeResult {
  visible: boolean;
  interactive: boolean;
}

export function isInOverlayTopBand(
  bounds: Bounds,
  cursor: OverlayPoint,
  band: number,
): boolean {
  return (
    cursor.x >= bounds.x &&
    cursor.x < bounds.x + bounds.width &&
    cursor.y >= bounds.y &&
    cursor.y < bounds.y + band
  );
}

/**
 * Derives the overlay titlebar state from the global cursor position. The
 * main process polls this instead of depending on mouse events forwarded to a
 * transparent, click-through window.
 *
 * - Always-visible mode: the bar stays visible and only becomes mouse
 *   interactive while the cursor is inside the titlebar band.
 * - Auto-hide mode: enter at the top edge, then keep the entire bar usable.
 *   On overshoot, restore click-through immediately but allow a brief return
 *   anywhere on the still-visible bar without hitting the edge again.
 */
export function computeOverlayChromeState(
  input: OverlayChromeInput,
): OverlayChromeResult {
  const interactive = isInOverlayTopBand(
    input.bounds,
    input.cursor,
    input.autoHide && !input.visible ? OVERLAY_EDGE_BAND : OVERLAY_TITLEBAR_HEIGHT,
  );
  const keepVisible = input.visible && input.msSinceHover < OVERLAY_HIDE_DELAY_MS;
  return { visible: !input.autoHide || interactive || keepVisible, interactive };
}
