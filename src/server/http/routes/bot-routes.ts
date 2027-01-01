import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { BotAgentService, BotAutomationInput } from "../../../bots/agent-service.js";
import { botHomeToolProfileSchema, botToolNameSchema, normalizeBotHomeToolProfile } from "../../../bots/home-tool-profile.js";
import type { BotService } from "../../../bots/service.js";
import type { BotHomeContents, BotRecord } from "../../../bots/types.js";
import { WorkTargetError } from "../../../projects/worktrees.js";
import { cronScheduleSchema, effortSchema } from "../../../runtime/automation-contract.js";
import { sendJsonWithWeakETag } from "../etag.js";

const params = z.object({ id: z.string().min(1).max(128) });
const patchSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(80).optional(),
  icon: z.string().trim().min(1).max(64).nullable().optional(),
  projectIds: z.array(z.string().min(1).max(128)).max(100).nullable().optional(),
  homeToolProfile: botHomeToolProfileSchema.nullable().optional(),
  paused: z.boolean().optional(),
  agentsMd: z.string().max(65_536).optional(),
  memoryMd: z.string().max(8192).optional()
}).strict();

const STATUS: Record<string, number> = {
  invalid_bot_message: 400, bot_message_request_conflict: 409,
  bot_message_hop_limit: 409, bot_message_reply_closed: 409, bot_recipient_unavailable: 409,
  bot_message_rate_limited: 429, bot_message_too_large: 413,
  bot_not_found: 404, project_not_found: 404, bot_file_too_large: 413,
  bot_revision_conflict: 409, bot_home_busy: 409, bot_home_unavailable: 409,
  memory_undo_conflict: 409, memory_undo_unavailable: 404,
  conversation_has_pending_work: 409, conversation_has_linked_schedule: 409,
  backend_unavailable: 400, backend_models_unavailable: 503, invalid_ai_model: 400, invalid_reasoning_effort: 400,
  invalid_bot_request: 400, invalid_bot_slug: 400,
  bot_caller_forbidden: 403, bot_project_not_allowed: 403, bot_leader_undeletable: 409,
  bot_thread_not_found: 404, bot_automation_not_found: 404, bot_message_not_found: 404, bot_ask_not_found: 404,
  bot_deleted: 409, bot_slug_conflict: 409, bot_limit_reached: 409, bot_paused: 409, bot_ask_closed: 409,
  bot_topic_waiting: 409, bot_topic_dismissed: 409, bot_topic_required: 400,
  bot_thread_busy: 409, bot_concurrency_limit: 429,
  bot_thread_repeated_failure: 409, bot_approval_declined: 409,
  client_request_id_conflict: 409, conversation_archived: 409, conversation_recovery_required: 409,
  conversation_execution_closed: 409, conversation_attr_revision_conflict: 409, host_maintenance_in_progress: 503,
  bot_automation_interval_too_short: 400, bot_automation_invalid: 400, bot_automation_invalid_action: 400,
  scheduled_time_must_be_future: 400, bot_automation_limit: 409, bot_automation_operator_paused: 409,
  bot_automation_running: 409, automation_unavailable: 503, bot_automation_decision_requires_watch: 400,
  bot_notify_retired: 410
};

/** What the agent should do instead of retrying. */
const HINTS: Record<string, string> = {
  bot_notify_retired: "`nexus bot notify` was retired. Write the report as your reply in this chat; when nothing needs reporting reply with exactly <no_reply/>. Use `nexus bot ask` for decisions.",
  bot_thread_repeated_failure: "The last two turns of this thread failed. Do not retry; use `nexus bot ask` to consult the operator.",
  bot_approval_declined: "The operator declined an approval in the latest turn you started. Do not repeat that operation; use `nexus bot ask`.",
  bot_paused: "This Bot is paused. Wait for the operator to resume it.",
  bot_concurrency_limit: "Too many Bot work threads are running. Wait for one to finish.",
  bot_automation_interval_too_short: "Bot Automations run at most every 30 minutes (--every 1800 or more).",
  bot_automation_operator_paused: "The operator paused this Automation. Do not recreate or resume it; wait for the operator or use `nexus bot ask`.",
  bot_automation_decision_requires_watch: "The Decision filter judges a change found by --watch. Add --watch or drop --decision.",
  bot_topic_waiting: "A question about this topic is still waiting. Wait for the person, or withdraw it first.",
  bot_topic_dismissed: "The person closed this topic within the last 7 days. Do not raise it again unless they bring it up.",
  bot_topic_required: "Pass a stable --topic-key, or --thread-id for one of your work threads."
};

const id = z.string().min(1).max(128);
const requestId = z.string().trim().min(1).max(128);
const caller = { conversationId: id };
const historySchema = z.object({
  ...caller, query: z.string().trim().min(1).max(200).optional(), before: z.number().int().positive().optional(),
  messageId: z.number().int().positive().optional(), limit: z.number().int().min(1).max(50).optional()
}).strict().refine(body => [body.query, body.before, body.messageId].filter(value => value !== undefined).length <= 1, "one selector");
const createSchema = z.object({
  ...caller, requestId, name: z.string().trim().min(1).max(80), slug: z.string().trim().min(1).max(64),
  projectIds: z.array(id).max(100).nullable().default(null), agentsMd: z.string().max(65_536).optional()
}).strict();
const dispatchSchema = z.object({
  ...caller, requestId, threadId: id.optional(), projectId: id.optional(), title: z.string().trim().min(1).max(200).optional(),
  prompt: z.string().trim().min(1).max(100_000), backend: z.enum(["codex", "claude", "opencode", "antigravity"]).optional(),
  model: z.string().trim().min(1).max(200).optional(), reasoningEffort: effortSchema.optional()
}).strict().refine(body => body.threadId
  ? !body.projectId && !body.title && !body.backend && !body.model && body.reasoningEffort === undefined
  : !!(body.projectId && body.title && body.backend && body.model),
"Use threadId alone for existing work, or projectId, title, backend and model for new work");
const organizeSchema = z.object({
  ...caller, threadId: id, rename: z.string().trim().min(1).max(200).optional(),
  archive: z.literal(true).optional(), resume: z.literal(true).optional()
}).strict().refine(body => [body.rename, body.archive, body.resume].filter(value => value !== undefined).length === 1, "one operation");
const automationSchema = z.discriminatedUnion("action", [
  z.object({ ...caller, action: z.literal("list") }).strict(),
  z.object({
    ...caller, action: z.literal("create"), name: z.string().trim().min(1).max(200),
    schedule: cronScheduleSchema, prompt: z.string().trim().min(1).max(100_000),
    deleteAfterRun: z.boolean().optional(), watch: z.string().trim().min(1).max(4000).optional(),
    decision: z.string().trim().min(1).max(4000).optional(),
    revisitAtMs: z.number().int().positive().optional()
  }).strict(),
  z.object({
    ...caller, action: z.literal("update"), automationId: id,
    name: z.string().trim().min(1).max(200).optional(),
    schedule: cronScheduleSchema.optional(),
    prompt: z.string().trim().min(1).max(100_000).optional(),
    deleteAfterRun: z.boolean().optional(),
    revisitAtMs: z.number().int().positive().nullable().optional()
  }).strict(),
  z.object({ ...caller, action: z.literal("pause"), automationId: id }).strict(),
  z.object({ ...caller, action: z.literal("resume"), automationId: id }).strict(),
  z.object({ ...caller, action: z.literal("delete"), automationId: id }).strict()
]).refine(body => body.action !== "update" || body.name !== undefined || body.schedule !== undefined || body.prompt !== undefined || body.deleteAfterRun !== undefined || body.revisitAtMs !== undefined, "at least one field to update");
const topic = { threadId: id.optional(), topicKey: z.string().trim().min(1).max(128).optional() };
const askSchema = z.object({
  // Short enough for the card above the composer. Details belong in the chat.
  ...caller, ...topic, text: z.string().trim().min(1).max(200), options: z.array(z.string().trim().min(1).max(60)).min(1).max(10),
  scope: z.enum(["once", "rule_candidate"]).default("once")
}).strict();
const withdrawSchema = z.object({ ...caller, askId: id }).strict();
const profileSchema = z.object({ ...caller, target: z.string().trim().min(1).max(128).optional(), name: z.string().trim().min(1).max(80), icon: z.string().trim().min(1).max(64).optional() }).strict();
const askParams = z.object({ id, askId: id });
const seenSchema = z.object({ passive: z.boolean().optional() }).strict();
const preferencesSchema = z.object({ pinned: z.boolean().optional(), muted: z.boolean().optional() }).strict()
  .refine(body => body.pinned !== undefined || body.muted !== undefined, "pinned or muted");
const answerSchema = z.object({ answer: z.string().trim().min(1).max(4000) }).strict();
const needsYouQuery = z.object({ botId: z.string().min(1).max(128).optional() }).strict();

/** Drops keys that were not supplied. */
const defined = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkTargetError) return reply.code(error.statusCode).send({ error: error.code });
  const message = error instanceof Error ? error.message : "";
  const code = STATUS[message];
  if (!code) throw error;
  return reply.code(code).send({ error: message, ...(HINTS[message] ? { message: HINTS[message] } : {}) });
}

export function registerBotRoutes(secured: FastifyInstance, deps: {
  service: BotService; agent: BotAgentService;
  notifyChanged: () => void; kickWakes: () => void;
  /** Whether this Host is running scheduled Automations now. */
  cronEnabled?: () => boolean;
  /** Absent in route-only callers without backends. */
  describeHome?: (botId: string) => Promise<BotHomeContents>;
}): void {
  const respond = async (reply: FastifyReply, operation: () => unknown, changed = true) => {
    try {
      const result = await operation();
      if (changed) deps.notifyChanged();
      return result;
    } catch (error) { return sendError(reply, error); }
  };
  /** `nexus bot` endpoints: the owning Bot comes only from the caller Home. */
  const agentRoute = <T extends z.ZodType<{ conversationId: string }>>(
    path: string, schema: T, operation: (bot: BotRecord, body: z.output<T>) => unknown, changed = true
  ) => {
    secured.post(path, async (request, reply) => {
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
      return respond(reply, () => operation(deps.agent.resolveCaller(parsed.data.conversationId), parsed.data), changed);
    });
  };

  const envelope = z.object(caller).passthrough();
  for (const command of ["send", "reply"]) {
    agentRoute("/api/bots/agent/" + command, envelope, (bot, { conversationId: _id, ...body }) => {
      const result = deps.agent.messaging.send(bot, body, command === "reply");
      if (!result.replayed) deps.kickWakes();
      return result;
    });
  }
  agentRoute("/api/bots/agent/message-status", z.object({ ...caller, messageId: id }).strict(),
    (bot, body) => deps.agent.messaging.status(bot, body.messageId), false);

  agentRoute("/api/bots/agent/create", createSchema, (bot, { conversationId: _caller, ...body }) =>
    ({ bot: deps.agent.create(bot, defined(body)) }));
  agentRoute("/api/bots/agent/overview", z.object(caller).strict(), bot => deps.agent.overviewWithLimits(bot), false);
  agentRoute("/api/bots/agent/history", historySchema, (bot, { conversationId: _caller, ...body }) =>
    deps.agent.history(bot, defined(body)), false);
  agentRoute("/api/bots/agent/dispatch", dispatchSchema, (bot, { conversationId: _caller, ...body }) =>
    deps.agent.dispatch(bot, defined(body)));
  agentRoute("/api/bots/agent/organize", organizeSchema, (bot, { conversationId: _caller, ...body }) =>
    deps.agent.organize(bot, defined(body)));
  agentRoute("/api/bots/agent/automation", automationSchema, (bot, { conversationId: _caller, ...body }) =>
    deps.agent.automation(bot, defined(body) as BotAutomationInput));
  // Kept so that a Home still following the old instructions learns what replaced it.
  agentRoute("/api/bots/agent/notify", envelope, () => { throw new Error("bot_notify_retired"); }, false);
  agentRoute("/api/bots/agent/ask", askSchema, (bot, { conversationId: _caller, ...body }) => deps.agent.ask(bot, defined(body)));
  agentRoute("/api/bots/agent/ask-withdraw", withdrawSchema, (bot, body) => deps.agent.withdraw(bot, body.askId));
  agentRoute("/api/bots/agent/profile", profileSchema, (bot, { conversationId: _caller, ...body }) =>
    deps.agent.profile(bot, defined(body)));

  secured.post("/api/bots/:id/pause", async (request, reply) => {
    const { id } = params.parse(request.params);
    return respond(reply, () => ({ bot: deps.service.publicBot(deps.service.setPaused(id, true)) }));
  });
  secured.post("/api/bots/:id/resume", async (request, reply) => {
    const { id } = params.parse(request.params);
    return respond(reply, () => {
      const bot = deps.service.publicBot(deps.service.setPaused(id, false));
      deps.kickWakes();
      return { bot };
    });
  });
  secured.post("/api/bots/:id/stop-all", async (request, reply) => {
    const { id } = params.parse(request.params);
    return respond(reply, () => deps.service.stopAll(id));
  });
  secured.delete("/api/bots/:id", async (request, reply) => {
    const { id } = params.parse(request.params);
    return respond(reply, () => deps.service.deleteBot(id));
  });
  secured.post("/api/bots/:id/asks/:askId/answer", async (request, reply) => {
    const { id, askId } = askParams.parse(request.params);
    const parsed = answerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    return respond(reply, () => {
      const ask = deps.service.answerAsk(id, askId, parsed.data.answer);
      deps.kickWakes();
      return { ask: { id: ask.id, state: ask.state, answeredAt: ask.answeredAt, deliveredToHomeAt: ask.deliveredToHomeAt } };
    });
  });

  secured.post("/api/bots/:id/asks/:askId/dismiss", async (request, reply) => {
    const { id, askId } = askParams.parse(request.params);
    return respond(reply, () => {
      const ask = deps.service.dismissNotice(id, askId);
      return { ask: { id: ask.id, state: ask.state } };
    });
  });

  secured.post("/api/bots/:id/seen", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = seenSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    try {
      return { seen: true, ...deps.service.markSeen(id, parsed.data.passive) };
    } catch (error) { return sendError(reply, error); }
  });
  secured.post("/api/bots/:id/preferences", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = preferencesSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    return respond(reply, () => ({ bot: deps.service.publicBot(deps.service.setPreferences(id, defined(parsed.data))) }));
  });

  secured.get("/api/bots", async (_request, reply) => {
    try { return { bots: deps.service.list() }; } catch (error) { return sendError(reply, error); }
  });
  secured.get("/api/bots/needs-you", async (request, reply) => {
    const parsed = needsYouQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    try { return deps.service.needsYou(parsed.data.botId); } catch (error) { return sendError(reply, error); }
  });
  secured.post("/api/bots/:id/memory/undo", async (request, reply) => {
    const { id } = params.parse(request.params);
    return respond(reply, async () => {
      await deps.service.undoMemory(id);
      return { undone: true };
    });
  });
  secured.get("/api/bots/:id", async (request, reply) => {
    const { id } = params.parse(request.params);
    try { return sendJsonWithWeakETag(request, reply, { ...deps.service.detail(id), ...(deps.cronEnabled ? { cronEnabled: deps.cronEnabled() } : {}) }); } catch (error) { return sendError(reply, error); }
  });
  const { describeHome } = deps;
  if (describeHome) secured.get("/api/bots/:id/home-contents", async (request, reply) => {
    const { id } = params.parse(request.params);
    reply.header("Cache-Control", "private, no-store");
    try { return await describeHome(id); } catch (error) { return sendError(reply, error); }
  });
  secured.patch("/api/bots/:id/home-contents", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = z.object({
      expectedRevision: z.number().int().positive(),
      kind: z.enum(["skill", "mcp"]),
      name: botToolNameSchema,
      enabled: z.boolean()
    }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_bot_request" });
    try {
      const bot = await deps.service.setHomeItem(id, parsed.data);
      deps.notifyChanged();
      return { bot: deps.service.publicBot(bot) };
    } catch (error) { return sendError(reply, error); }
  });
  secured.get("/api/bots/:id/work-threads", async (request, reply) => {
    const { id } = params.parse(request.params);
    try { return sendJsonWithWeakETag(request, reply, { threads: deps.service.workThreadStates(id) }); } catch (error) { return sendError(reply, error); }
  });
  secured.post("/api/bots/:id/reset-home", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = z.object({ expectedHomeConversationId: z.string().min(1).max(128).optional() })
      .strict().safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_bot_request" });
    try {
      const home = await deps.service.resetBotHome(id, parsed.data.expectedHomeConversationId);
      deps.notifyChanged();
      return { homeConversationId: home.conversationId };
    } catch (error) { return sendError(reply, error); }
  });
  secured.patch("/api/bots/:id", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = patchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    const body = parsed.data;
    try {
      const bot = await deps.service.update(id, {
        ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.icon !== undefined ? { icon: body.icon } : {}),
        ...(body.projectIds !== undefined ? { projectIds: body.projectIds } : {}),
        ...(body.homeToolProfile !== undefined
          ? { homeToolProfile: body.homeToolProfile === null ? null : normalizeBotHomeToolProfile(body.homeToolProfile) }
          : {}),
        ...(body.paused !== undefined ? { paused: body.paused } : {}),
        ...(body.agentsMd !== undefined ? { agentsMd: body.agentsMd } : {}),
        ...(body.memoryMd !== undefined ? { memoryMd: body.memoryMd } : {})
      });
      deps.notifyChanged();
      return { bot: deps.service.publicBot(bot) };
    } catch (error) { return sendError(reply, error); }
  });
}
