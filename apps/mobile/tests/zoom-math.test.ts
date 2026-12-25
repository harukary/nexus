import { describe, expect, it } from "vitest";
import { clampZoom, MAX_ZOOM, zoomAround } from "../src/components/zoomMath";

const size = { width: 400, height: 800 };
const fit = { scale: 1, x: 0, y: 0 };

describe("zoomMath", () => {
  it("keeps the pinched point under the fingers", () => {
    const point = { x: 50, y: -100 };
    expect(zoomAround(fit, 2, point, point, size)).toEqual({ scale: 2, x: -50, y: 100 });
  });
  it("bounds scale and offset so the image cannot leave the frame", () => {
    expect(clampZoom({ scale: 99, x: 9999, y: -9999 }, size)).toEqual({ scale: MAX_ZOOM, x: 800, y: -1600 });
    expect(clampZoom({ scale: 0.5, x: 30, y: 30 }, size)).toEqual(fit);
  });
});
