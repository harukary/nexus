import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { createNexusGoalService } from "../../../goals/service.js";
import { getRequestActor, isMobileGoalActionAllowed } from "../device-auth.js";

const nexusGoalActionSchema = z.object({
  action: z.enum(["show", "start", "pause", "resume", "complete", "block", "cancel", "tasks"]),
  conversationId: z.string().min(1),
  objective: z.string().trim().min(1).optional(),
  reason: z.string().trim().min(1).optional(),
  minUsageRemainingPercent: z.number().int().min(0).max(100).nullable().optional()
}).strict();

const nexusAgentGoalActionSchema = z.object({
  action: z.enum(["get", "create", "update"]),
  conversationId: z.string().min(1).optional(),
  parentTaskId:z.string().uuid().optional(),
  goalId: z.string().trim().min(1).optional(),
  objective: z.string().trim().min(1).optional(),
  status: z.enum(["complete", "blocked"]).optional(),
  reason: z.string().trim().min(1).optional(),
  minUsageRemainingPercent: z.number().int().min(0).max(100).nullable().optional()
}).strict().refine((value) => value.action !== "create" || Boolean(value.conversationId), {
  message: "conversationId is required for agent goal creation",
  path: ["conversationId"]
}).refine((value) => value.action !== "create" || !value.goalId, {
  message: "goalId is not accepted for agent goal creation",
  path: ["goalId"]
}).refine((value) => Boolean(value.conversationId) || Boolean(value.goalId), {
  message: "conversationId or goalId is required",
  path: ["goalId"]
});

/**
 * Validate goal transport inputs, then delegate domain operations to the goal service.
 * All clients use the same Goal service.
 */
export function registerGoalRoutes(
  app: FastifyInstance,
  actions: ReturnType<typeof createNexusGoalService>
): void {
  const { performNexusGoalAction, performNexusAgentGoalAction } = actions;
    app.post("/api/goals/current", async (request, reply) => {
      const parsed = nexusGoalActionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues });
      }
      const actor = getRequestActor(request);
      if (actor?.kind === "device" && !isMobileGoalActionAllowed(parsed.data.action)) {
        return reply.code(403).send({ error: "device_goal_action_forbidden" });
      }
      const result = await performNexusGoalAction({
        action: parsed.data.action,
        conversationId: parsed.data.conversationId,
        ...(parsed.data.objective ? { objective: parsed.data.objective } : {}),
        ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        ...(parsed.data.minUsageRemainingPercent !== undefined
          ? { minUsageRemainingPercent: parsed.data.minUsageRemainingPercent }
          : {})
      });
      return reply.code(result.statusCode).send(result.body);
    });

    app.post("/api/goals/agent", async (request, reply) => {
      const parsed = nexusAgentGoalActionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues });
      }
      const result = await performNexusAgentGoalAction({
        action: parsed.data.action,
        ...(parsed.data.conversationId ? { conversationId: parsed.data.conversationId } : {}),
        ...(parsed.data.parentTaskId?{parentTaskId:parsed.data.parentTaskId}:{}),
        ...(parsed.data.goalId ? { goalId: parsed.data.goalId } : {}),
        ...(parsed.data.objective ? { objective: parsed.data.objective } : {}),
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
        ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        ...(parsed.data.minUsageRemainingPercent !== undefined
          ? { minUsageRemainingPercent: parsed.data.minUsageRemainingPercent }
          : {})
      });
      return reply.code(result.statusCode).send(result.body);
    });

}
