import type { ConversationMessage } from "./types";
import type { BotMessageKind } from "./bots";

type Localize = (ja: string, en: string) => string;
type AutomatedKind = NonNullable<ConversationMessage["automated"]>;

const DETAIL_LIMIT = 80;
const PEER_KINDS: readonly BotMessageKind[] = ["info", "question", "handoff"];

export interface BotWakePeerMessage {
  trust: "peer_bot";
  messageId: string;
  from: { id: string; slug: string };
  kind: BotMessageKind;
  correlationId: string;
  inReplyTo: string | null;
  hop: number;
  subject: string | null;
  text: string;
}

const clip = (value: string) => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > DETAIL_LIMIT ? line.slice(0, DETAIL_LIMIT - 1) + "…" : line;
};
const parse = (json: string): unknown => { try { return JSON.parse(json); } catch { return undefined; } };

/** Extracts structured peer Bot messages from a Host-generated `<bot_wake>` prompt. */
export function parseBotWakeMessages(text: string): BotWakePeerMessage[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith("<bot_wake>") || !trimmed.endsWith("</bot_wake>")) return [];
  const results: BotWakePeerMessage[] = [];
  const pattern = /^<bot_message>([^\n<>]+)<\/bot_message>$/gm;
  for (const match of trimmed.matchAll(pattern)) {
    const raw = parse(match[1]!);
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const from = obj.from && typeof obj.from === "object" ? obj.from as Record<string, unknown> : null;
    if (
      obj.trust !== "peer_bot" ||
      typeof obj.messageId !== "string" || !obj.messageId ||
      !from || typeof from.id !== "string" || !from.id || typeof from.slug !== "string" || !from.slug ||
      typeof obj.kind !== "string" || !PEER_KINDS.includes(obj.kind as BotMessageKind) ||
      typeof obj.correlationId !== "string" ||
      (obj.inReplyTo !== null && typeof obj.inReplyTo !== "string") ||
      typeof obj.hop !== "number" ||
      (obj.subject !== null && typeof obj.subject !== "string") ||
      typeof obj.text !== "string"
    ) {
      continue;
    }
    results.push({
      trust: "peer_bot",
      messageId: obj.messageId,
      from: { id: from.id, slug: from.slug },
      kind: obj.kind as BotMessageKind,
      correlationId: obj.correlationId,
      inReplyTo: obj.inReplyTo,
      hop: obj.hop,
      subject: obj.subject,
      text: obj.text
    });
  }
  return results;
}

const kindLabel = (kind: AutomatedKind, say: Localize) => ({
  bot_wake: say("自動通知", "Update"),
  automation: say("オートメーション", "Automation"),
  task: say("バックグラウンド処理", "Background task"),
  goal: say("Goalの継続", "Goal continuation"),
  heartbeat: say("定期確認", "Heartbeat")
})[kind];

const peerKindLabel = (kind: BotMessageKind, isReply: boolean, say: Localize) => {
  if (isReply) return say("返信", "reply");
  return ({
    info: say("連絡", "info"),
    question: say("質問", "question"),
    handoff: say("引き継ぎ", "handoff")
  })[kind];
};

const outcome = (status: string | undefined, say: Localize) =>
  status === "completed" || status === "succeeded" ? say("完了", "completed")
    : status === "failed" ? say("失敗", "failed")
      : say("終了", "ended");

/** What woke the Bot. Unknown wording yields nothing rather than a guess. */
function wakeEvents(text: string, say: Localize): string[] {
  const events: string[] = [];
  for (const peer of parseBotWakeMessages(text)) {
    const tag = peerKindLabel(peer.kind, Boolean(peer.inReplyTo), say);
    const detail = peer.subject ? `${tag}: ${peer.subject}` : tag;
    events.push(clip(`@${peer.from.slug} · ${detail}`));
  }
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
    const peerMessages = parseBotWakeMessages(message.text);
    const events = wakeEvents(message.text, say);
    const prefix = peerMessages.length > 0 && events.length === peerMessages.length
      ? say("Bot間メッセージ", "Peer Bot")
      : label;
    if (!events.length) return prefix;
    return `${prefix} · ${events[0]}${events.length > 1 ? say(` ほか${events.length - 1}件`, ` +${events.length - 1} more`) : ""}`;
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
