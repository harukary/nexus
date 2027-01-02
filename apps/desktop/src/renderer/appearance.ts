import { useSyncExternalStore } from "react";
import { PRESET_REGISTRY, TRUE_BLACK_OVERRIDES } from "../../../mobile/src/theme/presets";

/** Same choices as mobile Settings → Appearance, stored for this Mac. */
export const PRESETS = ["mono", "forest", "teal", "ocean", "warm"] as const;
export const TOOL_DEFAULTS = ["summary", "collapsed", "expanded"] as const;
export type Appearance = {
  preset: typeof PRESETS[number]; trueBlack: boolean; baseFontSize: number; codeFontSize: number | null;
  codeWordBreak: boolean; toolCallDefault: typeof TOOL_DEFAULTS[number];
  /** Shows the cross-project Pages area; page folders, links and search work either way. */
  pagesTab: boolean;
};
export const DEFAULT_APPEARANCE: Appearance = { preset: "mono", trueBlack: false, baseFontSize: 14, codeFontSize: null, codeWordBreak: false, toolCallDefault: "summary", pagesTab: true };

const KEY = "nexus.desktop.appearance";
const clamp = (value: unknown, min: number, max: number) => typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : null;

function read(): Appearance {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Appearance>;
    return {
      preset: PRESETS.find(item => item === value.preset) ?? DEFAULT_APPEARANCE.preset,
      trueBlack: value.trueBlack === true,
      baseFontSize: clamp(value.baseFontSize, 11, 22) ?? DEFAULT_APPEARANCE.baseFontSize,
      codeFontSize: clamp(value.codeFontSize, 8, 18),
      codeWordBreak: value.codeWordBreak === true,
      toolCallDefault: TOOL_DEFAULTS.find(item => item === value.toolCallDefault) ?? DEFAULT_APPEARANCE.toolCallDefault,
      pagesTab: value.pagesTab !== false
    };
  } catch { return DEFAULT_APPEARANCE; }
}

let current: Appearance | null = null;
const listeners = new Set<() => void>();
const snapshot = () => current ??= read();

const VARS = ["--canvas", "--chrome", "--subtle", "--select", "--surface-elevated", "--border", "--border-subtle", "--control-border", "--fg", "--muted", "--accent", "--accent-hover", "--on-accent"];

function apply() {
  const root = document.documentElement, value = snapshot();
  const scheme = root.dataset.theme === "dark" || root.dataset.theme !== "light" && matchMedia("(prefers-color-scheme:dark)").matches ? "dark" : "light";
  VARS.forEach(name => root.style.removeProperty(name));
  const set = (name: string, color: string) => root.style.setProperty(name, color);
  // The default preset keeps the desktop palette from styles.css.
  if (value.preset !== "mono") {
    const { bg, fg, border, accent } = PRESET_REGISTRY[value.preset][scheme];
    set("--canvas", bg.canvas); set("--chrome", bg.chrome); set("--subtle", bg.subtle); set("--select", bg.pressed); set("--surface-elevated", bg.raised);
    set("--border", border.default); set("--border-subtle", border.subtle); set("--control-border", border.strong);
    set("--fg", fg.primary); set("--muted", fg.secondary);
    set("--accent", accent.solid); set("--accent-hover", "color-mix(in srgb," + accent.solid + " 85%,var(--fg))"); set("--on-accent", fg.onAccent);
  }
  if (value.trueBlack && scheme === "dark") {
    const { bg } = TRUE_BLACK_OVERRIDES;
    set("--canvas", bg.canvas); set("--chrome", bg.chrome); set("--subtle", bg.subtle); set("--select", bg.pressed); set("--surface-elevated", bg.raised);
  }
  root.style.setProperty("--chat-size", value.baseFontSize + "px");
  root.style.setProperty("--code-size", (value.codeFontSize ?? Math.min(18, Math.max(8, Math.round(value.baseFontSize * 13 / 15)))) + "px");
  root.toggleAttribute("data-wrap-code", value.codeWordBreak);
}

export function setAppearance(change: Partial<Appearance>) {
  current = { ...snapshot(), ...change };
  localStorage.setItem(KEY, JSON.stringify(current));
  apply();
  listeners.forEach(listener => listener());
}

export const pagesTabShown = () => snapshot().pagesTab;

export function useAppearance() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, snapshot);
}

/** Applies on start and follows theme or OS scheme changes. */
export function watchAppearance() {
  apply();
  const observer = new MutationObserver(apply);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const media = matchMedia("(prefers-color-scheme:dark)");
  media.addEventListener("change", apply);
  return () => { observer.disconnect(); media.removeEventListener("change", apply); };
}
