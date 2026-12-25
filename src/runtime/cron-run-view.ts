import type {CronRunEntry,SqliteStore} from "../storage/sqlite.js";

/** Keep scheduler outcome separate from the native turn's authoritative state. */
export function projectCronRun(store:SqliteStore,run:CronRunEntry){
  const conversation=run.conversationId?store.conversations.get(run.workspaceId,run.conversationId):null;
  const found=run.state==="accepted"&&run.backendKind&&run.backendSessionId&&run.turnId?
    store.conversations.findTurn(run.workspaceId,run.backendKind,run.backendSessionId,run.turnId):null;
  const turn=found&&found.conversationId===run.conversationId&&found.generation===run.generation?found:null;
  const task=run.taskId?store.getTask(run.taskId):null;
  const ownedTask=task&&task.workspaceId===run.workspaceId&&task.automationRunId===run.id?task:null;
  const source=run.eventJson?JSON.parse(run.eventJson) as import("../storage/types.js").AutomationEvent:null;
  return {
    id:run.id,seq:run.seq,kind:"scheduled" as const,jobId:run.jobId,
    triggerKind:run.triggerKind??(run.mode==="event"?"event":"schedule"),queuedAtMs:run.queuedAtMs??null,
    eventType:source?.type??null,sourceConversationId:source?.conversationId??null,sourceTaskId:source?.taskId??null,
    definitionRevision:run.definitionRevision??null,triggerIdentity:run.triggerIdentity??null,
    actionKind:run.actionKind??"agent",taskId:ownedTask?.id??null,taskStatus:ownedTask?.status??null,
    actionStatus:run.state==="accepted"&&run.actionKind!=="bot"?(run.actionKind==="command"?ownedTask?.status??"unknown":turn?.status??"unknown"):run.state,
    jobName:run.jobName,mode:run.mode,targetKind:run.targetKind,
    forkMode:run.targetKind==="fork"?conversation?.forkMode??null:null,
    scheduledForMs:run.scheduledForMs,startedAtMs:run.startedAtMs,finishedAtMs:run.finishedAtMs,
    dispatchDurationMs:run.finishedAtMs===null?null:Math.max(0,run.finishedAtMs-run.startedAtMs),
    state:run.state,reasonCode:run.reasonCode,
    conversationId:conversation?run.conversationId:null,
    anchorMessageId:conversation&&run.conversationId&&run.generation!==null?store.conversations.findSendInputMessageId({
      workspaceId:run.workspaceId,conversationId:run.conversationId,generation:run.generation,
      actorId:"legacy:cron",requestId:run.requestKey
    }):null,
    projectId:run.projectId,
    backendKind:run.backendKind,turnId:run.turnId,
    turnStatus:run.state==="accepted"&&run.actionKind!=="command"&&run.actionKind!=="bot"?turn?.status??"unknown":null,
    turnUpdatedAt:turn?.updatedAt??null,
    definitionAvailable:store.getCronJob(run.jobId)?.workspaceId===run.workspaceId
  };
}
