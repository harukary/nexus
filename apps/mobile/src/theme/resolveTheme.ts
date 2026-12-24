import { PRESET_REGISTRY, SHARED_DIFF_TOKENS, SHARED_STATUS_TOKENS, TRUE_BLACK_OVERRIDES } from "./presets";
import {
  DEFAULT_THEME_PREFERENCES,
  normalizeBaseFontSize,
  RADIUS,
  resolveCodeSurface,
  SPACING,
  type ColorTokens,
  type ResolvedColorScheme,
  type ResolvedTheme,
  type ThemePreferences
} from "./tokens";

function resolveTypographyScale(baseFontSizeInput: number) {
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

export function resolveTheme(
  preferencesInput: Partial<ThemePreferences> | null | undefined,
  systemColorScheme: ResolvedColorScheme | null | undefined
): ResolvedTheme {
  const prefs: ThemePreferences = {
    ...DEFAULT_THEME_PREFERENCES,
    ...(preferencesInput ?? {})
  };
  const colorScheme: ResolvedColorScheme =
    prefs.appearance === "system" ? (systemColorScheme === "dark" ? "dark" : "light") : prefs.appearance;
  const preset = prefs.preset in PRESET_REGISTRY ? prefs.preset : "mono";
  const baseSlice = PRESET_REGISTRY[preset][colorScheme];
  const isTrueBlack = colorScheme === "dark" && prefs.trueBlack === true;

  const colors: ColorTokens = {
    bg: isTrueBlack
      ? {
          ...baseSlice.bg,
          ...TRUE_BLACK_OVERRIDES.bg
        }
      : baseSlice.bg,
    fg: baseSlice.fg,
    border: baseSlice.border,
    accent: baseSlice.accent,
    status: SHARED_STATUS_TOKENS[colorScheme],
    diff: SHARED_DIFF_TOKENS[colorScheme],
    code: isTrueBlack
      ? {
          ...baseSlice.code,
          ...TRUE_BLACK_OVERRIDES.code
        }
      : baseSlice.code
  };

  return {
    preset,
    colorScheme,
    isTrueBlack,
    colors,
    space: SPACING,
    radius: RADIUS,
    typography: resolveTypographyScale(prefs.baseFontSize),
    codeSurface: resolveCodeSurface(prefs),
    toolCallDefault: prefs.toolCallDefault
  };
}
