import fs from "node:fs";
import path from "node:path";
import {z} from "zod";
import type {SqliteStore,TaskEntry} from "../storage/sqlite.js";
import {parseSqliteTimestampMs} from "../storage/sqlite-timestamp.js";

const uuid=z.string().uuid();
const isActive=(task:TaskEntry)=>task.status==="queued"||task.status==="running";
export const TASK_CANCELLED="task_cancelled";
const MAX_LOG_BYTES=1024*1024;

export class TaskExecutionError extends Error {
  constructor(readonly code:string,readonly statusCode=409){super(code);}
}

function regularFile(file:string):fs.Stats|null{
  try{
    const stat=fs.lstatSync(file);
    return stat.isFile()&&stat.nlink===1?stat:null;
  }catch{return null;}
}

/** Bounded deliberately requested raw output. Never follow a link or block on
 * special files. A hard-linked file is not an owned managed log. */
export async function readTaskLogTail(filePath:string,tail:number):Promise<{content:string;truncated:boolean}>{
  const file=await fs.promises.open(filePath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.nlink!==1)throw new Error("not_a_regular_log_file");
    const length=Math.min(stat.size,MAX_LOG_BYTES);
    const buffer=Buffer.alloc(length);
    const {bytesRead}=await file.read(buffer,0,length,stat.size-length);
    const lines=buffer.subarray(0,bytesRead).toString("utf8").split(/\r?\n/);
    if(stat.size>length&&lines.length>1)lines.shift();
    return {content:lines.slice(-tail).join("\n"),truncated:stat.size>length||lines.length>tail};
  }finally{await file.close();}
}

/** A projection/control boundary over the existing Task row and its own run
 * directory. The runner remains the only owner that can signal its child. */
export class TaskExecutionService{
  private readonly roots:{logs?:string;runs?:string};
  constructor(private readonly deps:{store:SqliteStore;workspaceId:string;logsRoot?:string;runsRoot?:string}){
    const anchor=(root:string|undefined)=>{
      if(!root)return undefined;
      try{
        if(!fs.lstatSync(root).isDirectory())return undefined;
        return fs.realpathSync.native(root);
      }catch{return undefined;}
    };
    const logs=anchor(deps.logsRoot),runs=anchor(deps.runsRoot);
    this.roots={...(logs?{logs}:{}),...(runs?{runs}:{})};
  }

  private anchored(root:string|undefined,anchor:string|undefined){
    if(!root||!anchor)return false;
    try{return fs.lstatSync(root).isDirectory()&&fs.realpathSync.native(root)===anchor;}
    catch{return false;}
  }

  get(id:string):TaskEntry{
    const task=uuid.safeParse(id).success?this.deps.store.getTask(id):null;
    if(!task||task.workspaceId!==this.deps.workspaceId)throw new TaskExecutionError("task_not_found",404);
    return task;
  }

  logPath(task:TaskEntry):string|null{
    const {logsRoot}=this.deps;
    if(task.workspaceId!==this.deps.workspaceId||!uuid.safeParse(task.id).success||
      !logsRoot||!this.anchored(logsRoot,this.roots.logs))return null;
    const expected=path.resolve(logsRoot,task.id+".log");
    return path.resolve(task.logPath)===expected&&regularFile(expected)?expected:null;
  }

  private runDirectory(task:TaskEntry):string|null{
    const {runsRoot}=this.deps;
    if(task.workspaceId!==this.deps.workspaceId||!uuid.safeParse(task.id).success||
      !runsRoot||!this.anchored(runsRoot,this.roots.runs))return null;
    const dir=path.resolve(runsRoot,task.id);
    if(path.resolve(task.resultPath)!==path.join(dir,"result.json"))return null;
    try{
      const stat=fs.lstatSync(dir);
      // The directory must be a private run reservation, never a symlink.
      if(!stat.isDirectory()||(stat.mode&0o077)!==0||fs.realpathSync.native(dir)!==path.join(this.roots.runs!,task.id))return null;
      return dir;
    }catch{return null;}
  }

  private cancellation(task:TaskEntry){
    const dir=this.runDirectory(task);
    if(!dir)return {requestedAt:null,available:false};
    const requested=regularFile(path.join(dir,"cancel.request"));
    const ready=regularFile(path.join(dir,"cancel.ready"));
    // Old runners have no ready marker. Never signal a stored PID.
    return {requestedAt:requested?requested.mtime.toISOString():null,
      available:isActive(task)&&Boolean(ready)&&!requested&&!fs.existsSync(path.join(dir,"result.json"))};
  }

  project(task:TaskEntry){
    if(task.workspaceId!==this.deps.workspaceId)throw new TaskExecutionError("task_not_found",404);
    const {store,workspaceId}=this.deps;
    const conversation=store.conversations.get(workspaceId,task.conversationId);
    const goal=store.getNexusGoalTaskAttachment(task.id);
    const receiptIdentity={workspaceId,conversationId:task.conversationId,actorId:"legacy:task",requestId:`task:${task.id}:finished`};
    const receipt=conversation?store.conversations.getSendRequest(receiptIdentity):null;
    const anchorMessageId=receipt&&(receipt.status==="accepted"||receipt.status==="uncertain")?
      store.conversations.findSendInputMessageId({...receiptIdentity,generation:receipt.generation}):null;
    const cancellation=this.cancellation(task);
    const subagent=task.subagent?{
      selection:task.subagent.selection,settings:task.subagent.settings,
      projectId:task.subagent.projectId
    }:null;
    const started=task.startedAt?parseSqliteTimestampMs(task.startedAt):null;
    const finished=task.finishedAt?parseSqliteTimestampMs(task.finishedAt):null;
    const failureCode=task.status==="failed"?(task.lastError===TASK_CANCELLED?TASK_CANCELLED:
      ["task_timeout","task_timeout_cleanup_unconfirmed","task_runner_process_missing","task_runner_not_started","task_result_parse_failed","task_goal_attach_failed","task_runner_pid_missing","task_spawn_failed","task_preparation_failed"].includes(task.lastError??"")?
      task.lastError!:"task_failed"):null;
    return {
      id:task.id,kind:subagent?"subagent" as const:"background" as const,status:task.status,
      createdAt:task.createdAt,updatedAt:task.updatedAt,startedAt:task.startedAt??null,finishedAt:task.finishedAt??null,
      durationMs:started!=null&&finished!=null?Math.max(0,finished-started):null,exitCode:task.exitCode??null,
      conversationId:conversation?task.conversationId:null,anchorMessageId,
      finishNotificationAbandonedAt:task.finishNotificationAbandonedAt??null,finishNotificationAbandonReason:task.finishNotificationAbandonReason??null,
      // A current Thread binding is not historical execution provenance.
      projectId:subagent?.projectId??null,goalId:goal?.goalId??null,subagent,
      failureCode,cancelRequestedAt:cancellation.requestedAt,cancelAvailable:cancellation.available,
      logsAvailable:Boolean(this.logPath(task))
    };
  }

  async logs(id:string,tail:number){
    const task=this.get(id),file=this.logPath(task);
    if(!file)throw new TaskExecutionError("task_log_unavailable",404);
    try{return await readTaskLogTail(file,tail);}
    catch{throw new TaskExecutionError("task_log_unavailable",404);}
  }

  requestCancellation(id:string){
    const task=this.get(id);
    const observed=this.cancellation(task);
    if(observed.requestedAt)return {status:"requested" as const,task:this.project(task)};
    const dir=this.runDirectory(task);
    if(!dir||!observed.available)throw new TaskExecutionError("task_cancel_unavailable");
    const request=path.join(dir,"cancel.request");
    // A single durable marker is the request, not proof of termination. A
    // duplicate call returns it; no PID/signal/command is accepted from clients.
    try{fs.closeSync(fs.openSync(request,"wx",0o600));}
    catch(error){
      if((error as NodeJS.ErrnoException).code!=="EEXIST"||!regularFile(request))
        throw new TaskExecutionError("task_cancel_unavailable");
    }
    return {status:"requested" as const,task:this.project(task)};
  }
}
