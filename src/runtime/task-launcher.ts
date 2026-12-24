import {TASK_RUNNER_SCRIPT} from "./task-runner-script.js";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {SqliteStore,TaskEntry} from "../storage/sqlite.js";
import {subagentTaskReceipt,type PreparedSubagentTask} from "./subagent-dispatch.js";

const shellQuote = (value: string): string => {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'"'"'`)}'`;
};
const renderTaskCommandDisplay = (command: string[]): string => command.map(shellQuote).join(" ");

export type TaskLaunchInput={
  conversationId:string;cwd:string;command:string[];noGoal?:boolean|undefined;goalRole?:string|undefined;parentTaskId?:string|undefined;
  request?:{id:string;hash:string};
  managed?:PreparedSubagentTask;
  automation?:{runId:string;shell:"/bin/sh"|"/bin/bash";script:string;timeoutSec:number;event:Record<string,unknown>};
};
type TaskLaunchResult={statusCode:number;body:Record<string,unknown>};
export type TaskLauncher=(input:TaskLaunchInput)=>Promise<TaskLaunchResult>;

/** Single owner of private task reservations and detached child launch. */
export function createTaskLauncher(deps:{
  store:SqliteStore;workspaceId:string;taskRunsRoot:string;taskLogsRoot:string;
  runnerEnvironment:()=>NodeJS.ProcessEnv;
  attachTaskToCurrentGoal:(input:{workspaceId:string;conversationId:string;taskId:string;role?:string|null})=>void;
  reconcileTask:(taskId:string)=>Promise<TaskEntry|null>;
}):TaskLauncher{
  const WORKSPACE_ID=deps.workspaceId;
  return async function launchTask(input:TaskLaunchInput):Promise<TaskLaunchResult>{
    const respond=(statusCode:number,body:Record<string,unknown>):TaskLaunchResult=>({statusCode,body});
    if(deps.store.host.executionBlocked())return respond(409, {error:"host_maintenance_in_progress"});
    const {cwd,managed}=input;
    const targetError=deps.store.conversations.workTargetError(WORKSPACE_ID,input.conversationId);
    if(targetError)return respond(targetError==="conversation_not_found"?404:409,{error:targetError});
    if(input.parentTaskId){
      const parent=deps.store.getTask(input.parentTaskId);
      if(!parent||parent.workspaceId!==WORKSPACE_ID||parent.conversationId!==input.conversationId||!["queued","running"].includes(parent.status))
        return respond(409,{error:"automation_parent_task_unavailable"});
    }
    const taskId = managed?.taskId??input.automation?.runId??input.request?.id??randomUUID();
    const taskRunDir = path.join(deps.taskRunsRoot, taskId);
    const logPath = path.join(deps.taskLogsRoot, `${taskId}.log`);
    const resultPath = path.join(taskRunDir, "result.json");
    const metaPath = path.join(taskRunDir, "meta.json");
    const runnerPath = path.join(taskRunDir, "runner.mjs");
    const promptPath=path.join(taskRunDir,"worker-prompt.md");
    const scriptPath=path.join(taskRunDir,"automation.sh");
    const stdinPath=path.join(taskRunDir,"event.json");
    const command=managed?managed.command(promptPath):input.automation?[input.automation.shell,scriptPath]:input.command;
    const commandDisplay=managed?.commandDisplay??(input.automation?"Automation command":renderTaskCommandDisplay(command));
    const reserve=()=>deps.store.createTask({
      id:taskId,workspaceId:WORKSPACE_ID,conversationId:input.conversationId,command,commandDisplay,
      ...(managed?{subagent:managed.subagent}:{}),
      ...(input.automation?{automationRunId:input.automation.runId}:{}),
      ...(input.parentTaskId?{parentTaskId:input.parentTaskId}:{}),
      ...(input.request?{requestHash:input.request.hash}:{}),
      attachToGoal:!input.noGoal&&!input.automation,cwd,logPath,resultPath
    });
    if(input.request)reserve();
    try{
      fs.mkdirSync(taskRunDir, { mode: 0o700 });
      if(managed)fs.writeFileSync(promptPath,managed.prompt,{encoding:"utf8",mode:0o600,flag:"wx"});
      if(input.automation){
        fs.writeFileSync(scriptPath,input.automation.script,{encoding:"utf8",mode:0o600,flag:"wx"});
        fs.writeFileSync(stdinPath,JSON.stringify(input.automation.event)+"\n",{encoding:"utf8",mode:0o600,flag:"wx"});
      }
      fs.writeFileSync(
      metaPath,
      JSON.stringify(
        {
          taskId,
          workspaceId: WORKSPACE_ID,
          conversationId: input.conversationId,
          cwd,
          command,
          ...(input.automation?{stdinPath,timeoutSec:input.automation.timeoutSec,automationRunId:input.automation.runId}:{}),
          logPath,
          resultPath,
          startedPath:path.join(taskRunDir,"started.json")
        },
        null,
        2
      ),
      { encoding: "utf8", mode: 0o600 }
    );
    fs.writeFileSync(runnerPath, TASK_RUNNER_SCRIPT, { encoding: "utf8", mode: 0o700 });
    fs.closeSync(fs.openSync(logPath, "wx", 0o600));

    }catch(error){
      if(input.request){
        deps.store.markTaskFinished({id:taskId,status:"failed",exitCode:1,lastError:"task_preparation_failed"});
        return respond(503,{error:"task_preparation_failed",taskId});
      }
      if(!managed&&!input.automation)throw error;
      return respond(409,{error:input.automation?"automation_task_reservation_unconfirmed":"subagent_task_reservation_unconfirmed",taskId});
    }
    if(!input.request){
      try{reserve();}
      catch(error){
        try{fs.rmSync(taskRunDir,{recursive:true,force:true});}catch{/* best-effort cleanup */}
        throw error;
      }
    }
    try {
      if (!input.noGoal&&!input.automation) {
        deps.attachTaskToCurrentGoal({
          workspaceId: WORKSPACE_ID,
          conversationId:input.conversationId,
          taskId,
          ...(input.goalRole ? { role: input.goalRole } : {})
        });
      }
    } catch (error) {
      deps.store.markTaskFinished({
        id: taskId,
        status: "failed",
        exitCode: 1,
        lastError: error instanceof Error ? error.message : "task_goal_attach_failed"
      });
      if(!managed&&!input.automation)await deps.reconcileTask(taskId);
      return respond(503, { error: "task_goal_attach_failed", taskId });
    }

    try {
      const child = spawn(process.execPath, [runnerPath, metaPath], {
        cwd: taskRunDir,
        detached: true,
        env: deps.runnerEnvironment(),
        stdio: "ignore"
      });
      child.once("error", (error) => {
        if (deps.store.markTaskFinished({
          id: taskId,
          status: "failed",
          exitCode: 1,
          lastError: error.message || "task_runner_spawn_failed"
        })) {
          void deps.reconcileTask(taskId);
        }
      });
      if (typeof child.pid !== "number" || child.pid <= 0) {
        deps.store.markTaskFinished({
          id: taskId,
          status: "failed",
          exitCode: 1,
          lastError: "task_runner_pid_missing"
        });
        if(!managed&&!input.automation)await deps.reconcileTask(taskId);
        return respond(503, { error: "task_runner_pid_missing", taskId });
      }
      child.unref();
      try { deps.store.markTaskStarted({ id: taskId, pid: child.pid }); }
      catch { /* The runner publishes its own durable start receipt for reconciliation. */ }
    } catch (error) {
      deps.store.markTaskFinished({
        id: taskId,
        status: "failed",
        exitCode: 1,
        lastError: error instanceof Error ? error.message : "task_spawn_failed"
      });
      if(!managed&&!input.automation)await deps.reconcileTask(taskId);
      return respond(503, {
        error: "task_spawn_failed",
        taskId
      });
    }

    const task = deps.store.getTask(taskId);
    if(managed)return respond(202, subagentTaskReceipt(task!));
    return respond(202, {
      status: task?.status ?? "running",
      taskId,
      conversationId:input.conversationId,
      logPath
    });
  }

}
