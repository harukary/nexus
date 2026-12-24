import { describe, expect, it } from "vitest";
import { resolveTheme } from "../src/theme/resolveTheme";
import {
  DEFAULT_THEME_PREFERENCES,
  normalizeBaseFontSize,
  resolveCodeSurface,
  THEME_PRESET_ORDER
} from "../src/theme/tokens";

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const num = Number.parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Design System Theme Tokens & WCAG 2.2 AA Contrast", () => {
  for (const preset of THEME_PRESET_ORDER) {
    for (const scheme of ["light", "dark"] as const) {
      for (const trueBlack of scheme === "dark" ? [false, true] : [false]) {
        it(`verifies WCAG 2.2 AA contrast for ${preset} / ${scheme}${trueBlack ? " / trueBlack" : ""}`, () => {
          const resolved = resolveTheme(
            { ...DEFAULT_THEME_PREFERENCES, preset, appearance: scheme, trueBlack },
            scheme
          );
          const { colors } = resolved;

          expect(contrastRatio(colors.fg.primary, colors.bg.canvas)).toBeGreaterThanOrEqual(7.0);
          expect(contrastRatio(colors.fg.secondary, colors.bg.canvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(colors.fg.muted, colors.bg.canvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(colors.fg.muted, colors.bg.chrome)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(colors.fg.onAccent, colors.accent.solid)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(colors.accent.text, colors.bg.canvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(colors.border.strong, colors.bg.canvas)).toBeGreaterThanOrEqual(3.0);

          if (trueBlack) {
            expect(colors.bg.canvas).toBe("#000000");
            expect(colors.bg.chrome).toBe("#09090B");
            expect(resolved.isTrueBlack).toBe(true);
          } else {
            expect(resolved.isTrueBlack).toBe(false);
          }
        });
      }
    }
  }

  it("clamps baseFontSize and derives codeSurface accurately", () => {
    expect(normalizeBaseFontSize(8)).toBe(11);
    expect(normalizeBaseFontSize(30)).toBe(22);
    expect(normalizeBaseFontSize(undefined)).toBe(15);

    const surfaceAuto = resolveCodeSurface({ ...DEFAULT_THEME_PREFERENCES, baseFontSize: 15, codeFontSize: null });
    expect(surfaceAuto.fontSize).toBe(13);
    expect(surfaceAuto.lineHeight).toBe(20);
    expect(surfaceAuto.wordBreak).toBe(false);

    const surfaceCustom = resolveCodeSurface({
      ...DEFAULT_THEME_PREFERENCES,
      baseFontSize: 20,
      codeFontSize: 18,
      codeWordBreak: true
    });
    expect(surfaceCustom.fontSize).toBe(18);
    expect(surfaceCustom.wordBreak).toBe(true);
  });
});
