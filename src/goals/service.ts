import { randomUUID } from "node:crypto";
import type { BackendKind } from "../backends/contract.js";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../config/workspace.js";
import type { SqliteStore } from "../storage/sqlite.js";
import type { NexusGoalEntry, TaskEntry } from "../storage/types.js";
import {
  NEXUS_GOAL_OBJECTIVE_MAX_LENGTH,
  buildGoalObjectiveTooLongMessage,
  truncateVisibleText
} from "./contract.js";

export type GoalContinuationKickResult =
    | { started: true; threadId: string; turnId: string; backend: BackendKind }
    | { started: false; reason: "busy" | "unsupported" | "incomplete_session" | "usage_limit" | "recovery_required" | "permission_blocked" | "continuation_limit" | "error"; backend: BackendKind; threadId?: string; message?: string };

/**
 * Owns goal state transitions for both user and agent actions.
 * Transport-specific routing and continuation execution remain injected.
 */
export function createNexusGoalService(deps: {
  store: SqliteStore;
  resolveBackendForConversation: (input: {
    conversationId: string;
    requestedBackend?: BackendKind;

  }) => BackendKind;

  resolveBackendKind: (input?: {
    conversationId?: string;

    backend?: BackendKind;
  }) => BackendKind;
  sendPendingGoalContinuation: (goal: NexusGoalEntry) => Promise<GoalContinuationKickResult | null>;
  maybeSendGoalTaskContinuation: (task: TaskEntry) => Promise<boolean>;
}) {
  const {
    resolveBackendForConversation,

    resolveBackendKind,
    sendPendingGoalContinuation,
    maybeSendGoalTaskContinuation
  } = deps;

  const formatNexusGoal = (goal: NexusGoalEntry): string => {
    const lines = [
      `Goal: ${truncateVisibleText(goal.objective, 1_200, "objective")}`,
      `status: ${goal.status}`
    ];
    lines.push(
      typeof goal.minUsageRemainingPercent === "number"
        ? `minimum usage remaining: ${goal.minUsageRemainingPercent}%`
        : "minimum usage remaining: none"
    );
    if (goal.blockedReason) {
      const reasonLabel = goal.status === "usage_limited" ? "usage_limit_reason" : "blocked_reason";
      lines.push(`${reasonLabel}: ${truncateVisibleText(goal.blockedReason, 400, reasonLabel)}`);
    }
    return lines.join("\n");
  };
  const rejectOversizedGoalObjective = (objective: string, conversationId: string) => ({
    statusCode: 200,
    body: {
      status: "rejected",
      error: "goal_objective_too_long",
      conversationId,
      actualLength: objective.length,
      maxLength: NEXUS_GOAL_OBJECTIVE_MAX_LENGTH,
      message: buildGoalObjectiveTooLongMessage(objective.length)
    }
  });

  const goalContinuationResultLine = (result: GoalContinuationKickResult): string => {
    if (result.started) {
      return `continuation: started (${result.backend} ${result.threadId}/${result.turnId})`;
    }
    const suffix = result.message ? `: ${result.message}` : "";
    return `continuation: deferred (${result.reason}${suffix})`;
  };

  const performNexusGoalAction = async (input: {
    action: "show" | "start" | "pause" | "resume" | "complete" | "block" | "cancel" | "tasks";
    conversationId: string;
    objective?: string;
    reason?: string;
    minUsageRemainingPercent?: number | null;
  }): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
    const current = deps.store.getCurrentNexusGoal({
      workspaceId: WORKSPACE_ID,
      conversationId: input.conversationId
    });
    if (input.action === "show") {
      return {
        statusCode: 200,
        body: {
          status: "ok",
          conversationId: input.conversationId,
          message: current ? formatNexusGoal(current) : "No Nexus goal is set for this conversation."
        }
      };
    }
    if (input.action === "tasks") {
      if (!current) {
        return {
          statusCode: 200,
          body: {
            status: "noop",
            conversationId: input.conversationId,
            message: "No Nexus goal is set for this conversation."
          }
        };
      }
      const attachments = deps.store.listNexusGoalTaskAttachments({ goalId: current.id, limit: 50 });
      const lines = [`Goal tasks: ${current.objective}`, `status: ${current.status}`];
      if (attachments.length === 0) {
        lines.push("attached tasks: none");
      } else {
        for (const attachment of attachments) {
          const task = deps.store.getTask(attachment.taskId);
          lines.push(
            `- ${attachment.taskId}: ${task?.status ?? "missing"}${attachment.resumeSentAt ? " resume_sent" : ""}${attachment.role ? ` role=${attachment.role}` : ""}`
          );
        }
      }
      return {
        statusCode: 200,
        body: {
          status: "ok",
          conversationId: input.conversationId,
          message: lines.join("\n")
        }
      };
    }
    if (input.action === "start") {
      const targetError = deps.store.conversations.workTargetError(WORKSPACE_ID, input.conversationId);
      if (targetError) return {statusCode:targetError === "conversation_not_found" ? 404 : 409, body:{error:targetError}};
      const objective = input.objective?.trim() ?? "";
      if (!objective) {
        return { statusCode: 400, body: { error: "goal_objective_required" } };
      }
      if (current) {
        return {
          statusCode: 409,
          body: {
            status: "rejected",
            conversationId: input.conversationId,
            message: "This conversation already has an unfinished Nexus goal. Complete or cancel it first."
          }
        };
      }
      if (objective.length > NEXUS_GOAL_OBJECTIVE_MAX_LENGTH) {
        return rejectOversizedGoalObjective(objective, input.conversationId);
      }
      if (input.minUsageRemainingPercent !== undefined && input.minUsageRemainingPercent !== null) {
        const backend = resolveBackendForConversation({
          conversationId: input.conversationId,

        });
        if (backend !== "codex" && backend !== "antigravity") {
          return {
            statusCode: 400,
            body: { error: "goal_usage_threshold_unsupported", message: "minimum usage remaining is supported for Codex and Antigravity" }
          };
        }
      }
      const goal = deps.store.createNexusGoal({
        id: randomUUID(),
        workspaceId: WORKSPACE_ID,
        conversationId: input.conversationId,
        objective,
        createdBy: "user",
        ...(input.minUsageRemainingPercent !== undefined
          ? { minUsageRemainingPercent: input.minUsageRemainingPercent }
          : {})
      });
      const requestedGoal = deps.store.markNexusGoalContinuationRequested({
        id: goal.id,
        reason: "goal_started"
      }) ?? goal;
      const kick = await sendPendingGoalContinuation(requestedGoal);
      const displayedGoal = deps.store.getNexusGoalById(goal.id) ?? requestedGoal;
      return {
        statusCode: 200,
        body: {
          status: "applied",
          conversationId: input.conversationId,
          message: [formatNexusGoal(displayedGoal), ...(kick ? [goalContinuationResultLine(kick)] : [])].join("\n")
        }
      };
    }
    if (!current) {
      return {
        statusCode: 409,
        body: {
          status: "rejected",
          conversationId: input.conversationId,
          message: "This conversation has no unfinished Nexus goal."
        }
      };
    }
    if (input.action === "pause") {
      const goal = deps.store.updateNexusGoalStatus({ id: current.id, status: "paused" }) ?? current;
      return {
        statusCode: 200,
        body: { status: "applied", conversationId: input.conversationId, message: formatNexusGoal(goal) }
      };
    }
    if (input.action === "resume") {
      const targetError = deps.store.conversations.workTargetError(WORKSPACE_ID, input.conversationId);
      if (targetError) return {statusCode:targetError === "conversation_not_found" ? 404 : 409, body:{error:targetError}};
      deps.store.setNexusGoalUsageBoundary({ id: current.id, resetAt: null, limitId: null });
      const remaining = deps.store.countUnfinishedNexusGoalTasks({ goalId: current.id, goalGeneration: current.generation });
      const goal = deps.store.updateNexusGoalStatus({
        id: current.id,
        status: remaining > 0 ? "waiting" : "active",
        resetIdleBudget:true
      }) ?? current;
      const pending = deps.store.getOldestUnsentTerminalNexusGoalTask({ goalId: goal.id });
      let kick: GoalContinuationKickResult | null = null;
      if (pending) {
        const task = deps.store.getTask(pending.taskId);
        if (task) {
          await maybeSendGoalTaskContinuation(task);
          const refreshed = deps.store.getNexusGoalTaskAttachment(task.id);
          if (!refreshed?.resumeSentAt) {
            kick = {
              started: false,
              reason: "busy",
              backend: resolveBackendKind({ conversationId: input.conversationId }),
              message: "terminal task continuation remains pending"
            };
          }
        }
      } else if (remaining === 0) {
        const requestedGoal = deps.store.markNexusGoalContinuationRequested({
          id: goal.id,
          reason: "goal_resumed"
        }) ?? goal;
        kick = await sendPendingGoalContinuation(requestedGoal);
      }
      return {
        statusCode: 200,
        body: {
          status: "applied",
          conversationId: input.conversationId,
          message: [formatNexusGoal(deps.store.getNexusGoalById(goal.id) ?? goal), ...(kick ? [goalContinuationResultLine(kick)] : [])].join("\n")
        }
      };
    }
    if (input.action === "complete") {
      const goal = deps.store.updateNexusGoalStatus({ id: current.id, status: "complete" }) ?? current;
      return {
        statusCode: 200,
        body: { status: "applied", conversationId: input.conversationId, message: formatNexusGoal(goal) }
      };
    }
    if (input.action === "cancel") {
      const goal = deps.store.updateNexusGoalStatus({ id: current.id, status: "cancelled" }) ?? current;
      return {
        statusCode: 200,
        body: { status: "applied", conversationId: input.conversationId, message: formatNexusGoal(goal) }
      };
    }
    const reason = input.reason?.trim() ?? "";
    if (!reason) {
      return { statusCode: 400, body: { error: "goal_block_reason_required" } };
    }
    const goal = deps.store.updateNexusGoalStatus({ id: current.id, status: "blocked", blockedReason: reason }) ?? current;
    return {
      statusCode: 200,
      body: { status: "applied", conversationId: input.conversationId, message: formatNexusGoal(goal) }
    };
  };
  const performNexusAgentGoalAction = async (input: {
    action: "get" | "create" | "update";
    conversationId?: string;
    parentTaskId?:string;
    goalId?: string;
    objective?: string;
    status?: "complete" | "blocked";
    reason?: string;
    minUsageRemainingPercent?: number | null;
  }): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
    const resolveAgentGoal = (): NexusGoalEntry | null => {
      if (input.goalId) {
        const goal = deps.store.getNexusGoalById(input.goalId);
        if (goal && input.conversationId && goal.conversationId !== input.conversationId) {
          throw new Error("goal_id_conversation_mismatch");
        }
        return goal;
      }
      if (!input.conversationId) {
        return null;
      }
      return deps.store.getCurrentNexusGoal({
        workspaceId: WORKSPACE_ID,
        conversationId: input.conversationId
      });
    };
    let current: NexusGoalEntry | null;
    try {
      current = resolveAgentGoal();
    } catch (error) {
      if (error instanceof Error && error.message === "goal_id_conversation_mismatch") {
        return {
          statusCode: 409,
          body: {
            status: "rejected",
            message: "goal_id does not belong to the supplied conversationId"
          }
        };
      }
      throw error;
    }
    if (input.action === "get") {
      return {
        statusCode: 200,
        body: {
          status: "ok",
          ...(current ? { conversationId: current.conversationId } : input.conversationId ? { conversationId: input.conversationId } : {}),
          goal: current,
          message: current ? formatNexusGoal(current) : "No Nexus goal is set for this conversation."
        }
      };
    }
    if (input.action === "create") {
      const objective = input.objective?.trim() ?? "";
      if (!objective) {
        return { statusCode: 400, body: { error: "goal_objective_required" } };
      }
      if (!input.conversationId) {
        return { statusCode: 400, body: { error: "conversation_id_required" } };
      }
      const targetError = deps.store.conversations.workTargetError(WORKSPACE_ID, input.conversationId);
      if (targetError) return {statusCode:targetError === "conversation_not_found" ? 404 : 409, body:{error:targetError}};
      if (current) {
        return {
          statusCode: 409,
          body: {
            status: "rejected",
            conversationId: input.conversationId,
            message: "cannot create an agent goal because this conversation has an unfinished nexus goal"
          }
        };
      }
      if (objective.length > NEXUS_GOAL_OBJECTIVE_MAX_LENGTH) {
        return rejectOversizedGoalObjective(objective, input.conversationId);
      }
      if (input.minUsageRemainingPercent !== undefined && input.minUsageRemainingPercent !== null) {
        const backend = resolveBackendForConversation({
          conversationId: input.conversationId,

        });
        if (backend !== "codex" && backend !== "antigravity") {
          return {
            statusCode: 400,
            body: { error: "goal_usage_threshold_unsupported", message: "minimum usage remaining is supported for Codex and Antigravity" }
          };
        }
      }
      if(input.parentTaskId){
        const parent=deps.store.getTask(input.parentTaskId);
        if(!parent||parent.workspaceId!==WORKSPACE_ID||parent.conversationId!==input.conversationId||!["queued","running"].includes(parent.status))
          return {statusCode:409,body:{error:"automation_parent_task_unavailable"}};
      }
      const goal = deps.store.createNexusGoal({
        id: randomUUID(),
        workspaceId: WORKSPACE_ID,
        conversationId: input.conversationId,
        objective,
        createdBy: "agent",
        ...(input.parentTaskId?{parentTaskId:input.parentTaskId}:{}),
        ...(input.minUsageRemainingPercent !== undefined
          ? { minUsageRemainingPercent: input.minUsageRemainingPercent }
          : {})
      });
      const requestedGoal = deps.store.markNexusGoalContinuationRequested({
        id: goal.id,
        reason: "goal_started"
      }) ?? goal;
      const kick = await sendPendingGoalContinuation(requestedGoal);
      const displayedGoal = deps.store.getNexusGoalById(goal.id) ?? requestedGoal;
      return {
        statusCode: 200,
        body: {
          status: "applied",
          conversationId: input.conversationId,
          goal: displayedGoal,
          message: [formatNexusGoal(displayedGoal), "created_by: agent", ...(kick ? [goalContinuationResultLine(kick)] : [])].join("\n")
        }
      };
    }
    if (!current) {
      return {
        statusCode: input.goalId ? 404 : 409,
        body: {
          status: "rejected",
          ...(input.conversationId ? { conversationId: input.conversationId } : {}),
          ...(input.goalId ? { goalId: input.goalId } : {}),
          message: input.goalId
            ? "cannot update goal because the supplied goal_id was not found"
            : "cannot update goal because this conversation has no unfinished nexus goal"
        }
      };
    }
    if (!input.status) {
      return { statusCode: 400, body: { error: "goal_status_required" } };
    }
    if (input.status === "blocked") {
      const reason = input.reason?.trim() ?? "";
      if (!reason) {
        return { statusCode: 400, body: { error: "goal_block_reason_required" } };
      }
      const goal = deps.store.updateNexusGoalStatus({ id: current.id, status: "blocked", blockedReason: reason }) ?? current;
      return {
        statusCode: 200,
        body: {
          status: "applied",
          conversationId: goal.conversationId,
          goal,
          message: formatNexusGoal(goal)
        }
      };
    }
    const goal = deps.store.updateNexusGoalStatus({ id: current.id, status: "complete" }) ?? current;
    return {
      statusCode: 200,
      body: {
        status: "applied",
        conversationId: goal.conversationId,
        goal,
        message: formatNexusGoal(goal)
      }
    };
  };
  return { performNexusGoalAction, performNexusAgentGoalAction };
}
