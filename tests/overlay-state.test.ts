import { describe, expect, it } from "vitest";
import { OVERLAY_TITLEBAR_HEIGHT, type Bounds } from "../src/shared/types";
import {
  computeOverlayChromeState,
  OVERLAY_EDGE_BAND,
  OVERLAY_HIDE_DELAY_MS,
} from "../src/main/overlay-state";

const BOUNDS: Bounds = { x: 1000, y: 100, width: 560, height: 840 };
const VISIBLE = { visible: true, msSinceHover: OVERLAY_HIDE_DELAY_MS };
const HIDDEN = { visible: false, msSinceHover: Infinity };

function at(yOffset: number, xOffset = 200) {
  return { x: BOUNDS.x + xOffset, y: BOUNDS.y + yOffset };
}

describe("overlay chrome state", () => {
  it("keeps the always-visible bar visible but interactive only in the titlebar band", () => {
    expect(
      computeOverlayChromeState({
        autoHide: false,
        ...VISIBLE,
        bounds: BOUNDS,
        cursor: at(300),
      }),
    ).toEqual({ visible: true, interactive: false });
    expect(
      computeOverlayChromeState({
        autoHide: false,
        ...VISIBLE,
        bounds: BOUNDS,
        cursor: at(20),
      }),
    ).toEqual({ visible: true, interactive: true });
    expect(
      computeOverlayChromeState({
        autoHide: false,
        ...VISIBLE,
        bounds: BOUNDS,
        cursor: at(OVERLAY_TITLEBAR_HEIGHT),
      }),
    ).toEqual({ visible: true, interactive: false });
  });

  it("reveals an auto-hidden bar only from the top-edge band", () => {
    expect(
      computeOverlayChromeState({
        autoHide: true,
        ...HIDDEN,
        bounds: BOUNDS,
        cursor: at(40),
      }),
    ).toEqual({ visible: false, interactive: false });
    expect(
      computeOverlayChromeState({
        autoHide: true,
        ...HIDDEN,
        bounds: BOUNDS,
        cursor: at(OVERLAY_EDGE_BAND - 1),
      }),
    ).toEqual({ visible: true, interactive: true });
  });

  it("keeps a revealed bar usable across the whole titlebar and hides it below", () => {
    for (const offset of [0, 20, OVERLAY_TITLEBAR_HEIGHT - 1]) {
      expect(
        computeOverlayChromeState({
          autoHide: true,
          ...VISIBLE,
          bounds: BOUNDS,
          cursor: at(offset),
        }),
      ).toEqual({ visible: true, interactive: true });
    }
    expect(
      computeOverlayChromeState({
        autoHide: true,
        ...VISIBLE,
        bounds: BOUNDS,
        cursor: at(OVERLAY_TITLEBAR_HEIGHT),
      }),
    ).toEqual({ visible: false, interactive: false });
  });

  it("allows overshoot and re-entry over a button without blocking outside clicks", () => {
    const hover = { autoHide: true, bounds: BOUNDS, visible: true, msSinceHover: 80 };
    for (const offset of [-1, OVERLAY_TITLEBAR_HEIGHT]) {
      const outside = computeOverlayChromeState({ ...hover, cursor: at(offset) });
      expect(outside).toEqual({ visible: true, interactive: false });
      expect(
        computeOverlayChromeState({
          ...hover,
          visible: outside.visible,
          cursor: at(21, BOUNDS.width - 22),
        }),
      ).toEqual({ visible: true, interactive: true });
    }
  });

  it("does not undo an explicit hide during the grace period", () => {
    expect(
      computeOverlayChromeState({
        autoHide: true,
        bounds: BOUNDS,
        visible: false,
        msSinceHover: 0,
        cursor: at(21),
      }),
    ).toEqual({ visible: false, interactive: false });
  });

  it("requires the cursor to be horizontally inside the window", () => {
    const insideY = BOUNDS.y + 5;
    expect(
      computeOverlayChromeState({
        autoHide: false,
        ...VISIBLE,
        bounds: BOUNDS,
        cursor: { x: BOUNDS.x - 1, y: insideY },
      }),
    ).toEqual({ visible: true, interactive: false });
    expect(
      computeOverlayChromeState({
        autoHide: false,
        ...VISIBLE,
        bounds: BOUNDS,
        cursor: { x: BOUNDS.x + BOUNDS.width, y: insideY },
      }),
    ).toEqual({ visible: true, interactive: false });
    expect(
      computeOverlayChromeState({
        autoHide: false,
        ...VISIBLE,
        bounds: BOUNDS,
        cursor: { x: BOUNDS.x + BOUNDS.width - 1, y: insideY },
      }),
    ).toEqual({ visible: true, interactive: true });
  });

  it("works with negative-coordinate monitors", () => {
    const bounds: Bounds = { x: -720, y: -100, width: 720, height: 1200 };
    expect(
      computeOverlayChromeState({
        autoHide: true,
        ...HIDDEN,
        bounds,
        cursor: { x: -400, y: -95 },
      }),
    ).toEqual({ visible: true, interactive: true });
  });
});
