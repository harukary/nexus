import { readFileSync, writeFileSync } from "node:fs";

export type Rect = { x: number; y: number; width: number; height: number };
export type WindowState = { bounds: Rect; maximized: boolean };

/** A saved frame is reused only while enough of its title bar is still on a display. */
export function visibleState(raw: unknown, displays: readonly Rect[]): WindowState | null {
  const state = raw as Partial<WindowState> | null;
  const b = state?.bounds;
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.width <= 0 || b.height <= 0) return null;
  const reachable = displays.some(area =>
    Math.min(b.x + b.width, area.x + area.width) - Math.max(b.x, area.x) >= 120 &&
    b.y >= area.y - 8 && b.y <= area.y + area.height - 40);
  return reachable ? { bounds: { x: b.x, y: b.y, width: b.width, height: b.height }, maximized: state?.maximized === true } : null;
}

export function readWindowState(file: string, displays: readonly Rect[]): WindowState | null {
  try { return visibleState(JSON.parse(readFileSync(file, "utf8")), displays); } catch { return null; }
}

export function writeWindowState(file: string, state: WindowState) {
  try { writeFileSync(file, JSON.stringify(state), { mode: 0o600 }); } catch { /* the default frame is used next time */ }
}
