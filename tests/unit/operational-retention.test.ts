import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { cleanOperationalFiles } from "../../src/storage/operational-file-retention.js";
import { readTaskLogTail } from "../../src/runtime/task-execution.js";
import { createTestStore } from "../helpers/createTestStore.js";

it("expires only notified terminal tasks, preserving active tasks and original artifacts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-retention-"));
  const store = createTestStore();
  for (const id of ["expired", "automation", "active", "unnotified"]) {
    const run = path.join(root, "tasks", "runs", id);
    const logPath = path.join(root, "tasks", "logs", `${id}.log`);
    fs.mkdirSync(run, { recursive: true }); fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, "log"); fs.writeFileSync(path.join(run, "result.json"), "{}");
    fs.writeFileSync(path.join(run,"cancel.ready"),"");fs.writeFileSync(path.join(run,"cancel.request"),"");
    const settings={backend:"codex",model:"fixture",reasoningEffort:null,sandbox:"read-only"} as const;
    if(id==="expired")fs.writeFileSync(path.join(run,"worker-prompt.md"),"private transient instructions");
    if(id==="automation"){
      fs.writeFileSync(path.join(run,"automation.sh"),"private script");
      fs.writeFileSync(path.join(run,"event.json"),"{}");
    }
    store.createTask({ id, workspaceId: "default", conversationId: "c", command: ["echo"], commandDisplay: "echo", cwd: root, logPath, resultPath: path.join(run, "result.json"),
      ...(id==="automation"?{automationRunId:id}:{}),
      ...(id==="expired"?{subagent:{selection:{kind:"model" as const,settings},settings,parentGeneration:0,projectId:null,checkoutRoot:null,requestHash:"a".repeat(64)}}:{})
    });
    if (id !== "active") { store.markTaskFinished({ id, status: "succeeded", exitCode: 0, finishedAt: "2000-01-01 00:00:00" }); }
    if (id === "expired"||id==="automation") store.markTaskFinishNotified(id);
  }
  const original = path.join(root, "artifacts", "original.png"); fs.mkdirSync(path.dirname(original), { recursive: true }); fs.writeFileSync(original, "original");
  try {
    expect(await cleanOperationalFiles({ store, nexusHome: root, retentionDays: 30 })).toEqual({tasks:2,cronRuns:0});
    expect(fs.existsSync(path.join(root,"tasks","runs","automation"))).toBe(false);
    expect(store.getTask("automation")).toBeNull();
    expect(fs.existsSync(path.join(root,"tasks","runs","expired"))).toBe(false);
    expect(store.getTask("expired")).toBeNull(); expect(store.getTask("active")).not.toBeNull(); expect(store.getTask("unnotified")).not.toBeNull();
    expect(fs.readFileSync(original, "utf8")).toBe("original");
    expect(store.listTasksNeedingReconciliation({ limit: 10 }).map((task) => task.id).sort()).toEqual(["active", "unnotified"]);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

it("returns a bounded tail from a large log", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-tail-")); const log = path.join(root, "large.log");
  fs.writeFileSync(log, "x".repeat(2 * 1024 * 1024) + "\nlast-1\nlast-2");
  try { expect(await readTaskLogTail(log, 2)).toEqual({ content: "last-1\nlast-2", truncated: true }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
});
