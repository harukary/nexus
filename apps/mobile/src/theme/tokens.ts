export type AppearanceMode = "system" | "light" | "dark";
export type ResolvedColorScheme = "light" | "dark";
export type ThemePresetId = "mono" | "forest" | "teal" | "ocean" | "warm";
export type ToolCallDisplayMode = "collapsed" | "summary" | "expanded";

export interface ThemePreferences {
  readonly appearance: AppearanceMode;
  readonly preset: ThemePresetId;
  readonly trueBlack: boolean;
  readonly baseFontSize: number; // 11..22, default 15
  readonly codeFontSize: number | null; // 8..18 or null (derived)
  readonly codeWordBreak: boolean; // default false
  readonly toolCallDefault: ToolCallDisplayMode; // default "summary"
  /** Shows the cross-project Pages tab; page folders and links work either way. */
  readonly pagesTab: boolean; // default true
}

export const DEFAULT_THEME_PREFERENCES: ThemePreferences = {
  appearance: "system",
  preset: "mono",
  trueBlack: false,
  baseFontSize: 15,
  codeFontSize: null,
  codeWordBreak: false,
  toolCallDefault: "summary",
  pagesTab: true
};

export interface ColorTokens {
  readonly bg: {
    readonly chrome: string;
    readonly canvas: string;
    readonly subtle: string;
    readonly raised: string;
    readonly pressed: string;
    readonly scrim: string;
  };
  readonly fg: {
    readonly primary: string;
    readonly secondary: string;
    readonly muted: string;
    readonly onAccent: string;
  };
  readonly border: {
    readonly subtle: string;
    readonly default: string;
    readonly strong: string;
  };
  readonly accent: {
    readonly solid: string;
    readonly text: string;
    readonly soft: string;
    readonly border: string;
  };
  readonly status: {
    readonly running: string;
    readonly runningBg: string;
    readonly attention: string;
    readonly attentionBg: string;
    readonly danger: string;
    readonly dangerBg: string;
    readonly success: string;
    readonly successBg: string;
    readonly neutral: string;
    readonly neutralBg: string;
  };
  readonly diff: {
    readonly addBg: string;
    readonly addText: string;
    readonly addGutter: string;
    readonly delBg: string;
    readonly delText: string;
    readonly delGutter: string;
    readonly hunkBg: string;
    readonly hunkText: string;
  };
  readonly code: {
    readonly bg: string;
    readonly inlineBg: string;
    readonly gutterBg: string;
    readonly lineNumber: string;
    readonly selectionBg: string;
  };
}

export interface ResolvedCodeSurface {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly lineNumberFontSize: number;
  readonly rowHeight: number;
  readonly gutterWidth: number;
  readonly padding: number;
  readonly wordBreak: boolean;
}

export interface ResolvedTheme {
  readonly preset: ThemePresetId;
  readonly colorScheme: ResolvedColorScheme;
  readonly isTrueBlack: boolean;
  readonly colors: ColorTokens;
  readonly space: {
    readonly 1: 4;
    readonly 2: 8;
    readonly 3: 12;
    readonly 4: 16;
    readonly 5: 20;
    readonly 6: 24;
    readonly 8: 32;
  };
  readonly radius: {
    readonly xs: 4;
    readonly sm: 8;
    readonly md: 12;
    readonly lg: 18;
    readonly sheet: 24;
    readonly pill: 999;
  };
  readonly typography: {
    readonly baseFontSize: number;
    readonly bodyLineHeight: number;
    readonly headings: readonly [number, number, number, number, number, number];
  };
  readonly codeSurface: ResolvedCodeSurface;
  readonly toolCallDefault: ToolCallDisplayMode;
}

export const SPACING = {
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32
} as const;

export const RADIUS = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 18,
  sheet: 24,
  pill: 999
} as const;

export const THEME_PRESET_ORDER: readonly ThemePresetId[] = [
  "mono",
  "forest",
  "teal",
  "ocean",
  "warm"
];

export const THEME_PRESET_META: Record<
  ThemePresetId,
  { labelJa: string; labelEn: string; swatchLight: string; swatchDark: string }
> = {
  mono: { labelJa: "モノクロ", labelEn: "Mono", swatchLight: "#181A1D", swatchDark: "#EAECEF" },
  forest: { labelJa: "フォレスト", labelEn: "Forest", swatchLight: "#1A614F", swatchDark: "#52B797" },
  teal: { labelJa: "ティール", labelEn: "Teal", swatchLight: "#15616D", swatchDark: "#4EB2C2" },
  ocean: { labelJa: "オーシャン", labelEn: "Ocean", swatchLight: "#1E4E8C", swatchDark: "#68A3F0" },
  warm: { labelJa: "ウォーム", labelEn: "Warm", swatchLight: "#7A3E1D", swatchDark: "#DC8F5E" }
};

export function normalizeBaseFontSize(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 15;
  return Math.min(22, Math.max(11, Math.round(value)));
}

export function resolveCodeSurface(prefs: ThemePreferences): ResolvedCodeSurface {
  const base = normalizeBaseFontSize(prefs.baseFontSize);
  const rawCode =
    typeof prefs.codeFontSize === "number" && Number.isFinite(prefs.codeFontSize)
      ? Math.min(18, Math.max(8, Math.round(prefs.codeFontSize)))
      : Math.min(18, Math.max(8, Math.round(base * (13 / 15))));
  const lineHeight = Math.round(rawCode * 1.54);
  return {
    fontSize: rawCode,
    lineHeight,
    lineNumberFontSize: Math.max(9, rawCode - 2),
    rowHeight: Math.max(20, lineHeight + 2),
    gutterWidth: Math.max(36, Math.round(rawCode * 3.1)),
    padding: rawCode <= 11 ? 10 : 12,
    wordBreak: prefs.codeWordBreak === true
  };
}
