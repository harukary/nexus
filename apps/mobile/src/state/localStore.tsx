import React, { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {BACKEND_DISPLAY_ORDER,type AiSettingsState,type ConversationInput,type FileRef,type InvocationRef,type QueueEnqueueRequest,type ReasoningEffort} from "@nexus/client/types";
import {isInvocationReference} from "../utils/invocationReference";

export interface ConversationDraft extends ConversationInput {
  updatedAt: number;
}

export type PendingSendStatus = "reserved" | "accepted" | "uncertain" | "rejected";

export interface PendingQueueRegistration {
  deviceId:string;
  expectedSettings:AiSettingsState["effective"]&{revision:number};
  draftUpdatedAt:number;
}

type ForkRequest=Parameters<import("@nexus/client/client").NexusApiClient["createFork"]>[1];
export type PendingForkRequest=Pick<ForkRequest,"boundary"|"intent"|"clientRequestId"|"target"|"cwd"|"invocations">;

export interface PendingSendRecord extends ConversationInput {
  clientRequestId: string;
  status: PendingSendStatus;
  deviceId?:string;
  draftUpdatedAt?:number;
  queue?:PendingQueueRegistration;
  fork?:PendingForkRequest;
  freshThreadRevision?:number;
  replayBlocked?:true;
  errorMessage?: string;
  createdAt: number;
}

export type ConversationTabMode = "chat" | "files" | "changes";

export interface ConversationUiMemory {
  filesPath: string;
  changesComparison: "working" | "staged" | "commit";
}

export function createPendingSend(input: {
  clientRequestId: string;
  text: string;
  fileRefs?: FileRef[];
  artifactIds?: string[];
  invocations?:InvocationRef[];
  deviceId?:string;
  draftUpdatedAt?:number;
  queue?:PendingQueueRegistration;
}): PendingSendRecord {
  return {
    clientRequestId: input.clientRequestId,
    text: input.text,
    fileRefs: input.fileRefs ?? [],
    artifactIds: input.artifactIds ?? [],
    ...(input.invocations?.length?{invocations:input.invocations}:{}),
    status: "reserved",
    ...(input.deviceId?{deviceId:input.deviceId}:{}),
    ...(input.draftUpdatedAt!==undefined?{draftUpdatedAt:input.draftUpdatedAt}:{}),
    ...(input.queue?{queue:input.queue}:{}),
    createdAt: Date.now()
  };
}

export function createPendingFork(request:PendingForkRequest,deviceId:string):PendingSendRecord{
  return {...createPendingSend({clientRequestId:request.clientRequestId,deviceId,
    text:request.intent.kind==="edit"||request.intent.kind==="fork"?request.intent.text??"":""}),fork:request};
}

export function transitionPendingSend(
  record: PendingSendRecord,
  nextStatus: PendingSendStatus,
  errorMessage?: string
): PendingSendRecord {
  return {
    ...record,
    status: nextStatus,
    ...(errorMessage ? { errorMessage } : {})
  };
}

const DRAFT_PREFIX = "nexus.draft.";
const READ_PREFIX = "nexus.read.";
const PENDING_PREFIX = "nexus.pending.";
const PENDING_STATUSES: readonly PendingSendStatus[] = ["reserved", "accepted", "uncertain", "rejected"];

function isFileRefArray(value: unknown): value is FileRef[] {
  return (
    Array.isArray(value) &&
    value.every(
      (r) =>
        typeof r === "object" &&
        r !== null &&
        typeof (r as { rootId?: unknown }).rootId === "string" &&
        typeof (r as { path?: unknown }).path === "string" &&
        ((r as FileRef).kind===undefined||(r as FileRef).kind==="file"||(r as FileRef).kind==="directory")
    )
  );
}

function isInvocationArray(value:unknown):value is InvocationRef[] {
  return Array.isArray(value)&&value.every(isInvocationReference);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

export function parsePersistedDraft(raw: string | null): ConversationDraft | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.text !== "string" || !isFileRefArray(value.fileRefs) || !isStringArray(value.artifactIds)||(value.invocations!==undefined&&!isInvocationArray(value.invocations))) {
      return null;
    }
    return {
      text: value.text,
      fileRefs: value.fileRefs,
      artifactIds: value.artifactIds,
      ...(value.invocations!==undefined?{invocations:value.invocations as InvocationRef[]}:{}),
      updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0
    };
  } catch {
    return null;
  }
}

function isPendingQueueRegistration(value:unknown):value is PendingQueueRegistration{
  if(!value||typeof value!=="object")return false;
  const queue=value as Partial<PendingQueueRegistration>;
  const settings=queue.expectedSettings;
  const effort:readonly ReasoningEffort[]=["none","minimal","low","medium","high","xhigh","max","ultra"];
  return typeof queue.deviceId==="string"&&queue.deviceId.length>0&&
    typeof queue.draftUpdatedAt==="number"&&Number.isFinite(queue.draftUpdatedAt)&&queue.draftUpdatedAt>=0&&
    Boolean(settings&&Number.isSafeInteger(settings.revision)&&settings.revision>=0&&BACKEND_DISPLAY_ORDER.includes(settings.backend)&&
      (settings.model===null||typeof settings.model==="string"&&settings.model.length>0)&&
      (settings.reasoningEffort===null||effort.includes(settings.reasoningEffort)));
}

/** Retry only the exact persisted registration; never create a second identity. */
export function pendingQueueRequest(record:PendingSendRecord):QueueEnqueueRequest{
  if(!record.queue)throw new Error("Not a queue registration");
  if(record.replayBlocked)throw new Error("The original request must be reconciled before resubmission");
  return {clientRequestId:record.clientRequestId,expectedSettings:record.queue.expectedSettings,
    input:{text:record.text,fileRefs:record.fileRefs,artifactIds:record.artifactIds,...(record.invocations?.length?{invocations:record.invocations}:{})}};
}

/** Only the exact request shape emitted by the native fork UI is restored.
 * The server remains responsible for validating actual history and paths. */
function isPendingFork(value:unknown,requestId:string):value is PendingForkRequest{
  if(!value||typeof value!=="object")return false;
  const request=value as Partial<PendingForkRequest>;
  const natural=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
  const intent=request.intent,boundary=request.boundary,target=request.target;
  if(request.clientRequestId!==requestId||!intent||
    (request.invocations!==undefined&&!isInvocationArray(request.invocations))||
    (request.cwd!==undefined&&typeof request.cwd!=="string")||
    (target!==undefined&&(!target||typeof target.rootId!=="string"||
      target.workingDirectory!==undefined&&typeof target.workingDirectory!=="string"))||
    (target!==undefined&&request.cwd!==undefined))return false;
  if(intent.kind==="regenerate")return !boundary&&natural(intent.assistantMessageId);
  if(!["fork","edit","retry"].includes(intent.kind)||!boundary||
    (intent.kind==="edit"&&typeof intent.text!=="string"))return false;
  if(boundary.kind==="latest")return intent.kind==="fork"&&natural(boundary.expectedSeq);
  return (boundary.kind==="beforeInput"||intent.kind==="fork"&&boundary.kind==="afterMessage")&&
    natural(boundary.messageId)&&natural(boundary.revision);
}

export function parsePersistedPendingSend(raw: string | null): PendingSendRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof value.clientRequestId !== "string" ||
      typeof value.text !== "string" ||
      !isFileRefArray(value.fileRefs) ||
      !isStringArray(value.artifactIds) ||
      (value.invocations!==undefined&&!isInvocationArray(value.invocations)) ||
      (value.queue!==undefined&&!isPendingQueueRegistration(value.queue))||
      (value.fork!==undefined&&(value.queue!==undefined||!value.deviceId||!isPendingFork(value.fork,value.clientRequestId)))||
      (value.freshThreadRevision!==undefined&&(value.fork!==undefined||value.queue!==undefined||!value.deviceId||
        typeof value.freshThreadRevision!=="number"||!Number.isSafeInteger(value.freshThreadRevision)||value.freshThreadRevision<0))||
      (value.deviceId!==undefined&&(typeof value.deviceId!=="string"||!value.deviceId))||
      (value.draftUpdatedAt!==undefined&&(typeof value.draftUpdatedAt!=="number"||!Number.isFinite(value.draftUpdatedAt)||value.draftUpdatedAt<0))||
      !PENDING_STATUSES.includes(value.status as PendingSendStatus)
    ) {
      return null;
    }
    return {
      clientRequestId: value.clientRequestId,
      text: value.text,
      fileRefs: value.fileRefs,
      artifactIds: value.artifactIds,
      ...(value.invocations!==undefined?{invocations:value.invocations as InvocationRef[]}:{}),
      status: value.status as PendingSendStatus,
      ...(typeof value.deviceId==="string"?{deviceId:value.deviceId}:{}),
      ...(typeof value.draftUpdatedAt==="number"?{draftUpdatedAt:value.draftUpdatedAt}:{}),
      ...(value.queue!==undefined?{queue:value.queue as PendingQueueRegistration}:{}),
      ...(value.fork!==undefined?{fork:value.fork as PendingForkRequest}:{}),
      ...(typeof value.freshThreadRevision==="number"?{freshThreadRevision:value.freshThreadRevision}:{}),
      // An older persisted request may target a historical execution context.
      // Keep its receipt and text, but never rewrite it into a new mutation.
      ...(value.replayBlocked===true||
        value.queue&&Object.hasOwn(value.queue as object,"expectedGeneration")||
        value.fork&&Object.hasOwn(value.fork as object,"sourceGeneration")?{replayBlocked:true as const}:{}),
      ...(typeof value.errorMessage === "string" ? { errorMessage: value.errorMessage } : {}),
      createdAt: typeof value.createdAt === "number" ? value.createdAt : 0
    };
  } catch {
    return null;
  }
}

const EMPTY_DRAFT: ConversationDraft = { text: "", fileRefs: [], artifactIds: [], updatedAt: 0 };
const DEFAULT_UI_MEMORY: ConversationUiMemory = {
  filesPath: "",
  changesComparison: "working"
};

const LocalStoreContext = createContext<LocalStateStore | null>(null);
const nsKey = (serverId:string,conversationId:string) => `${serverId}::${conversationId}`;
const DRAFT_DEBOUNCE_MS=350;
const RETAINED_THREADS=48;
type Storage=Pick<typeof AsyncStorage,"getAllKeys"|"multiGet"|"multiSet"|"setItem"|"removeItem">;
type Listener=()=>void;
type ThreadState={
  draft:ConversationDraft|null;pending:PendingSendRecord|null;ui:ConversationUiMemory;
  draftTouched:boolean;pendingTouched:boolean;hydrated:boolean;hydrationError:boolean;
  loading:Promise<void>|null;timer:ReturnType<typeof setTimeout>|null;version:number;
  listeners:Set<Listener>;lastAccess:number;pendingWrites:number;
};

/** Host-bound state. Only the selected thread's draft and delivery record are loaded.
 * A stable context and per-thread subscriptions keep typing out of the Projects tree.
 */
export class LocalStateStore {
  private threads=new Map<string,ThreadState>();
  private reads=new Map<string,number>();
  /** Threads with unsent input, so lists can mark them without loading every thread. */
  private drafted=new Set<string>();
  private draftListeners=new Set<Listener>();
  private draftVersion=0;
  private emitDrafts(){this.draftVersion++;for(const listener of this.draftListeners)listener();}
  getDraftMarkerVersion=()=>this.draftVersion;
  subscribeDraftMarkers=(listener:Listener)=>{this.draftListeners.add(listener);return()=>{this.draftListeners.delete(listener);};};
  private readListeners=new Set<Listener>();
  private readVersion=0;
  private generations=new Map<string,number>();
  private queue:Promise<unknown>=Promise.resolve();
  private readHydration:Promise<boolean>|null=null;
  constructor(private readonly storage:Storage=AsyncStorage){}
  generation=(serverId:string)=>this.generations.get(serverId)??0;
  isCurrent=(serverId:string,generation:number)=>this.generation(serverId)===generation;
  private enqueue<T>(work:()=>Promise<T>):Promise<T>{
    const next=this.queue.then(work);
    this.queue=next.catch(()=>undefined);
    return next;
  }
  private thread(serverId:string,conversationId:string):ThreadState{
    const key=nsKey(serverId,conversationId);
    let state=this.threads.get(key);
    if(!state){
      state={draft:null,pending:null,ui:DEFAULT_UI_MEMORY,draftTouched:false,pendingTouched:false,hydrated:false,hydrationError:false,loading:null,timer:null,version:0,listeners:new Set(),lastAccess:Date.now(),pendingWrites:0};
      this.threads.set(key,state);
    }
    state.lastAccess=Date.now();
    return state;
  }
  private emit(state:ThreadState){state.version++;for(const listener of state.listeners)listener();}
  private emitReads(){this.readVersion++;for(const listener of this.readListeners)listener();}
  /** Notifies lists only when a thread gains or loses a draft, not on each keystroke. */
  private trackDraft(key:string,draft:ConversationDraft|null):boolean{
    const has=!!draft&&!!(draft.text.trim()||draft.fileRefs.length||draft.artifactIds.length||draft.invocations?.length);
    if(has===this.drafted.has(key))return false;
    if(has)this.drafted.add(key);else this.drafted.delete(key);
    return true;
  }
  hasDraft=(serverId:string,id:string)=>this.drafted.has(nsKey(serverId,id));
  private prune(){
    const unused=[...this.threads].filter(([,s])=>!s.listeners.size&&!s.loading&&!s.timer&&!s.pendingWrites).sort((a,b)=>b[1].lastAccess-a[1].lastAccess);
    for(const [key] of unused.slice(RETAINED_THREADS))this.threads.delete(key);
  }
  getThreadVersion=(serverId:string,id:string)=>this.thread(serverId,id).version;
  subscribeThread=(serverId:string,id:string,listener:Listener)=>{
    const state=this.thread(serverId,id);state.listeners.add(listener);
    return ()=>{state.listeners.delete(listener);if(!state.listeners.size&&this.threads.get(nsKey(serverId,id))===state){void this.flushThread(serverId,id).catch(()=>undefined);this.prune();}};
  };
  getReadVersion=()=>this.readVersion;
  subscribeReads=(listener:Listener)=>{this.readListeners.add(listener);return()=>{this.readListeners.delete(listener);};};
  hydrateReadMarkers=()=>{
    if(this.readHydration)return this.readHydration;
    const generations=new Map(this.generations);
    this.readHydration=(async()=>{
      const keys=(await this.storage.getAllKeys()).filter(key=>key.startsWith(READ_PREFIX));
      const entries=keys.length?await this.storage.multiGet(keys):[];
      for(const [key,value] of entries){
        const ns=key.slice(READ_PREFIX.length),server=ns.split("::",1)[0]!;
        if(!this.isCurrent(server,generations.get(server)??0))continue;
        const seq=Number(value);
        if(Number.isFinite(seq)&&seq>0)this.reads.set(ns,Math.max(seq,this.reads.get(ns)??0));
      }
      this.emitReads();
      return true;
    })().catch(()=>{this.readHydration=null;return false;});
    return this.readHydration;
  };
  /** Learns which threads have saved input; the input itself is loaded only when a thread opens. */
  hydrateDraftMarkers=async()=>{
    const generations=new Map(this.generations);
    try{
      const keys=(await this.storage.getAllKeys()).filter(key=>key.startsWith(DRAFT_PREFIX));
      const entries=keys.length?await this.storage.multiGet(keys):[];
      let changed=false;
      for(const [key,value] of entries){
        const ns=key.slice(DRAFT_PREFIX.length),server=ns.split("::",1)[0]!;
        // Input edited since startup is newer than what was just read.
        if(!this.isCurrent(server,generations.get(server)??0)||this.threads.get(ns)?.draftTouched)continue;
        changed=this.trackDraft(ns,parsePersistedDraft(value))||changed;
      }
      if(changed)this.emitDrafts();
    }catch{/* A missing marker only hides the pencil; opening the thread still restores its input. */}
  };
  hydrateThread=(serverId:string,id:string)=>{
    const state=this.thread(serverId,id),key=nsKey(serverId,id);
    const generation=this.generation(serverId);
    if(state.hydrated)return Promise.resolve();
    if(state.loading)return state.loading;
    state.hydrationError=false;
    state.loading=(async()=>{
      try{
        await this.queue;
        if(!this.isCurrent(serverId,generation)||this.threads.get(key)!==state)return;
        const entries=await this.storage.multiGet([DRAFT_PREFIX+key,PENDING_PREFIX+key]);
        if(!this.isCurrent(serverId,generation)||this.threads.get(key)!==state)return;
        const values=new Map(entries);
        if(!state.draftTouched)state.draft=parsePersistedDraft(values.get(DRAFT_PREFIX+key)??null);
        if(!state.pendingTouched)state.pending=parsePersistedPendingSend(values.get(PENDING_PREFIX+key)??null);
        state.hydrated=true;
        if(this.trackDraft(key,state.draft))this.emitDrafts();
      }catch{if(this.isCurrent(serverId,generation))state.hydrationError=true;}
      finally{state.loading=null;this.emit(state);this.prune();}
    })();
    return state.loading;
  };
  isThreadHydrated=(serverId:string,id:string)=>this.thread(serverId,id).hydrated;
  threadHydrationError=(serverId:string,id:string)=>this.thread(serverId,id).hydrationError;
  getDraft=(serverId:string,id:string)=>this.thread(serverId,id).draft??EMPTY_DRAFT;
  getPendingSend=(serverId:string,id:string)=>this.thread(serverId,id).pending;
  getUiMemory=(serverId:string,id:string)=>this.thread(serverId,id).ui;
  getReadSeq=(serverId:string,id:string)=>this.reads.get(nsKey(serverId,id))??0;
  setDraft=(serverId:string,id:string,patch:Partial<ConversationDraft>,generation=this.generation(serverId))=>{
    if(!this.isCurrent(serverId,generation))return;
    const state=this.thread(serverId,id);
    state.draftTouched=true;
    // Clearing the submitted draft resets its local clock. Never reuse its
    // revision for a follow-up typed before the receipt arrives.
    const submitted=state.pending?.draftUpdatedAt??state.pending?.queue?.draftUpdatedAt??0;
    const updatedAt=Math.max(Date.now(),(state.draft?.updatedAt??0)+1,submitted+1);
    state.draft={...(state.draft??EMPTY_DRAFT),...patch,updatedAt};
    if(state.timer)clearTimeout(state.timer);
    state.timer=setTimeout(()=>{void this.flushThread(serverId,id).catch(()=>undefined);},DRAFT_DEBOUNCE_MS);
    this.emit(state);
    if(this.trackDraft(nsKey(serverId,id),state.draft))this.emitDrafts();
  };
  private saveDraft(serverId:string,key:string,state:ThreadState,generation:number):Promise<void>{
    const value=state.draft?JSON.stringify(state.draft):null;
    return this.enqueue(async()=>{
      if(!this.isCurrent(serverId,generation))return;
      if(value===null)await this.storage.removeItem(DRAFT_PREFIX+key);
      else await this.storage.setItem(DRAFT_PREFIX+key,value);
    });
  }
  flushThread=(serverId:string,id:string,force=false):Promise<void>=>{
    const key=nsKey(serverId,id),state=this.threads.get(key);
    if(!state||(!state.timer&&!force))return Promise.resolve();
    if(state.timer)clearTimeout(state.timer);
    state.timer=null;
    return this.saveDraft(serverId,key,state,this.generation(serverId));
  };
  flushAll=()=>{
    const work:Promise<void>[]=[];
    for(const [key,state] of this.threads){
      if(!state.timer)continue;
      const split=key.indexOf("::");
      work.push(this.flushThread(key.slice(0,split),key.slice(split+2)));
    }
    return Promise.allSettled(work);
  };
  clearDraft=(serverId:string,id:string,generation=this.generation(serverId))=>{
    if(!this.isCurrent(serverId,generation))return;
    const state=this.thread(serverId,id);
    if(state.timer)clearTimeout(state.timer);state.timer=null;
    state.draft=null;state.draftTouched=true;this.emit(state);
    if(this.trackDraft(nsKey(serverId,id),null))this.emitDrafts();
    void this.saveDraft(serverId,nsKey(serverId,id),state,generation).catch(()=>undefined);
  };
  /** Queue registration keeps the durable pending record before consuming its
   * original draft. A later edit (or a different host generation) is untouched.
   * Also used after a crash between the two storage operations.
   */
  clearDraftIfUnchanged=async(serverId:string,id:string,updatedAt:number,generation=this.generation(serverId))=>{
    if(!this.isCurrent(serverId,generation))throw new Error("Host connection changed");
    const state=this.thread(serverId,id);
    if(!state.draft||state.draft.updatedAt!==updatedAt)return;
    await this.enqueue(async()=>{
      if(!this.isCurrent(serverId,generation))throw new Error("Host connection changed");
      if(state.draft?.updatedAt!==updatedAt)return;
      if(state.timer)clearTimeout(state.timer);
      state.timer=null;
      // Keep the original in-memory draft if durable removal fails.
      await this.storage.removeItem(DRAFT_PREFIX+nsKey(serverId,id));
      if(!this.isCurrent(serverId,generation))throw new Error("Host connection changed");
      if(state.draft?.updatedAt!==updatedAt)return;
      state.draft=null;state.draftTouched=true;this.emit(state);
      if(this.trackDraft(nsKey(serverId,id),null))this.emitDrafts();
    });
  };
  markReadSeq=(serverId:string,id:string,seq:number,generation=this.generation(serverId))=>{
    if(!this.isCurrent(serverId,generation))return;
    const key=nsKey(serverId,id);
    if((this.reads.get(key)??0)>=seq)return;
    this.reads.set(key,seq);this.emitReads();
    void this.enqueue(async()=>{
      // A batch in flight may have advanced this thread before this write ran.
      if(this.isCurrent(serverId,generation)&&this.reads.get(key)===seq)await this.storage.setItem(READ_PREFIX+key,String(seq));
    }).catch(()=>undefined);
  };
  /** An explicit action, not an acknowledgement of an approval or a Cloud notification.
   * Only publish the batch after storage succeeds; a newer individual read always wins. */
  markRepliesRead=async(serverId:string,snapshot:ReadonlyMap<string,number>,generation=this.generation(serverId))=>{
    if(!snapshot.size||!this.isCurrent(serverId,generation))return;
    const captured=[...snapshot];
    if(!await this.hydrateReadMarkers())throw new Error("Cannot load read markers");
    await this.enqueue(async()=>{
      if(!this.isCurrent(serverId,generation))return;
      const changes=captured.filter(([id,seq])=>Number.isSafeInteger(seq)&&seq>this.getReadSeq(serverId,id));
      if(!changes.length)return;
      await this.storage.multiSet(changes.map(([id,seq])=>[READ_PREFIX+nsKey(serverId,id),String(seq)]));
      if(!this.isCurrent(serverId,generation))return;
      for(const [id,seq] of changes)this.reads.set(nsKey(serverId,id),Math.max(this.getReadSeq(serverId,id),seq));
      this.emitReads();
    });
  };
  /** Compare inside the serialized write, not in the initiating screen.
   * null expects no pending record; a string expects that exact request.
   */
  setPendingSendPersisted=async(serverId:string,id:string,record:PendingSendRecord|null,generation=this.generation(serverId),expectedRequestId?:string|null)=>{
    if(!this.isCurrent(serverId,generation))throw new Error("Host connection changed");
    if(expectedRequestId!==undefined&&!this.isThreadHydrated(serverId,id)){
      await this.hydrateThread(serverId,id);
      if(!this.isCurrent(serverId,generation)||!this.isThreadHydrated(serverId,id))
        throw new Error("Pending request state is not available");
    }
    const state=this.thread(serverId,id),key=nsKey(serverId,id);
    state.pendingTouched=true;state.pendingWrites++;
    try{
      await this.enqueue(async()=>{
        if(!this.isCurrent(serverId,generation))throw new Error("Host connection changed");
        if(expectedRequestId!==undefined&&(state.pending?.clientRequestId??null)!==expectedRequestId)
          throw new Error("Pending request changed");
        if(record===null)await this.storage.removeItem(PENDING_PREFIX+key);
        else await this.storage.setItem(PENDING_PREFIX+key,JSON.stringify(record));
        if(!this.isCurrent(serverId,generation))throw new Error("Host connection changed");
        state.pending=record;this.emit(state);
      });
    }finally{state.pendingWrites--;this.prune();}
  };
  /** Preserve a child input before clearing its parent fork reservation.
   * A previous transfer of the same request is already durable; do not overwrite
   * a newer request or an unrelated child draft. */
  preserveForkChild=async(serverId:string,id:string,record:PendingSendRecord,generation=this.generation(serverId))=>{
    await this.hydrateThread(serverId,id);
    if(!this.isCurrent(serverId,generation)||!this.isThreadHydrated(serverId,id))
      throw new Error("Child input state is not available");
    const prior=this.getPendingSend(serverId,id);
    if(prior?.clientRequestId===record.clientRequestId&&prior.deviceId===record.deviceId&&!prior.fork&&!prior.queue)return;
    await this.setPendingSendPersisted(serverId,id,record,generation,null);
  };
  updateUiMemory=(serverId:string,id:string,patch:Partial<ConversationUiMemory>,generation=this.generation(serverId))=>{
    if(!this.isCurrent(serverId,generation))return;
    const state=this.thread(serverId,id);
    // This is restored on navigation, not used to drive the currently mounted view.
    state.ui={...state.ui,...patch};
  };
  clearHost=(serverId:string)=>{
    const prefix=serverId+"::";
    this.generations.set(serverId,this.generation(serverId)+1);
    for(const [key,state] of this.threads){
      if(!key.startsWith(prefix))continue;
      if(state.timer)clearTimeout(state.timer);
      state.timer=null;state.draft=null;state.pending=null;state.ui=DEFAULT_UI_MEMORY;state.hydrated=false;
      this.threads.delete(key);this.emit(state);
    }
    for(const key of this.reads.keys())if(key.startsWith(prefix))this.reads.delete(key);
    for(const key of this.drafted)if(key.startsWith(prefix))this.drafted.delete(key);
    this.emitReads();this.emitDrafts();
    // Serialized after already queued writes; stale in-flight operations cannot re-create the data.
    return this.enqueue(async()=>{
      const keys=(await this.storage.getAllKeys()).filter(key=>[DRAFT_PREFIX,READ_PREFIX,PENDING_PREFIX].some(p=>key.startsWith(p+prefix)));
      for(const key of keys)await this.storage.removeItem(key);
    });
  };
}

export function LocalStoreProvider({children,store}:{children:React.ReactNode;store:LocalStateStore}){
  useEffect(()=>{void store.hydrateReadMarkers();void store.hydrateDraftMarkers();},[store]);
  return <LocalStoreContext.Provider value={store}>{children}</LocalStoreContext.Provider>;
}
export function useLocalStore(){
  const store=useContext(LocalStoreContext);
  if(!store)throw new Error("useLocalStore must be used inside LocalStoreProvider");
  return store;
}
export function useReadMarkerStore(){
  const store=useLocalStore();
  useSyncExternalStore(store.subscribeReads,store.getReadVersion,store.getReadVersion);
  return store;
}
export function useDraftMarkerStore(){
  const store=useLocalStore();
  useSyncExternalStore(store.subscribeDraftMarkers,store.getDraftMarkerVersion,store.getDraftMarkerVersion);
  return store;
}
export function useConversationLocalStore(serverId:string,conversationId:string){
  const store=useLocalStore();
  const generation=useMemo(()=>store.generation(serverId),[store,serverId,conversationId]);
  const subscribe=useCallback((listener:Listener)=>store.subscribeThread(serverId,conversationId,listener),[store,serverId,conversationId]);
  const version=useCallback(()=>store.getThreadVersion(serverId,conversationId),[store,serverId,conversationId]);
  useSyncExternalStore(subscribe,version,version);
  useEffect(()=>{
    if(store.isCurrent(serverId,generation))void store.hydrateThread(serverId,conversationId);
    return()=>{if(store.isCurrent(serverId,generation))void store.flushThread(serverId,conversationId).catch(()=>undefined);};
  },[store,serverId,conversationId,generation]);
  const actions=useMemo(()=>({
    getDraft:store.getDraft,getPendingSend:store.getPendingSend,getUiMemory:store.getUiMemory,
    setDraft:(s:string,id:string,draft:Partial<ConversationDraft>)=>store.setDraft(s,id,draft,generation),
    clearDraft:(s:string,id:string)=>store.clearDraft(s,id,generation),
    clearDraftIfUnchanged:(s:string,id:string,updatedAt:number)=>store.clearDraftIfUnchanged(s,id,updatedAt,generation),
    flushDraft:(s:string,id:string)=>store.isCurrent(s,generation)?store.flushThread(s,id,true):Promise.reject(new Error("Host connection changed")),
    markReadSeq:(s:string,id:string,seq:number)=>store.markReadSeq(s,id,seq,generation),
    setPendingSendPersisted:(s:string,id:string,record:PendingSendRecord|null,expectedRequestId?:string|null)=>store.setPendingSendPersisted(s,id,record,generation,expectedRequestId),
    preserveForkChild:(s:string,id:string,record:PendingSendRecord)=>store.preserveForkChild(s,id,record,generation),
    updateUiMemory:(s:string,id:string,patch:Partial<ConversationUiMemory>)=>store.updateUiMemory(s,id,patch,generation),
    retryHydration:()=>store.isCurrent(serverId,generation)?store.hydrateThread(serverId,conversationId):Promise.resolve()
  }),[store,serverId,conversationId,generation]);
  return {...actions,isHydrated:store.isCurrent(serverId,generation)&&store.isThreadHydrated(serverId,conversationId),hydrationError:store.threadHydrationError(serverId,conversationId)};
}
