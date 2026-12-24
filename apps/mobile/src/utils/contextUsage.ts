import type { AiSettingsState, ConversationExecutionContext } from "@nexus/client/types";

export function contextPercent(
  settings: AiSettingsState["effective"] | null,
  sample: ConversationExecutionContext | null | undefined
): number | null {
  if (!settings || !sample || settings.backend !== sample.backend) return null;
  // A model change must not display a percentage measured against the previous model's window.
  if (settings.model && sample.model && settings.model !== sample.model) return null;
  const { usedTokens: used, windowTokens: window } = sample;
  if (used === null || window === null || !Number.isSafeInteger(used) || !Number.isSafeInteger(window) ||
      used < 0 || window <= 0 || used > window) return null;
  return 100 * used / window;
}

export function formatContextPercent(percent: number | null): string {
  if (percent === null) return "—";
  return percent > 0 && percent < 0.1 ? "<0.1%" : percent.toFixed(1) + "%";
}
