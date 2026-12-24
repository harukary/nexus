/**
 * Standalone ESM runner persisted to disk by the task launcher and executed with
 * `node <runnerPath> <metaPath>`. Kept as a template string so it ships with the
 * compiled server bundle without requiring a separate source file at runtime.
 */
export const TASK_RUNNER_SCRIPT = `import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const metaPath = process.argv[2];
if (!metaPath) {
  process.exit(1);
}

const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
const finishedAt = () => new Date().toISOString();
const finish = (payload) => {
  const tempPath = meta.resultPath + ".tmp-" + process.pid;
  fs.writeFileSync(
    tempPath,
    JSON.stringify({
      finishedAt: finishedAt(),
      ...payload
    }) + "\\n",
    {encoding:"utf8",mode:0o600,flag:"wx"}
  );
  fs.renameSync(tempPath, meta.resultPath);
};

try {
  fs.mkdirSync(path.dirname(meta.logPath), { recursive: true });
  const logFd = fs.openSync(meta.logPath, fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  const stat=fs.fstatSync(logFd);
  if(!stat.isFile()||stat.nlink!==1){fs.closeSync(logFd);throw new Error("task_log_unavailable");}
  const supportsCancellation=process.platform!=="win32";
  const stdinFd=meta.stdinPath?fs.openSync(meta.stdinPath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW):null;
  if(meta.startedPath){
    const temporary=meta.startedPath+".tmp-"+process.pid;
    fs.writeFileSync(temporary,JSON.stringify({taskId:meta.taskId,pid:process.pid,startedAt:finishedAt()}),{mode:0o600,flag:"wx"});
    fs.renameSync(temporary,meta.startedPath);
  }
  const child = spawn(meta.command[0], meta.command.slice(1), {
    cwd: meta.cwd,
    env: { ...process.env, NEXUS_CONVERSATION_ID: meta.conversationId,
      NEXUS_WORKSPACE_ID: meta.workspaceId, NEXUS_EXECUTION_ID: meta.taskId,
      ...(meta.automationRunId?{NEXUS_AUTOMATION_RUN_ID:meta.automationRunId}:{}) },
    detached:supportsCancellation,
    stdio: [stdinFd??"ignore", logFd, logFd]
  });
  fs.closeSync(logFd);
  if(stdinFd!==null)fs.closeSync(stdinFd);
  let timeoutTimer;
  let timedOut=false;
  let requested=false;
  let signalled=false;
  let timer;
  const runDir=path.dirname(metaPath);
  const finishTimeout=(error)=>{
    if(timer)clearInterval(timer);
    finish({exitCode:1,error});
    process.exit(0);
  };
  if(meta.timeoutSec&&supportsCancellation&&child.pid){
    const group=-child.pid;
    const groupExists=()=>{
      try{process.kill(group,0);return true;}
      catch(error){return error?.code!=="ESRCH";}
    };
    timeoutTimer=setTimeout(()=>{
      timedOut=true;
      try{process.kill(group,"SIGTERM");}catch{}
      const deadline=Date.now()+5000;
      const check=()=>{
        if(!groupExists())return finishTimeout("task_timeout");
        if(Date.now()<deadline){setTimeout(check,100);return;}
        try{process.kill(group,"SIGKILL");}catch{}
        const confirmUntil=Date.now()+1000;
        const confirm=()=>{
          if(!groupExists())return finishTimeout("task_timeout");
          if(Date.now()>=confirmUntil)return finishTimeout("task_timeout_cleanup_unconfirmed");
          setTimeout(confirm,100);
        };
        confirm();
      };
      check();
    },meta.timeoutSec*1000);
  }
  const clearTimers=()=>{if(timer)clearInterval(timer);if(timeoutTimer)clearTimeout(timeoutTimer);};
  child.on("error", (error) => {
    if(timedOut)return;
    clearTimers();
    finish({ exitCode: 1, error: error instanceof Error ? error.message : String(error) });
    process.exit(0);
  });
  child.on("close", (code,signal) => {
    // The direct child's exit does not settle a timed-out process group.
    if(timedOut)return;
    clearTimers();
    finish({ exitCode: typeof code === "number" ? code : 1,
      ...(signalled&&signal==="SIGTERM"?{error:"task_cancelled"}:{}) });
    process.exit(0);
  });
  if(supportsCancellation&&typeof child.pid==="number"&&child.pid>0){
    try{
      fs.closeSync(fs.openSync(path.join(runDir,"cancel.ready"),"wx",0o600));
      timer=setInterval(()=>{
        if(requested||child.exitCode!==null||child.signalCode!==null)return;
        try{
          const stat=fs.lstatSync(path.join(runDir,"cancel.request"));
          if(!stat.isFile()||stat.nlink!==1)return;
        }catch{return;}
        requested=true;
        // The runner created this process group and only requests SIGTERM
        // while its own child has no observed exit. No host PID lookup or
        // forced escalation; escaped descendants are outside this contract.
        try{process.kill(-child.pid,"SIGTERM");signalled=true;}catch{/* Remains requested, not confirmed. */}
      },250);
      timer.unref();
    }catch{/* Without a ready marker, cancellation is unavailable. */}
  }
} catch (error) {
  finish({ exitCode: 1, error: error instanceof Error ? error.message : String(error) });
  process.exit(0);
}
`;
