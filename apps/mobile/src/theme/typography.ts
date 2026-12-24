import { Platform } from "react-native";
import { normalizeBaseFontSize } from "./tokens";

export const SANS_FONT_FAMILY = Platform.select({
  ios: "System",
  android: "sans-serif",
  default: "System"
});

export const MONO_FONT_FAMILY = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace"
});

export const TABULAR_NUMS = ["tabular-nums"] as const;

export function resolveTypography(baseFontSizeInput: number) {
  const base = normalizeBaseFontSize(baseFontSizeInput);
  return {
    baseFontSize: base,
    bodyLineHeight: Math.round(base * 1.6),
    headings: [base + 5, base + 3, base + 1, base, base, base] as readonly [
      number,
      number,
      number,
      number,
      number,
      number
    ]
  };
}
