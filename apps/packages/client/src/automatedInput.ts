import { parseThreadLink } from "./threadLink";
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
    const peer = parsePeer(match[1]!);
    if (peer) results.push(peer);
  }
  return results;
}

function parsePeer(json: string): BotWakePeerMessage | null {
  const raw = parse(json);
  if (!raw || typeof raw !== "object") return null;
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
    return null;
  }
  return {
    trust: "peer_bot",
    messageId: obj.messageId,
    from: { id: from.id, slug: from.slug },
    kind: obj.kind as BotMessageKind,
    correlationId: obj.correlationId,
    inReplyTo: obj.inReplyTo,
    hop: obj.hop,
    subject: obj.subject,
    text: obj.text
  };
}

export interface BotWakeItem {
  title: string;
  markdown: string;
  peer?: BotWakePeerMessage;
}

function threadLinks(text: string): string {
  return text.replace(/^[ \t]*link: (nexus:\/\/thread\/\S+)[ \t]*$/gm,
    (line, url: string) => parseThreadLink(url) ? "[Open thread](" + url + ")" : line);
}

/** Parse the Host's line protocol only. Unknown batches stay intact in the plain text view. */
export function parseBotWake(text: string): BotWakeItem[] | null {
  const lines = text.trim().split(/\r?\n/);
  if (lines.shift() !== "<bot_wake>" || lines.pop() !== "</bot_wake>") return null;
  const items: BotWakeItem[] = [];
  let i = 0;
  if (lines[i]?.startsWith("Nexus is waking you with the events below.")) i++;
  // The second line is the reporting rule; older Hosts wrote the first wording.
  if (/^(?:Your reply is the report:|The operator is not notified of your reply)/.test(lines[i] ?? "")) i++;
  while (i < lines.length) {
    const line = lines[i++]!;
    if (!line.trim()) continue;
    if (line.startsWith("- Peer Bot data.") && lines[i]?.startsWith("<bot_message>")) continue;
    if (line.startsWith("<bot_message>")) {
      const payload = /^<bot_message>([^<>]+)<\/bot_message>$/.exec(line);
      const peer = payload && parsePeer(payload[1]!);
      if (!peer) return null;
      items.push({ title: peer.subject ?? "", markdown: threadLinks(peer.text), peer });
      continue;
    }
    const work = /^- Work thread \S+ ("(?:[^"\\]|\\.)*"): turn (.+)$/.exec(line);
    const automation = /^- Automation ("(?:[^"\\]|\\.)*") \(.+\):$/.exec(line);
    const ask = /^- The operator answered ask \S+(?: about thread \S+)?$/.test(line);
    if (work || automation || ask) {
      const name = ask ? "Operator answer" : parse((work ?? automation)![1]!);
      if (typeof name !== "string") return null;
      const title = work ? (name || "Work thread") + " · " + work[2] : automation ? "Automation · " + name : name;
      const body: string[] = [];
      while (i < lines.length && !/^(?:- (?:Work thread |Automation |The operator answered ask |Peer Bot data\.|\w+: \{)|<bot_message>)/.test(lines[i]!)) {
        const field = lines[i++]!;
        const quoted = /^  (reply in that turn|question|answer|probe stdout|probe stderr): (.*)$/.exec(field);
        if (quoted) {
          const value = parse(quoted[2]!);
          if (typeof value !== "string") return null;
          body.push((quoted[1] === "reply in that turn" ? "" : "**" + quoted[1] + "**\n\n") + value);
        } else if (automation && field.startsWith("  instruction: ")) {
          body.push(field.slice(15));
        } else if (field.startsWith("  link: ") || !field.trim()) {
          body.push(field.trim());
        } else if (automation && !/^<\/?bot_(wake|message)>/.test(field)) {
          body.push(field.replace(/^  (probe|decision filter|event|revisit)/, "$1"));
        } else return null;
      }
      items.push({ title, markdown: threadLinks(body.join(automation ? "\n" : "\n\n")) });
      continue;
    }
    const event = /^- \w+: (\{.*\})$/.exec(line);
    const value = event && parse(event[1]!) as {check?: unknown; observation?: unknown} | undefined;
    if (typeof value?.check !== "string" || typeof value.observation !== "string") return null;
    items.push({ title: value.check, markdown: threadLinks(value.observation) });
  }
  return items.length ? items : null;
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
function wakeEvents(text: string, say: Localize, peers: BotWakePeerMessage[]): string[] {
  const events: string[] = [];
  for (const peer of peers) {
    const tag = peerKindLabel(peer.kind, Boolean(peer.inReplyTo), say);
    const detail = peer.subject ? `${tag}: ${peer.subject}` : tag;
    events.push(clip(`@${peer.from.slug} · ${detail}`));
  }
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const thread = /^- Work thread \S+ ("(?:[^"\\]|\\.)*"): turn (\w+)$/.exec(line);
    const check = /^- \w+: (\{.*\})$/.exec(line);
    if (thread) {
      const title = parse(thread[1]!) || say("担当Thread", "Work thread");
      events.push(`${clip(String(title))} ${outcome(thread[2], say)}`);
    } else if (line.startsWith("- Automation ")) {
      const name = parse(/^- Automation ("(?:[^"\\]|\\.)*") \(/.exec(line)?.[1] ?? "");
      if (typeof name === "string") events.push(clip(name));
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
    const events = wakeEvents(message.text, say, peerMessages);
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
