import type { ConversationMessage } from "./types";

type Localize = (ja: string, en: string) => string;
type AutomatedKind = NonNullable<ConversationMessage["automated"]>;

const DETAIL_LIMIT = 80;

const clip = (value: string) => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > DETAIL_LIMIT ? line.slice(0, DETAIL_LIMIT - 1) + "…" : line;
};
const parse = (json: string): unknown => { try { return JSON.parse(json); } catch { return undefined; } };

const kindLabel = (kind: AutomatedKind, say: Localize) => ({
  bot_wake: say("自動通知", "Update"),
  automation: say("オートメーション", "Automation"),
  task: say("バックグラウンド処理", "Background task"),
  goal: say("Goalの継続", "Goal continuation"),
  heartbeat: say("定期確認", "Heartbeat")
})[kind];

const outcome = (status: string | undefined, say: Localize) =>
  status === "completed" || status === "succeeded" ? say("完了", "completed")
    : status === "failed" ? say("失敗", "failed")
      : say("終了", "ended");

/** What woke the Bot. Unknown wording yields nothing rather than a guess. */
function wakeEvents(text: string, say: Localize): string[] {
  const events: string[] = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const thread = /^- Work thread \S+ ("(?:[^"\\]|\\.)*"): turn (\w+)$/.exec(line);
    const check = /^- \w+: (\{.*\})$/.exec(line);
    if (thread) {
      const title = parse(thread[1]!) || say("担当Thread", "Work thread");
      events.push(`${clip(String(title))} ${outcome(thread[2], say)}`);
    } else if (line.startsWith("- The operator answered ask ")) {
      const answer = lines.slice(index + 1, index + 3).map(next => /^ {2}answer: (".*")$/.exec(next)?.[1]).find(Boolean);
      events.push(say("回答", "Answer") + (answer ? ": " + clip(String(parse(answer) ?? "")) : ""));
    } else if (check) {
      const value = parse(check[1]!) as { check?: unknown; observation?: unknown } | undefined;
      if (typeof value?.check === "string") {
        events.push(clip(value.check + (typeof value.observation === "string" ? ": " + value.observation : "")));
      }
    }
  }
  return [...new Set(events)];
}

/** One line for an input the Host wrote; the full text stays available on demand. */
export function automatedInputLabel(message: Pick<ConversationMessage, "automated" | "text">, say: Localize): string {
  const kind = message.automated ?? "bot_wake";
  const label = kindLabel(kind, say);
  if (kind === "bot_wake") {
    const events = wakeEvents(message.text, say);
    if (!events.length) return label;
    return `${label} · ${events[0]}${events.length > 1 ? say(` ほか${events.length - 1}件`, ` +${events.length - 1} more`) : ""}`;
  }
  if (kind === "automation") {
    const name = /^cron_job_name: (.+)$/m.exec(message.text)?.[1];
    return name ? `${label} · ${clip(name)}` : label;
  }
  if (kind === "task") {
    const status = /^- status: (\w+)$/m.exec(message.text)?.[1];
    return status ? `${label} · ${outcome(status, say)}` : label;
  }
  return label;
}
