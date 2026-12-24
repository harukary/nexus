import {BackendMessageNotSentError} from "../backends/send-error.js";
import type {SessionTurnOverrides} from "../backends/contract.js";
import type {ConversationService} from "../conversations/service.js";
import {APP_WORKSPACE_ID as WORKSPACE_ID} from "../config/workspace.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { SqliteStore } from "../storage/sqlite.js";
import type { TaskEntry } from "../storage/types.js";
import { parseSqliteTimestampMs } from "../storage/sqlite-timestamp.js";

/**
 * Reconciles detached process results and sends durable task notifications.
 * The HTTP server only schedules and stops the poller; task state lives in SQLite.
 */
export function createTaskReconciler(deps: {
  store: SqliteStore;
  workspaceId: string;
  notifyTask: (input: { task: TaskEntry; phase: "started" | "finished" }) => Promise<void>;
  retryGoalContinuations: () => Promise<void>;
  onFailure: (scope: string, error: unknown, extra?: Record<string, unknown>) => void;
}) {
  const { store, workspaceId, notifyTask, retryGoalContinuations, onFailure: onPollFailure } = deps;
  let taskPollInFlight = false;
  let taskPollAfterId: string | undefined;

  const isProcessAlive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const parseTaskResultFile = (
    resultPath: string
  ): { exitCode?: number; finishedAt?: string; error?: string | null; invalid?: boolean } | null => {
    if (!fs.existsSync(resultPath)) {
      return null;
    }
    try {
      const raw = fs.readFileSync(resultPath, "utf8").trim();
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return {
        ...(typeof parsed.exitCode === "number" ? { exitCode: Number(parsed.exitCode) } : {}),
        ...(typeof parsed.finishedAt === "string" ? { finishedAt: String(parsed.finishedAt) } : {}),
        ...(typeof parsed.error === "string" ? { error: String(parsed.error) } : {})
      };
    } catch {
      return { error: "task_result_parse_failed", invalid: true };
    }
  };

  const reconcileTask = async (taskId: string): Promise<TaskEntry | null> => {
    let task = store.getTask(taskId);
    if (!task) {
      return null;
    }
    if (task.status==="queued" && task.pid===undefined) {
      const startedPath=path.join(path.dirname(task.resultPath),"started.json");
      let receipt:{taskId?:string;pid?:number;startedAt?:string}|undefined;
      try {
        const entry=fs.lstatSync(startedPath);
        if(entry.isFile()&&entry.size<=1024)receipt=JSON.parse(fs.readFileSync(startedPath,"utf8"));
      } catch { /* Old runners and unstarted tasks have no start receipt. */ }
      if(receipt?.taskId===task.id && typeof receipt.pid==="number" && Number.isSafeInteger(receipt.pid) && receipt.pid>0 &&
        typeof receipt.startedAt==="string" && Number.isFinite(Date.parse(receipt.startedAt))){
        store.markTaskStarted({id:task.id,pid:receipt.pid,startedAt:receipt.startedAt});
        task=store.getTask(taskId);
        if(!task)return null;
      }
    }
    if (
      !task.notifiedStartedAt &&
      task.startedAt &&
      (task.status === "running" || task.status === "succeeded" || task.status === "failed")
    ) {
      const token = `sending:${randomUUID()}`;
      if (!store.claimTaskStartNotification({ id: task.id, token })) {
        return store.getTask(taskId);
      }
      try {
        await notifyTask({ task, phase: "started" });
        store.completeTaskStartNotification({ id: task.id, token });
      } catch (error) {
        store.releaseTaskStartNotification({ id: task.id, token });
        store.addEventLog({
          workspaceId: workspaceId,
          source: "system",
          eventType: "task.start_notify_failed",
          payloadJson: JSON.stringify({
            taskId: task.id,
            conversationId: task.conversationId,
            message: error instanceof Error ? error.message : "unknown error"
          })
        });
      }
      task = store.getTask(taskId);
      if (!task) {
        return null;
      }
    }
    if (task.status === "running" || task.status === "queued") {
      let result = parseTaskResultFile(task.resultPath);
      const runnerMissing = typeof task.pid === "number" && (!result || result.invalid) && !isProcessAlive(task.pid);
      // The runner publishes its result before exiting. Observe the result
      // again if it could have exited between the two reads.
      if (runnerMissing) result = parseTaskResultFile(task.resultPath);
      if (result) {
        if (result.invalid && typeof task.pid === "number" && !runnerMissing) {
          return task;
        }
        store.markTaskFinished({
          id: task.id,
          status: result.exitCode === 0 && !result.error ? "succeeded" : "failed",
          ...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
          ...(result.finishedAt ? { finishedAt: result.finishedAt } : {}),
          ...(result.error ? { lastError: result.error } : {})
        });
        task = store.getTask(taskId);
      } else if (runnerMissing) {
        store.markTaskFinished({
          id: task.id,
          status: "failed",
          exitCode: 1,
          lastError: "task_runner_process_missing"
        });
        task = store.getTask(taskId);
      } else if (task.status === "queued" && task.pid === undefined &&
          Date.now() - (parseSqliteTimestampMs(task.createdAt) ?? Date.now()) > 60_000) {
        store.markTaskFinished({ id: task.id, status: "failed", exitCode: 1, lastError: "task_runner_not_started" });
        task = store.getTask(taskId);
      }
    }
    if (task && !task.notifiedFinishedAt && !task.finishNotificationAbandonedAt && (task.status === "succeeded" || task.status === "failed")) {
      // Recheck the same admission predicate used by the poll selector:
      // direct task reads and a recovery observation since selection must
      // not repeatedly claim a blocked notification.
      if (!store.canReconcileTaskFinish(task.id)) return task;
      const token = `sending:${randomUUID()}`;
      if (!store.claimTaskFinishNotification({ id: task.id, token })) {
        return store.getTask(taskId);
      }
      try {
        await notifyTask({ task, phase: "finished" });
        store.completeTaskFinishNotification({ id: task.id, token });
      } catch (error) {
        store.releaseTaskFinishNotification({ id: task.id, token });
        store.addEventLog({
          workspaceId: workspaceId,
          source: "system",
          eventType: "task.finish_notify_failed",
          payloadJson: JSON.stringify({
            taskId: task.id,
            conversationId: task.conversationId,
            message: error instanceof Error ? error.message : "unknown error"
          })
        });
      }
      task = store.getTask(taskId);
    }
    return task;
  };

  const pollTasks = async (): Promise<void> => {
    if (taskPollInFlight) {
      return;
    }
    taskPollInFlight = true;
    try {
      const tasks = store.listTasksNeedingReconciliation({ limit: 200, ...(taskPollAfterId ? { afterId: taskPollAfterId } : {}) });
      // Walk a stable key instead of repeatedly selecting the oldest live tasks.
      taskPollAfterId = tasks.length === 200 ? tasks.at(-1)?.id : undefined;
      for (const task of tasks) {
        try {
          await reconcileTask(task.id);
        } catch (error) {
          onPollFailure("reconcile_task", error, { taskId: task.id });
        }
      }
      try {
        await retryGoalContinuations();
      } catch (error) {
        onPollFailure("retry_goal_continuations", error);
      }
    } catch (error) {
      onPollFailure("poll_tasks", error);
    } finally {
      taskPollInFlight = false;
    }
  };

  return { reconcileTask, pollTasks };
}

/** Delivery policy for detached task results, distinct from execution and its
 * persisted notification claims. Automation runs do not inject Thread inputs. */
export function createTaskNotifier(deps:{
  store:SqliteStore;
  maybeSendGoalTaskContinuation:(task:TaskEntry)=>Promise<boolean>;
  sendRuntimeInput:ConversationService["sendRuntimeInput"];
  resolveSessionSendOverrides:(id:string)=>SessionTurnOverrides|undefined;
}){
  const notifyTask = async (input: {
    task: TaskEntry;
    phase: "started" | "finished";
  }): Promise<void> => {
    const { task, phase } = input;
    // Automation results are read through their run/Task records, not a
    // new assistant input or Goal continuation.
    if(task.automationRunId)return;
    if(task.subagent){
      const parent=deps.store.conversations.get(WORKSPACE_ID,task.conversationId);
      if(!parent||parent.archivedAt||parent.generation!==task.subagent.parentGeneration){
        if(phase==="finished")deps.store.markNexusGoalTaskTerminal(task.id);
        return;
      }
    }
    if (phase !== "finished") return;
    const lines = (() => {
            const statusLabel = task.status === "succeeded" ? "The background task finished successfully." :
              task.lastError==="task_cancelled"?"The background task ended because the user asked to stop it.":"The background task failed.";
            const out = [statusLabel, `- id: ${task.id}`, `- status: ${task.status}`];
            if (typeof task.exitCode === "number") {
              out.push(`- exit_code: ${task.exitCode}`);
            }
            out.push(`- cwd: ${task.cwd}`);
            out.push(`- command: ${task.commandDisplay}`);
            out.push(`- logs: ${task.logPath}`);
            out.push(task.lastError==="task_cancelled"?"- Do not rerun stopped work automatically; ask the user if it needs to run again.":"- Next: check the result. The agent's final report tells whether the whole request is complete.");
            if (task.lastError) {
              out.push(`- error: ${task.lastError}`);
            }
            return out;
          })();
    const text = lines.join("\n");
    // Only a positively established absence of an attachment permits this route.
    // A failed Goal operation propagates to the durable notification retry.
    if (await deps.maybeSendGoalTaskContinuation(task)) {
      return;
    }
    const overrides=deps.resolveSessionSendOverrides(task.conversationId);
    await deps.sendRuntimeInput({
      conversationId:task.conversationId,message:text,origin:"task",inputKey:`task:${task.id}:${phase}`,
      ...(task.subagent?{beforeDispatch:()=>{
        const current=deps.store.conversations.get(WORKSPACE_ID,task.conversationId);
        if(!current||current.archivedAt||current.generation!==task.subagent!.parentGeneration)
          throw new BackendMessageNotSentError("subagent_parent_changed");
      }}:{}),
      ...(overrides?{overrides}:{})
    });
  };

  return notifyTask;
}
