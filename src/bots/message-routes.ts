import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BotRepository } from "../storage/bot-repository.js";
import { messageOrigin } from "./message-origin.js";
import type { BotRecord } from "./types.js";

export const messageKind = z.enum(["info", "question", "handoff"]);
export const messageId = z.string().trim().min(1).max(128).refine(value => !value.includes("\0"));
const pair = { from: messageId, to: messageId };
const permission = {
  kinds: z.array(messageKind).min(1).max(3).refine(values => new Set(values).size === values.length),
  allowReply: z.boolean().default(false)
};
const revision = z.number().int().nonnegative();
const edit = { requestId: messageId, expectedRevision: revision, dryRun: z.boolean().default(false) };
export const confirmation = z.object({ requestId: messageId, expectedRevision: revision }).strict();
export const routeEdit = z.discriminatedUnion("action", [
  z.object({ ...edit, action: z.literal("allow"), ...pair, ...permission }).strict(),
  z.object({ ...edit, action: z.literal("deny"), ...pair }).strict(),
  z.object({ ...edit, action: z.literal("replace"), enabled: z.boolean().optional(),
    defaultAction: z.literal("deny").optional(),
    routes: z.array(z.object({ ...pair, ...permission, enabled: z.boolean().default(true) }).strict()).max(90) }).strict()
]);
type Edit = z.output<typeof routeEdit>;
type Confirmation = z.output<typeof confirmation>;
type Owner = "operator" | "bot" | null;
type Route = Extract<Edit, { action: "replace" }>["routes"][number] & { disabledBy: Owner; replyLocked: boolean };
type Document = { enabled: boolean; disabledBy: Owner; routes: Route[] };
type Settings = Document & { revision: number };
type Actor = { type: "bot" | "operator" | "delete"; botId?: string; authorization?: string; turnId?: string };
const key = (route: { from: string; to: string }) => route.from + ":" + route.to;
const indexed = (routes: Route[]) => new Map(routes.map(route => [key(route), route]));
export const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const conflict = (): never => { throw new Error("bot_revision_conflict"); };
const protectedRule = (): never => { throw new Error("bot_route_protected"); };

export function permitted(doc: Document, from: string, to: string, kind: string, reply: boolean) {
  if (!doc.enabled) return false;
  const route = doc.routes.find(r => r.from === from && r.to === to);
  return !!route?.enabled && route.kinds.some(value => value === kind) &&
    (!reply || (route.allowReply && !isBlocked(doc, to, from)));
}
function isBlocked(doc: Document, from: string, to: string) {
  return doc.routes.some(r => r.from === from && r.to === to && r.disabledBy === "operator");
}

export class MessageRoutes {
  constructor(private db: DatabaseSync, private bots: BotRepository, private ws: string,
    private onChange: () => void) {}

  list() {
    const settings = this.db.prepare("SELECT * FROM bot_messaging_settings WHERE workspace_id=?").get(this.ws);
    const routes = this.db.prepare("SELECT * FROM bot_message_routes WHERE workspace_id=? ORDER BY sender_bot_id,recipient_bot_id")
      .all(this.ws).map((r): Route => ({
        from: String(r.sender_bot_id), to: String(r.recipient_bot_id), enabled: !r.disabled_by,
        kinds: JSON.parse(String(r.kinds)), allowReply: Boolean(r.allow_reply),
        disabledBy: r.disabled_by as Owner, replyLocked: Boolean(r.reply_locked)
      }));
    return { revision: Number(settings?.revision ?? 0), enabled: Boolean(settings?.enabled ?? true),
      defaultAction: "deny", disabledBy: (settings?.disabled_by ?? null) as Owner, routes,
      updatedBy: settings ? JSON.parse(String(settings.updated_by)) : null, updatedAt: settings?.updated_at ?? null };
  }

  overview(bot: BotRecord) {
    const doc = this.list();
    return { enabled: doc.enabled, revision: doc.revision,
      outgoing: doc.routes.flatMap(r => {
        if (!doc.enabled || !r.enabled || r.from !== bot.id) return [];
        const target = this.bots.getBot(this.ws, r.to);
        return target?.status === "active" ? [{ botId: r.to, slug: target.slug, kinds: r.kinds,
          allowReply: r.allowReply && !isBlocked(doc, r.to, bot.id) }] : [];
      }) };
  }

  resolve(ref: string) {
    const bot = this.bots.getBot(this.ws, ref) ?? this.bots.listBots(this.ws).find(b => b.slug === ref);
    if (!bot || bot.status !== "active") throw new Error("bot_not_found");
    return bot;
  }

  private build(before: Settings, input: Edit, operator: boolean): Document {
    const original = indexed(before.routes);
    const next = input.action === "replace" ? new Map<string, Route>() : indexed(before.routes);
    const enabled = input.action === "replace" ? input.enabled ?? before.enabled : before.enabled;
    if (!operator && before.disabledBy === "operator") protectedRule();
    const owner = operator ? "operator" : "bot";
    for (const item of input.action === "replace" ? input.routes : [input]) {
      const from = this.resolve(item.from).id, to = this.resolve(item.to).id;
      const id = key({ from, to });
      if (from === to || (input.action === "replace" && next.has(id))) throw new Error("invalid_bot_request");
      const old = original.get(id);
      const active = "enabled" in item ? item.enabled : input.action === "allow";
      const kinds = "kinds" in item ? [...item.kinds].sort() : old?.kinds ?? ["info"] as Route["kinds"];
      const allowReply = active && "allowReply" in item && item.allowReply;
      const rule: Route = { from, to, enabled: active, kinds, allowReply,
        disabledBy: active ? null : !operator && old?.disabledBy === "operator" ? "operator" : owner,
        replyLocked: operator ? !allowReply : old?.replyLocked ?? false };
      next.set(id, rule);
    }
    if (!operator) {
      for (const old of before.routes) {
        const rule = next.get(key(old));
        if (old.disabledBy === "operator" && hash(rule ?? null) !== hash(old)) protectedRule();
        if (old.replyLocked && (!rule || rule.allowReply)) protectedRule();
      }
      for (const r of next.values()) {
        if (r.allowReply && isBlocked(before, r.to, r.from) && !original.get(key(r))?.allowReply) protectedRule();
      }
    }
    return { enabled, disabledBy: enabled ? null : owner, routes: [...next.values()] };
  }

  private once(actor: string, requestId: string, operation: unknown, apply: () => object) {
    const digest = hash(operation);
    return this.bots.transaction(() => {
      const old = this.db.prepare("SELECT * FROM bot_message_route_receipts WHERE workspace_id=? AND actor=? AND request_id=?")
        .get(this.ws, actor, requestId);
      if (old) {
        if (old.request_hash !== digest) throw new Error("bot_message_request_conflict");
        return JSON.parse(String(old.result));
      }
      const result = apply();
      this.db.prepare("INSERT INTO bot_message_route_receipts VALUES(?,?,?,?,?)")
        .run(this.ws, actor, requestId, digest, JSON.stringify(result));
      return result;
    });
  }

  update(raw: unknown, bot?: BotRecord, operatorId = "operator") {
    const document = !bot && raw && typeof raw === "object" && !("action" in raw);
    const parsed = routeEdit.safeParse(document ? { ...raw, action: "replace" } : raw);
    if (!parsed.success) throw new Error("invalid_bot_request");
    const input = parsed.data;
    const apply = () => {
      const current = bot ? this.resolve(bot.id) : null;
      const origin = current ? messageOrigin(this.db, this.bots, current) : null;
      if (bot && (!current || current.pausedAt || current.homeConversationId !== bot.homeConversationId ||
          (!input.dryRun && !origin?.human))) throw new Error("bot_caller_forbidden");
      const before = this.list();
      if (before.revision !== input.expectedRevision) conflict();
      const after = this.build(before, input, !bot);
      const previous = indexed(before.routes), next = indexed(after.routes);
      const diff = { enabled: after.enabled, added: after.routes.filter(r => !previous.has(key(r))),
        changed: after.routes.filter(r => previous.has(key(r)) && hash(previous.get(key(r))) !== hash(r)),
        removed: before.routes.filter(r => !next.has(key(r))) };
      if (input.dryRun) return { revision: before.revision, diff };
      if (!bot) return this.commit(before, after, { type: "operator", authorization: operatorId }, input.requestId);
      if (!current || !origin) throw new Error("bot_caller_forbidden");
      const proposalId = randomUUID(), expiresAt = Date.now() + 15 * 60_000;
      this.db.prepare(`INSERT INTO bot_message_proposals VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`)
        .run(proposalId, this.ws, bot.id, current.revision, current.homeConversationId, origin.inputId,
          origin.turnId, before.revision, input.requestId, JSON.stringify(after), expiresAt);
      return { proposalId, revision: before.revision, diff, expiresAt };
    };
    return input.dryRun ? this.bots.transaction(apply) : this.once(bot?.id ?? operatorId, input.requestId, input, apply);
  }

  changes() {
    const changes = this.db.prepare(`SELECT id AS changeId,previous_revision AS previousRevision,new_revision AS newRevision,
      actor_type AS actorType,actor_bot_id AS actorBotId,operator_authorization_id AS operatorAuthorizationId,
      source_turn_id AS sourceTurnId,request_id AS requestId,before_json,after_json,created_at AS createdAt
      FROM bot_message_route_changes WHERE workspace_id=? ORDER BY new_revision DESC`).all(this.ws)
      .map(({ before_json, after_json, ...row }) => ({ ...row, changeId: String(row.changeId), before: JSON.parse(String(before_json)), after: JSON.parse(String(after_json)) }));
    const proposals = this.db.prepare(`SELECT * FROM bot_message_proposals WHERE workspace_id=? AND approved_change_id IS NULL
      AND expires_at>?`).all(this.ws, Date.now()).filter(p => this.valid(p)).map(p => ({
        proposalId: p.id, botId: p.bot_id, expectedRevision: p.expected_revision,
        after: JSON.parse(String(p.document)), expiresAt: p.expires_at
      }));
    return { changes, proposals };
  }

  private valid(p: Record<string, unknown>) {
    const bot = this.bots.getBot(this.ws, String(p.bot_id));
    if (!bot || bot.revision !== p.bot_revision || bot.homeConversationId !== p.home_id ||
        Number(p.expires_at) <= Date.now() || p.approved_change_id || this.list().revision !== p.expected_revision) return false;
    const origin = messageOrigin(this.db, this.bots, bot);
    return origin?.human && origin.inputId === p.input_id && origin.turnId === p.turn_id;
  }

  confirm(action: "approve" | "revert", id: string, input: Confirmation, operatorId: string) {
    return this.once(operatorId, input.requestId, [action, id, input], () => {
      const before = this.list();
      if (before.revision !== input.expectedRevision) conflict();
      if (action === "revert") {
        const change = this.db.prepare("SELECT * FROM bot_message_route_changes WHERE workspace_id=? AND id=?").get(this.ws, id);
        if (!change || change.new_revision !== before.revision || change.actor_type === "delete") return conflict();
        return this.commit(before, JSON.parse(String(change.before_json)), { type: "operator", authorization: operatorId }, input.requestId);
      }
      const proposal = this.db.prepare("SELECT * FROM bot_message_proposals WHERE workspace_id=? AND id=?").get(this.ws, id);
      if (!proposal || !this.valid(proposal)) return conflict();
      const result = this.commit(before, JSON.parse(String(proposal.document)), { type: "bot", botId: String(proposal.bot_id),
        turnId: String(proposal.turn_id), authorization: operatorId + ":" + id }, String(proposal.request_id));
      this.db.prepare("UPDATE bot_message_proposals SET approved_change_id=? WHERE id=?").run(result.changeId, id);
      return result;
    });
  }

  removeBot(botId: string) {
    const before = this.list();
    this.commit(before, { ...before, routes: before.routes.filter(r => r.from !== botId && r.to !== botId) },
      { type: "delete", botId }, randomUUID());
  }

  private commit(before: Settings, after: Document, actor: Actor, requestId: string) {
    const revision = before.revision + 1, now = new Date().toISOString(), changeId = randomUUID();
    this.db.prepare("INSERT OR REPLACE INTO bot_messaging_settings VALUES(?,?,?,?,?,?)")
      .run(this.ws, revision, Number(after.enabled), after.disabledBy, JSON.stringify({ type: actor.type, botId: actor.botId }), now);
    this.db.prepare("DELETE FROM bot_message_routes WHERE workspace_id=?").run(this.ws);
    for (const r of after.routes) {
      this.resolve(r.from);
      this.resolve(r.to);
      this.db.prepare("INSERT INTO bot_message_routes VALUES(?,?,?,?,?,?,?)")
        .run(this.ws, r.from, r.to, JSON.stringify(r.kinds), Number(r.allowReply), Number(r.replyLocked), r.disabledBy);
    }
    const settings = this.list();
    this.db.prepare("INSERT INTO bot_message_route_changes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(changeId, this.ws, before.revision, revision, actor.type, actor.botId ?? null, actor.authorization ?? null,
        actor.turnId ?? null, requestId, JSON.stringify(before), JSON.stringify(settings), now);
    this.onChange();
    return { changeId, ...settings };
  }
}
