import type {CronRunEntry,SqliteStore} from "../storage/sqlite.js";

/** Keep scheduler outcome separate from the native turn's authoritative state. */
export function projectCronRun(store:SqliteStore,run:CronRunEntry){
  // A Bot run is only handed to the Bot's inbox, so follow it to the Home turn that took it.
  const bot=run.targetKind==="bot"&&run.state==="accepted"?store.bots.runDelivery(run.workspaceId,run.id):null;
  const state=bot?.state??run.state;
  const conversationId=bot?.conversationId??run.conversationId;
  const backendKind=bot?.backendKind??run.backendKind,turnId=bot?.turnId??run.turnId;
  const conversation=conversationId?store.conversations.get(run.workspaceId,conversationId):null;
  const backendSessionId=bot?.backendSessionId??run.backendSessionId;
  const found=state==="accepted"&&backendKind&&backendSessionId&&turnId?
    store.conversations.findTurn(run.workspaceId,backendKind,backendSessionId,turnId):null;
  const turn=found&&found.conversationId===conversationId&&found.generation===(bot?.generation??run.generation)?found:null;
  const task=run.taskId?store.getTask(run.taskId):null;
  const ownedTask=task&&task.workspaceId===run.workspaceId&&task.automationRunId===run.id?task:null;
  const source=run.eventJson?JSON.parse(run.eventJson) as import("../storage/types.js").AutomationEvent:null;
  return {
    id:run.id,seq:run.seq,kind:"scheduled" as const,jobId:run.jobId,
    triggerKind:run.triggerKind??(run.mode==="event"?"event":"schedule"),queuedAtMs:run.queuedAtMs??null,
    eventType:source?.type??null,sourceConversationId:source?.conversationId??null,sourceTaskId:source?.taskId??null,
    definitionRevision:run.definitionRevision??null,triggerIdentity:run.triggerIdentity??null,
    actionKind:run.actionKind??"agent",taskId:ownedTask?.id??null,taskStatus:ownedTask?.status??null,
    actionStatus:state==="accepted"?(run.actionKind==="command"?ownedTask?.status??"unknown":turn?.status??"unknown"):state,
    jobName:run.jobName,mode:run.mode,targetKind:run.targetKind,
    forkMode:run.targetKind==="fork"?conversation?.forkMode??null:null,
    scheduledForMs:run.scheduledForMs,startedAtMs:run.startedAtMs,finishedAtMs:run.finishedAtMs,
    dispatchDurationMs:run.finishedAtMs===null?null:Math.max(0,run.finishedAtMs-run.startedAtMs),
    state,reasonCode:run.reasonCode,
    conversationId:conversation?conversationId:null,
    anchorMessageId:conversation&&conversationId&&(bot?.generation??run.generation)!==null?store.conversations.findSendInputMessageId({
      workspaceId:run.workspaceId,conversationId,generation:(bot?.generation??run.generation)!,
      actorId:bot?.actorId??"legacy:cron",requestId:bot?.requestId??run.requestKey
    }):null,
    /** How many notices the Bot raised in that turn; absent for Thread runs. */
    ...(bot?{noticeCount:bot.noticeCount}:{}),
    projectId:run.projectId,
    decisionStatus:run.decisionStatus??null,decisionReason:run.decisionReason??null,
    backendKind,turnId,
    turnStatus:state==="accepted"&&run.actionKind!=="command"?turn?.status??"unknown":null,
    turnUpdatedAt:turn?.updatedAt??null,
    definitionAvailable:store.getCronJob(run.jobId)?.workspaceId===run.workspaceId
  };
}

/** The fields lists use for status, ordering and navigation. */
export function compactCronRun(run:ReturnType<typeof projectCronRun>){
  const {id,seq,kind,jobId,jobName,mode,triggerKind,targetKind,actionKind,state,reasonCode,taskStatus,turnStatus,
    turnUpdatedAt,startedAtMs,finishedAtMs,conversationId,anchorMessageId,noticeCount}=run;
  return {id,seq,kind,jobId,jobName,mode,triggerKind,targetKind,actionKind,state,reasonCode,taskStatus,turnStatus,
    turnUpdatedAt,startedAtMs,finishedAtMs,conversationId,anchorMessageId,...(noticeCount===undefined?{}:{noticeCount})};
}
