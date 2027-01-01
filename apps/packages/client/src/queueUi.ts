import type {ConversationInput,ConversationQueue,ConversationQueueItem,ConversationSnapshot} from "./types";
export type ComposerAction="send"|"steer"|"queue"|"new"|"refresh"|"fork"|"compact"|"btw";

/** Recognizes standalone, reference-free /new on an ordinary Thread. */
export function isFreshThreadCommand(input:ConversationInput):boolean{
  return input.text.trim()==="/new"&&!input.fileRefs.length&&!input.artifactIds.length&&!input.invocations?.length;
}
/** Commands Nexus runs itself. They are offered at the start of the composer. */
export const THREAD_COMMANDS=[
  {name:"new",description:"Start a new thread and archive this one"},
  {name:"fork",description:"Branch this thread"},
  {name:"compact",description:"Summarize history to free up context"},
  {name:"btw",description:"Ask a side question without adding it to the thread"}
] as const;
/** The Host rejects forking a Bot Home, and a Home is replaced with /refresh, not /new. */
export const BOT_HOME_COMMANDS=[
  {name:"refresh",description:"Start Bot Home with fresh context"},
  ...THREAD_COMMANDS.filter(({name})=>name==="compact"||name==="btw")
];
export type ThreadCommand={name:"new"|"refresh"|"fork"|"compact"}|{name:"btw";question:string};

/** Only reference-free, exact command input is local; anything else stays ordinary input. */
export function threadCommand(input:ConversationInput,botHome=false):ThreadCommand|null{
  if(input.fileRefs.length||input.artifactIds.length||input.invocations?.length)return null;
  const text=input.text.trim();
  if(text===(botHome?"/refresh":"/new"))return {name:botHome?"refresh":"new"};
  if(text==="/compact")return {name:"compact"};
  if(text==="/fork"&&!botHome)return {name:"fork"};
  const question=/^\/btw\s+(\S[\s\S]*)$/.exec(text)?.[1];
  return question?{name:"btw",question}:null;
}
export function inputActions(snapshot:ConversationSnapshot|undefined,input:ConversationInput):ComposerAction[]{
  const command=threadCommand(input,snapshot?.conversation.botRole==="home");
  if(command){
    if(!snapshot||snapshot.conversation.archivedAt)return [];
    // Compaction needs an idle native session; the others do not touch the running turn.
    if(command.name==="compact"&&(snapshot.recoveryRequired||currentRunningTurn(snapshot)))return [];
    if(command.name==="btw"&&snapshot.recoveryRequired)return [];
    return [command.name];
  }
  return composerActions(snapshot,input.artifactIds.length>0);
}

/** Detail snapshots carry canonical turns, unlike navigation summaries. */
export function currentRunningTurn(snapshot:ConversationSnapshot|undefined){
  return snapshot?.turns.find(turn=>turn.current&&turn.status==="running")??null;
}

export type QueueSteerBlockReason=
  |"archived"|"recovery_required"|"not_queued"|"busy"|"not_running"|"interaction"|"attachments"|"backend_mismatch"|"unsupported";

function hasActiveInteraction(snapshot:ConversationSnapshot):boolean{
  return snapshot.interactions.some(item=>item.current&&
    ["pending","open","forwarding","timing_out","uncertain"].includes(item.status));
}

/** A follow-up defaults to a future turn; steering happens explicitly from the queue.
 * Never use a client-side timer or an inferred backend capability to dispatch.
 */
export function composerActions(snapshot:ConversationSnapshot|undefined,hasAttachments:boolean):ComposerAction[]{
  if(!snapshot||snapshot.conversation.archivedAt||snapshot.recoveryRequired)return [];
  const running=currentRunningTurn(snapshot);
  const interaction=hasActiveInteraction(snapshot);
  const goalBusy=["active","waiting"].includes(snapshot.goal?.status??"");
  const queueBusy=Boolean(snapshot.queue?.items.length);
  const idle=!running&&!interaction&&!goalBusy;
  const eligibleSend=idle&&!queueBusy;
  const eligibleSteer=Boolean(running&&running.backendKind===snapshot.aiSettings.effective.backend&&snapshot.turnSteer&&
    !interaction&&!hasAttachments);
  if(!snapshot.queue)return running?(eligibleSteer?["steer"]:[]):eligibleSend?["send"]:[];
  return eligibleSend?["send"]:["queue"];
}

/** Evaluates whether a queued item can be steered into the currently running turn. */
export function queueItemSteerState(
  snapshot:ConversationSnapshot|undefined,
  item:ConversationQueueItem
):{canSteer:boolean;reason:QueueSteerBlockReason|null;settingsDiffer:boolean}{
  if(!snapshot||snapshot.conversation.archivedAt)return {canSteer:false,reason:"archived",settingsDiffer:false};
  if(snapshot.recoveryRequired)return {canSteer:false,reason:"recovery_required",settingsDiffer:false};
  if(item.status!=="queued"||!item.input)return {canSteer:false,reason:"not_queued",settingsDiffer:false};
  if(snapshot.queue?.items.some(entry=>entry.status==="dispatching"))return {canSteer:false,reason:"busy",settingsDiffer:false};
  const running=currentRunningTurn(snapshot);
  if(!running)return {canSteer:false,reason:"not_running",settingsDiffer:false};
  if(hasActiveInteraction(snapshot))return {canSteer:false,reason:"interaction",settingsDiffer:false};
  if(item.input.artifactIds.length>0)return {canSteer:false,reason:"attachments",settingsDiffer:false};
  if(running.backendKind!==item.settings.backend)return {canSteer:false,reason:"backend_mismatch",settingsDiffer:false};
  if(!snapshot.turnSteer)return {canSteer:false,reason:"unsupported",settingsDiffer:false};
  const runningModel=running.metadata?.model??running.requestedModel??null;
  const runningEffort=running.metadata?.effort??running.requestedEffort??null;
  const settingsDiffer=Boolean(
    (runningModel!==null&&runningModel!==item.settings.model)||
    (runningEffort!==null&&runningEffort!==(item.settings.reasoningEffort??null))
  );
  return {canSteer:true,reason:null,settingsDiffer};
}

export function queueControls(queue:ConversationQueue,recoveryRequired:boolean,archived:boolean){
  const busy=queue.items.some(item=>item.status==="dispatching");
  const unresolved=queue.items.some(item=>item.status==="uncertain");
  const resume=queue.paused&&!busy&&!recoveryRequired&&!archived&&!unresolved&&queue.items[0]?.status!=="failed";
  return {busy,canPause:!queue.paused&&!busy&&!archived,canResume:resume,
    canClear:queue.items.length>0&&!busy&&!unresolved,
    canReorder:!busy&&!unresolved&&!archived};
}
export const canEditQueueItem=(item:ConversationQueueItem)=>
  Boolean(item.input)&&["queued","failed"].includes(item.status);
export const canRemoveQueueItem=(item:ConversationQueueItem)=>
  item.status!=="dispatching"&&item.status!=="uncertain";
export function movedQueueIds(queue:ConversationQueue,id:string,offset:-1|1):string[]|null{
  const ids=queue.items.map(item=>item.id),index=ids.indexOf(id),target=index+offset;
  if(index<0||target<0||target>=ids.length)return null;
  [ids[index],ids[target]]=[ids[target]!,ids[index]!];
  return ids;
}
