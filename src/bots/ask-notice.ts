import type { BotNoticeRecord } from "./types.js";

/** Prompt text about asks whose state the Home conversation does not show. */
export function askNotice(pending: readonly BotNoticeRecord[], dismissed: readonly BotNoticeRecord[]): string {
  if (!pending.length && !dismissed.length) return "";
  const line = (ask: BotNoticeRecord) => `- ${ask.id}: ${JSON.stringify(ask.text.slice(0, 200))}`;
  return [
    "<bot_asks>",
    ...(dismissed.length ? [
      "The operator closed these without answering. That is not approval: do not carry them out, and do not ask again unless something changes.",
      ...dismissed.map(line)
    ] : []),
    ...(pending.length ? [
      "Still waiting for the operator. If the message below answers one or makes it unnecessary, withdraw it with `nexus bot ask --withdraw <ask-id>`. Otherwise leave it open.",
      ...pending.map(line)
    ] : []),
    "</bot_asks>"
  ].join("\n");
}
