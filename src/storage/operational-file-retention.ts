import fs from "node:fs/promises";
import path from "node:path";
import type { SqliteStore } from "./sqlite.js";

async function isDirectory(dir: string): Promise<boolean> {
  try { return (await fs.lstat(dir)).isDirectory(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export async function cleanOperationalFiles(input: {
  store: SqliteStore; nexusHome: string; retentionDays: number; nowMs?: number;
}): Promise<{ tasks: number;cronRuns:number }> {
  const cutoffMs = (input.nowMs ?? Date.now()) - input.retentionDays * 86_400_000;
  const cutoff = new Date(cutoffMs).toISOString().replace("T", " ").slice(0, 19);
  const taskRoot = path.join(input.nexusHome, "tasks");
  const logsRoot = path.join(taskRoot, "logs");
  const runsRoot = path.join(taskRoot, "runs");
  let tasks = 0;
  if (await isDirectory(taskRoot) && await isDirectory(logsRoot) && await isDirectory(runsRoot)) {
    for (const task of input.store.listExpiredTasks(cutoff, 100)) {
      if (!/^[A-Za-z0-9_-]+$/.test(task.id)) continue;
      const runDir = path.join(runsRoot, task.id);
      const logPath = path.join(logsRoot, `${task.id}.log`);
      if (task.logPath !== logPath || task.resultPath !== path.join(runDir, "result.json")) continue;
      if (await isDirectory(runDir)) {
        for (const name of ["runner.mjs", "meta.json", "result.json","cancel.ready","cancel.request",...(task.subagent?["worker-prompt.md"]:[]),...(task.automationRunId?["automation.sh","event.json"]:[])]) await fs.rm(path.join(runDir, name), { force: true });
        await fs.rmdir(runDir).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOTEMPTY") throw error; });
      }
      await fs.rm(logPath, { force: true });
      if (input.store.deleteExpiredTask(task.id, cutoff)) tasks++;
    }
  }
  const cronRuns=input.store.pruneCronRuns(cutoffMs,100);
  return {tasks,cronRuns};
}
