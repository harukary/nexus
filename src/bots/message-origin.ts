import type { DatabaseSync } from "node:sqlite";
import { botWakeActor, type BotRecord } from "./types.js";
import type { BotRepository } from "../storage/bot-repository.js";

export interface MessageOrigin {
  inputId: number;
  turnId: string;
  human: boolean;
  parents: string[];
  correlations: string[];
  restricted: boolean;
}

/** Only a unique running start with an accepted receipt can authorize communication.
 * A later steer never changes the start actor or removes peer ancestry. */
export function messageOrigin(db: DatabaseSync, bots: BotRepository, bot: BotRecord): MessageOrigin | null {
  const home = bot.homeConversationId;
  if (!home || bot.status !== "active" || bot.pausedAt || bots.runningTurnIds(bot.workspaceId, home).length !== 1) return null;
  const rows = db.prepare(`SELECT i.id,i.turn_id,i.origin,i.causal_origin,r.actor_id,r.request_id
    FROM conversations c JOIN conversation_turns t ON t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id
      AND t.generation=c.generation AND t.backend_kind=c.execution_head_backend AND t.backend_session_id=c.execution_head_session_id
    JOIN conversation_inputs i ON i.workspace_id=t.workspace_id AND i.conversation_id=t.conversation_id
      AND i.generation=t.generation AND i.backend_kind=t.backend_kind AND i.backend_session_id=t.backend_session_id AND i.turn_id=t.turn_id
    JOIN conversation_send_requests r ON r.workspace_id=i.workspace_id AND r.conversation_id=i.conversation_id
      AND r.backend_kind=i.backend_kind AND r.backend_session_id=i.backend_session_id AND r.turn_id=i.turn_id
      AND i.input_key='accepted:'||json_array(r.actor_id,r.request_id)
    WHERE c.workspace_id=? AND c.conversation_id=? AND c.bot_id=? AND c.bot_role='home'
      AND c.archived_at IS NULL AND c.execution_closed_at IS NULL AND t.status='running'
      AND i.mode='start' AND r.mode='start' AND r.status='accepted' AND i.automation_run_id IS NULL`)
    .all(bot.workspaceId, home, bot.id);
  const row = rows[0];
  if (!row || rows.length !== 1 || row.origin !== row.causal_origin) return null;
  const start = { inputId: Number(row.id), turnId: String(row.turn_id) };
  if (row.origin === "human" && (row.actor_id === "authenticated_operator" || String(row.actor_id).startsWith("device:"))) {
    return { ...start, human: true, parents: [], correlations: [], restricted: false };
  }
  if (row.origin !== "system" || row.actor_id !== botWakeActor(bot.id)) return null;
  const wakes = db.prepare("SELECT * FROM bot_wakes WHERE bot_id=? AND send_request_id=?").all(bot.id, row.request_id!);
  if (!wakes.length) return null;
  const parents: string[] = [];
  const correlations = new Set<string>();
  let restricted = false;
  for (const wake of wakes) {
    if (wake.state !== "accepted") return null;
    const payload = JSON.parse(String(wake.payload_json ?? "{}"));
    if (wake.reason === "bot_message") {
      const message = db.prepare("SELECT id,hop,correlation_id FROM bot_messages WHERE wake_id=? AND recipient_bot_id=?").get(wake.id!, bot.id);
      if (!message) return null;
      if (message.hop) restricted = true;
      correlations.add(String(message.correlation_id));
      parents.push(String(message.id));
      continue;
    }
    const source = wake.reason === "automation" && !payload.event ? "job:" + payload.automationId
      : wake.reason === "ask_answered" ? "ask:" + payload.askId
      : /^turn_(completed|interrupted|failed)$/.test(String(wake.reason)) ? "work:" + payload.conversationId : null;
    if (!source) return null;
    const ancestry = db.prepare("SELECT correlations FROM bot_message_sources WHERE bot_id=? AND source=?").get(bot.id, source);
    if (!ancestry) return null;
    for (const id of JSON.parse(String(ancestry.correlations))) {
      restricted = true;
      correlations.add(id);
    }
  }
  return { ...start, human: false, parents, correlations: [...correlations], restricted };
}
