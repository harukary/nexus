export const MAX_ZOOM = 5;
export const DOUBLE_TAP_ZOOM = 2.5;

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Zoom = { scale: number; x: number; y: number };

/** Keeps the scaled view covering its frame. */
export function clampZoom({ scale, x, y }: Zoom, size: Size): Zoom {
  const next = Math.min(MAX_ZOOM, Math.max(1, scale));
  const limitX = (size.width * (next - 1)) / 2, limitY = (size.height * (next - 1)) / 2;
  return { scale: next, x: Math.min(limitX, Math.max(-limitX, x)) || 0, y: Math.min(limitY, Math.max(-limitY, y)) || 0 };
}

/** Scales so the content under `from` follows to `to`. Points are relative to the frame centre. */
export function zoomAround(start: Zoom, scale: number, from: Point, to: Point, size: Size): Zoom {
  const next = Math.min(MAX_ZOOM, Math.max(1, scale));
  const ratio = next / start.scale;
  return clampZoom({ scale: next, x: to.x - (from.x - start.x) * ratio, y: to.y - (from.y - start.y) * ratio }, size);
}
