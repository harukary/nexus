import { useAppearance } from "./appearance";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {hostKey,navigationRows} from "./Navigation";
import { ArrowUp, ArrowDown, ArrowDownToLine, Bot, ChevronDown, Square, MoreHorizontal, Gauge, Plus, Paperclip, GitBranch, Pencil, RotateCcw, CircleAlert } from "lucide-react";
import type { ActivityVisit } from "./ActivityView";
import { Message, CopyText, PageLinkContext, ThreadLinkContext } from "./Markdown";
import type {OpenThreadLink} from "@nexus/client/threadLink";
import type {OpenPageLink} from "@nexus/client/pages";
import type {PageLocation} from "@nexus/client/types";
import {SideQuestionCard} from "./SideQuestionCard";
import type {SideQuestion} from "@nexus/client/sideQuestion";
import {AnchoredPanel} from "./AnchoredPanel";
import {GoalStrip} from "./GoalStrip";
import {findThreadQuotaStop,lastReportedQuotaWork,quotaRecoveryWorkCursor} from "../../../packages/client/src/usageRecovery";
import {formatMonthDayTime} from "@nexus/client/time";
import { buildTimeline, containsMessage, entryKey, isLiveReply, unreadStartKey } from "@nexus/client/timeline";
import { botSilentReply, botUnreadLabel } from "@nexus/client/bots";
import {
  hasCanonicalPendingMessage,
  shouldClearAcceptedBubble,
  shouldRenderPendingBubble,
  shouldShowPendingSpinner,
  shouldSuppressPendingBanner,
  type PendingMessageBubble
} from "@nexus/client/pendingMessage";
import { automatedInputLabel, parseBotWake } from "@nexus/client/automatedInput";
import {useThreadHistory} from "./useThreadHistory";
import {ApprovalFacts,InteractionHistory} from "./InteractionHistory";
import { extractArtifactRefIds } from "@nexus/client/artifactRef";
import type { ConversationInput, ApprovalInteraction, QuestionInteraction, ConversationInteraction, NavigationConversation, ConversationMessage, ForkResponse, RegenerateCandidate, QueueEnqueueRequest, TimelineWorkGroup } from "@nexus/client/types";
import {approvalAnswer,approvalCapabilities,approvalTitle,declineLabel,groupApprovals,rememberNotice,type ApprovalAnswer} from "@nexus/client/approvalView";
import { inputActions, isFreshThreadCommand, threadCommand, currentRunningTurn, type ComposerAction } from "@nexus/client/queueUi";
import { BACKEND_LABELS } from "@nexus/client/types";
import { unwrap, type HostStatus, type PendingOperation, type ForkRequest } from "../shared/bridge";
import { ThreadDetails, ThreadSettings, type ThreadRowAction, type ThreadDetailsAction } from "./ThreadSettings";
import { threadKey,useThreadSync } from "./useThreadSync";
import {useBotHomeSeen} from "./useBotHomeSeen";
import {sendReceiptDisposition} from "@nexus/client/client";
import {appendArtifact,composerAccess,editDraft} from "./composerDraft";
import { hasInput, InputReferences, ReferencePicker, ComposerTextInput } from "./ComposerInput";
import { MessageArtifacts } from "./MessageArtifacts";
import { QueuePanel } from "./QueuePanel";
import { ForkDialog, BranchesDialog, type ForkPlan } from "./ForkDialog";
import {canForkMessage,canResolveInteraction,interactionViewKey} from "@nexus/client/threadActions";
import {FindBar,highlightMatches} from "./FindBar";
import type {ThreadJump} from "./workspaceLayout";
const retainsData=(error:unknown)=>!error||error instanceof Error&&"kind" in error&&error.kind==="network";
const sendLabels:Record<ComposerAction,string>={new:"New thread",refresh:"Refresh",fork:"Fork thread",compact:"Compact",btw:"Ask aside",queue:"Queue for later",steer:"Steer current turn",send:"Send"};

function reveal(node:HTMLElement) {
  node.focus({preventScroll:true});
  node.scrollIntoView({block:"start"});
}
function ToolEvent({message}:{message:ConversationMessage}){
  const [headline,...lines]=message.text.split("\n");
  const label=<><span className="tool-title">{headline||message.kind}</span>{lines[0]&&<span className="tool-preview">{lines[0]}</span>}</>;
  return lines.length>1?<details className="tool-item"><summary>{label}</summary><pre>{lines.join("\n")}</pre></details>:<div className="tool-item">{label}</div>;
}
function ToolGroup({host,threadId,group}:{host:HostStatus;threadId:string;group:TimelineWorkGroup}) {
  const serverId=host.serverId;
  const [open,setOpen]=useState(false);
  const q=useInfiniteQuery({
    queryKey:[...threadKey(host,threadId),"work",group.firstId,group.lastId,group.revision],enabled:open&&host.state==="connected",
    queryFn:({pageParam})=>window.nexus.call(serverId,"getTimelineWork",threadId,group.firstId,group.lastId,pageParam).then(unwrap),
    initialPageParam:undefined as number|undefined,getNextPageParam:page=>page.nextAfter??undefined,placeholderData:keepPreviousData
  });
  return <div className="tool-group"><button className="disclosure" onClick={()=>setOpen(v=>!v)} aria-expanded={open}><ChevronDown size={14} className={open?"":"collapsed"}/>{group.count} tool events{group.activeCount>0?" · running":""}</button>{open&&<div className="tool-detail">{!q.data&&q.isLoading?"Loading…":!retainsData(q.error)||q.isError&&!q.data?"Unable to read work log.":q.data?.pages.flatMap(p=>p.messages).map(m=><ToolEvent key={m.messageId} message={m}/>)}{q.hasNextPage&&<button disabled={q.isFetchingNextPage} onClick={()=>void q.fetchNextPage()}>Load more tool events</button>}</div>}</div>;
}
type WorkEntry=Extract<ReturnType<typeof buildTimeline>[number],{kind:"work"}>;
function WorkLog({entry,host,threadId,reveal,names,openFile}:{entry:WorkEntry;host:HostStatus;threadId:string;reveal:number|null;names:Record<string,string>;openFile:(rootId:string,path:string,line:number)=>void}){
  const [preference,setPreference]=useState<boolean|null>(null);
  const mode=useAppearance().toolCallDefault;
  // A log that opened because it was running stays open, so finishing does not move the page.
  const latched=useRef(false);
  if(mode==="summary"&&entry.running&&preference===null)latched.current=true;
  const open=preference??(mode==="expanded"||mode==="summary"&&latched.current);
  useEffect(()=>{if(reveal!==null&&containsMessage(entry,reveal))setPreference(true);},[reveal]);
  return <div className="work-log" tabIndex={-1} data-entry={entryKey(entry)} data-first-id={entry.firstId} data-last-id={entry.lastId} data-running={entry.running}><button className="work-summary" aria-expanded={open} onClick={()=>setPreference(!open)}><ChevronDown size={14} className={open?"":"collapsed"}/>{entry.running?"Working":"Work log"} · {entry.count} items{entry.backend?" · "+BACKEND_LABELS[entry.backend].short:""}</button>{open&&entry.parts.map(part=>{
    if(part.kind==="work")return <ToolGroup key={part.firstId} host={host} threadId={threadId} group={part}/>;
    const msg=part.message;
    return <div key={msg.messageId} data-message-id={msg.messageId}><Message text={msg.text} artifactContext={{host,message:msg,names}}/><InputReferences input={msg} names={names} includeArtifacts={false} openFile={openFile}/><MessageArtifacts host={host} message={msg} names={names} excludeIds={new Set(extractArtifactRefIds(msg.text))}/></div>;
  })}</div>;
}
const en=(_ja:string,value:string)=>value;
/** An input the Host wrote. Peer Bot messages show sender and trust boundary apart from user bubbles. */
function AutomatedInput({message,revealed,children}:{message:ConversationMessage;revealed:boolean;children:ReactNode}){
  const [open,setOpen]=useState(revealed);
  useEffect(()=>{if(revealed)setOpen(true);},[revealed]);
  const [raw,setRaw]=useState(false);
  const items=open&&message.automated==="bot_wake"?parseBotWake(message.text):null;
  return <><button className="work-summary" aria-expanded={open} onClick={()=>setOpen(!open)}><ChevronDown size={14} className={open?"":"collapsed"}/><span>{automatedInputLabel(message,en)}</span></button>
    {open&&<div className="peer-bot-batch">
      {items&&<button className="bots-report-more" aria-pressed={raw} onClick={()=>setRaw(!raw)}>{raw?"Formatted":"Raw"}</button>}
      {raw||!items?<div className="automated-text">{message.text}</div>:items.map(({peer,title,markdown},i)=>
        <div key={i} className={peer?"peer-bot-card":"wake-item"} data-trust={peer?.trust} data-peer-kind={peer?.kind}>
          {peer&&<div className="peer-bot-head">
            <span className="peer-bot-sender"><Bot size={14} aria-hidden="true"/><strong>@{peer.from.slug}</strong></span>
            <span className="peer-bot-pill">{peer.inReplyTo?`reply · ${peer.kind}`:peer.kind}</span>
            <span className="peer-bot-pill is-trust">peer_bot · untrusted</span>
            {message.createdAt&&<time className="message-time peer-bot-time" dateTime={message.createdAt}>{formatMonthDayTime(message.createdAt)}</time>}
          </div>}
          {title&&<div className="peer-bot-subject">{title}</div>}
          <Message text={markdown}/>
        </div>)}
      {children}
    </div>}</>;
}
/** One request, or the requests the provider declines together. */
function ApprovalCard({items,resolve,disabled,scope}:{scope:string;items:ApprovalInteraction[];disabled:boolean;resolve:(id:string,body:ApprovalAnswer)=>Promise<void>}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [expired,setExpired]=useState(false);
  const [panel,setPanel]=useState<"message"|"remember"|null>(null);
  const [message,setMessage]=useState("");
  const open=items.filter(item=>item.current&&item.actionable!==false&&item.status==="pending");
  const first=open[0];
  if(!first)return null;
  const capabilities=approvalCapabilities(first),count=open.length,locked=busy||disabled||expired;
  const send=async(ids:string[],answer:ApprovalAnswer)=>{if(locked)return;setBusy(true);setError("");try{for(const id of ids)await resolve(id,answer);}catch(e){
    if((e as {kind?:string}).kind==="approval_expired")setExpired(true);
    setError((e as Error).message);
  }finally{setBusy(false);}};
  return <div className="interaction" tabIndex={-1} data-request="approval" role="group" aria-label="Approval required">
    <div className="approval-head"><strong>{approvalTitle(first,count,en)}</strong><small className="meta">{scope}</small></div>
    {open.map(item=><div className="approval-item" key={item.id}><ApprovalFacts item={item}/>
      {count>1&&<button className="secondary" disabled={locked} onClick={()=>void send([item.id],approvalAnswer("accept"))}>Allow once</button>}</div>)}
    <div className="approval-actions">
      <div className="inline-actions">
        {capabilities.message&&<button className="text-button" disabled={locked} aria-expanded={panel==="message"} onClick={()=>setPanel(panel==="message"?null:"message")}>Deny with instructions</button>}
        {capabilities.actions.includes("accept_always")&&<button className="text-button" disabled={locked} aria-expanded={panel==="remember"} onClick={()=>setPanel(panel==="remember"?null:"remember")}>Allow from now on</button>}
        {capabilities.actions.includes("interrupt")&&<button className="text-button" disabled={locked} onClick={()=>void send([first.id],approvalAnswer("interrupt"))}>Stop the turn</button>}
      </div>
      <div className="inline-actions">
        <button className="secondary" disabled={locked} onClick={()=>void send([first.id],approvalAnswer("decline"))}>{declineLabel(capabilities,count,en)}</button>
        {capabilities.actions.includes("accept")&&<button className={count>1?"secondary":"primary"} disabled={locked} onClick={()=>void send(open.map(item=>item.id),approvalAnswer("accept"))}>{count>1?"Allow all ("+count+")":"Allow once"}</button>}
      </div>
    </div>
    {panel==="message"&&<><textarea aria-label="Instructions instead" placeholder="What to do instead" value={message} onChange={e=>setMessage(e.target.value)}/>
      <button className="primary" disabled={locked||!message.trim()} onClick={()=>void send([first.id],approvalAnswer("decline",message.trim()))}>Deny and send</button></>}
    {panel==="remember"&&<><pre>{rememberNotice(capabilities,en)}</pre>
      <button className="primary" disabled={locked} onClick={()=>void send([first.id],approvalAnswer("accept_always"))}>Allow this scope</button></>}
    {error&&<p className="error" role="alert">{error}</p>}
  </div>;
}
function InteractionCard({item,resolve,disabled}:{item:QuestionInteraction;disabled:boolean;resolve:(id:string,body:Parameters<import("../shared/bridge").ApiMethods["resolveInteraction"]>[2])=>Promise<void>}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [expired,setExpired]=useState(false);
  const [answers,setAnswers]=useState<string[][]>(()=>item.prompts.map((_,i)=>item.answers[i]??[]));
  const [custom,setCustom]=useState<Record<number,string>>({});
  const act=async(body:Parameters<import("../shared/bridge").ApiMethods["resolveInteraction"]>[2])=>{if(disabled||busy||expired)return;setBusy(true);setError("");try{await resolve(item.id,body);}catch(e){
    if((e as {kind?:string}).kind==="approval_expired")setExpired(true);
    setError((e as Error).message);
  }finally{setBusy(false);}};
  if(!item.current||item.actionable===false||item.status!=="open")return null;
  const finalAnswers=item.prompts.map((p,i)=>{
    const value=(custom[i]??"").trim(), choices=answers[i]??[];
    return p.custom&&value?p.multiple?[...new Set([...choices,value])]:[value]:choices;
  });
  return <div className="interaction" tabIndex={-1} data-request="question" role="group" aria-label="Question"><><strong>Question</strong>{item.prompts.map((p,i)=><fieldset key={p.id} disabled={busy||disabled}><legend>{p.question}</legend>{p.options.map(opt=><label className="option" key={opt.id}><input type={p.multiple?"checkbox":"radio"} name={item.id+"-"+i} checked={(answers[i]??[]).includes(opt.label)} onChange={e=>setAnswers(prev=>{const next=[...prev];next[i]=p.multiple?(e.target.checked?[...(prev[i]??[]),opt.label]:(prev[i]??[]).filter(x=>x!==opt.label)):[opt.label];return next;})}/><span>{opt.label}{opt.description&&<small className="meta"> — {opt.description}</small>}</span></label>)}{p.custom&&<input aria-label="Custom answer" placeholder="Your answer" value={custom[i]??""} onChange={e=>setCustom(prev=>({...prev,[i]:e.target.value}))}/>}</fieldset>)}<div className="inline-actions"><button className="secondary" disabled={busy||disabled} onClick={()=>void act({kind:"question",decision:"cancel",expectedRevision:item.revision})}>Cancel</button><button className="primary" disabled={busy||disabled||finalAnswers.some(row=>row.length===0)} onClick={()=>void act({kind:"question",decision:"answer",expectedRevision:item.revision,answers:finalAnswers})}>Answer</button></div></>{error&&<p role="alert" className="error">{error}</p>}</div>;
}
const pendingLabels:Record<PendingOperation["kind"],string>={send:"message",queue:"queued message",fork:"fork",project:"project change","project-creation":"new project","schedule-creation":"new schedule","fresh-thread":"new thread","home-refresh":"Home refresh"};
export function ThreadView({host,threadId,visit,showChanges,openFile,draft,setDraft,clearSubmittedDraft,removed,openBranch,artifactNames,nameArtifact,notice,clearNotice,markRead,requestedAction,consumeAction,focused,jump,consumeJump,openThreadLink,openPage,openDashboard,openBot,embedded=false}:{
  visit?:ActivityVisit;showChanges:()=>void;openFile:(rootId:string,path:string,line:number)=>void;
  host:HostStatus;threadId:string;draft:ConversationInput;setDraft:(value:ConversationInput|((current:ConversationInput)=>ConversationInput))=>void;
  clearSubmittedDraft:(original:ConversationInput)=>void;
  removed:()=>void;openBranch:(id:string,result?:ForkResponse,notice?:string,replaceSource?:boolean)=>void;
  artifactNames:Record<string,string>;nameArtifact:(id:string,name:string)=>void;notice?:string;clearNotice:()=>void;markRead:(seq:number)=>void;requestedAction?:{kind:ThreadRowAction;token:string};consumeAction:(token:string)=>void;
  /** Menu and keyboard commands act on the focused pane only. */
  focused:boolean;jump?:ThreadJump&{token:string};consumeJump:(token:string)=>void;
  openThreadLink:OpenThreadLink;
  openPage:(page:PageLocation)=>void;
  openDashboard?:()=>void;
  openBot?:(botId:string)=>void;
  /** Embedded inside Bots view where the parent header already displays the Bot name. */
  embedded?:boolean;
}) {
  const serverId=host.serverId,qc=useQueryClient();
  const timelineElement=useRef<HTMLDivElement>(null);
  const seenSeq=useRef<number|null>(null);
  const [newActivity,setNewActivity]=useState(false);
  const [awayFromBottom,setAwayFromBottom]=useState(false);
  const [lastContext,setLastContext]=useState<{sessionId:string|null;model:string|null;used:number;total:number}|null>(null);
  const [headerMenu,setHeaderMenu]=useState(false);
  const [contextOpen,setContextOpen]=useState(false);
  const [dragging,setDragging]=useState(false);
  const [sendMenu,setSendMenu]=useState(false);
  const [showQueueControls,setShowQueueControls]=useState(false);
  const arrived=useRef(false);
  const executionRef=useRef<HTMLSpanElement>(null);
  const [visitNotice,setVisitNotice]=useState("");
  const composerRef=useRef<HTMLDivElement>(null);
  const [operationBusy,setOperationBusy]=useState(false);
  const [uploading,setUploading]=useState(false);
  const uploadLock=useRef(false);
  const busy=operationBusy||uploading;
  const [error,setError]=useState("");
  const [pending,setPending]=useState<PendingOperation|null>(null);
  const [pendingBubble,setPendingBubble]=useState<PendingMessageBubble|null>(null);
  const [receiptReady,setReceiptReady]=useState(false);
  const [queueRetry,setQueueRetry]=useState<QueueEnqueueRequest|null>(null);
  const [dialog,setDialog]=useState<"settings"|"details"|"references"|"branches"|"interactions"|null>(null);
  const [detailsAction,setDetailsAction]=useState<ThreadDetailsAction>();
  const consumedAction=useRef<string|undefined>(undefined);
  const [forkPlan,setForkPlan]=useState<ForkPlan|null>(null);
  const operationLock=useRef(false);
  useEffect(()=>{
    let active=true;
    setPendingBubble(null);
    void window.nexus.pendingSend(serverId,threadId).then(result=>{
      if(!active)return;
      if(result.ok){setPending(result.value);setReceiptReady(true);}
      else setError(result.message);
    }).catch(()=>{if(active)setError("Unable to check pending sends.");});
    return()=>{active=false;};
  },[serverId,threadId]);
  const {snapshot,timeline,timelineKey,following:nearBottom,streamState,refresh,readSnapshot}=useThreadSync(host,threadId,jump?.messageId);
  const allowed=streamState!=="revoked"&&retainsData(snapshot.error)&&retainsData(timeline.error);
  const data=allowed?snapshot.data:undefined,page=allowed?timeline.data:undefined,activeTurn=currentRunningTurn(data),running=!!activeTurn;
  const botHomeId=data?.conversation.botRole==="home"?data.conversation.botId??null:null;
  const unreadFrom=useBotHomeSeen(host,botHomeId,data);
  // A replaced Home is archived. Refetch the Bot so its chat moves to the new one.
  const replacedHome=data?.conversation.botRole==="home"&&!!data.conversation.archivedAt;
  useEffect(()=>{if(replacedHome&&host.state==="connected")void qc.invalidateQueries({queryKey:[...hostKey(host),"bots"]});},[replacedHome,host.state,serverId,threadId,qc]);
  const replacedHomeBots=useQuery({
    queryKey:[...hostKey(host),"bots","list"],
    enabled:replacedHome&&!embedded&&host.state==="connected"&&!!botHomeId,
    staleTime:0,
    retry:false,
    queryFn:()=>window.nexus.call(serverId,"listBots").then(unwrap)
  });
  const replacedHomeBot=botHomeId?replacedHomeBots.data?.bots.find(bot=>bot.id===botHomeId)??null:null;
  const offlineFloor=useRef<number|null>(null);
  if(host.state!=="connected")offlineFloor.current=Math.max(offlineFloor.current??0,snapshot.dataUpdatedAt);
  const writeReady=host.state==="connected"&&allowed&&snapshot.isSuccess&&(offlineFloor.current===null||snapshot.dataUpdatedAt>offlineFloor.current);
  if(writeReady)offlineFloor.current=null;
  const settings=data?.aiSettings.effective;
  const verifyingVisit=!!visit&&!arrived.current&&(!snapshot.isFetchedAfterMount||!timeline.isFetchedAfterMount);
  const target=data?.workTarget, projectId=target?.projectId??undefined;
  const targets=useQuery({queryKey:["host",host.serverId,host.deviceId,"worktrees",projectId],enabled:!!projectId&&host.state==="connected",queryFn:()=>window.nexus.call(serverId,"listProjectWorktrees",projectId!).then(unwrap),staleTime:15000});
  const worktree=targets.data?.worktrees.find(w=>w.rootId===target?.rootId);
  const rootName=worktree?.branch??targets.data?.roots.find(r=>r.rootId===target?.rootId)?.label;
  useEffect(()=>{if(!embedded&&!visit&&data&&receiptReady&&!data.conversation.archivedAt&&page?.blocks.length===0)composerRef.current?.querySelector("textarea")?.focus();},[embedded,!!data,receiptReady,page?.blocks.length]);
  const viewingLatest=!page?.hasMoreNewer;
  const history=useThreadHistory({host,threadId,queryKey:timelineKey,page,feed:timelineElement,following:nearBottom,hold:verifyingVisit,opensAtMessage:jump?.messageId});
  useEffect(()=>{
    if(!page||!data||verifyingVisit)return;
    // A merged older range keeps the older watermark until the range is read again.
    if(page.latestSeq<data.latestSeq){void timeline.refetch({cancelRefetch:false});return;}
    if(viewingLatest&&nearBottom.current){setNewActivity(false);markRead(page.latestSeq);}
  },[page,data?.latestSeq,viewingLatest,verifyingVisit]);
  // A reply that arrived while this pane was out of sight is read once it is in front again.
  useEffect(()=>{if(focused&&!verifyingVisit&&viewingLatest&&nearBottom.current&&page&&page.latestSeq>=(data?.latestSeq??0))markRead(page.latestSeq);},[focused]);
  useEffect(()=>{
    if(data?.latestSeq===undefined)return;
    if(seenSeq.current!==null&&data.latestSeq>seenSeq.current&&(!viewingLatest||!nearBottom.current))setNewActivity(true);
    seenSeq.current=data.latestSeq;
  },[data?.latestSeq,viewingLatest]);
  useEffect(()=>{
    if(!data)return;
    const used=data.executionContext?.usedTokens,total=data.executionContext?.windowTokens,sessionId=data.conversation.executionHeadSessionId??null;
    const model=data.executionContext?.model??data.aiSettings.effective.model;
    if(typeof used==="number"&&typeof total==="number"&&total>0)setLastContext({sessionId,model,used,total});
    else setLastContext(old=>old&&old.sessionId===sessionId&&old.model===model&&(!total||old.total===total)?old:null);
  },[data?.conversation.executionHeadSessionId,data?.executionContext?.model,data?.aiSettings.effective.model,data?.executionContext?.usedTokens,data?.executionContext?.windowTokens]);
  useEffect(()=>{const focus=()=>{if(!verifyingVisit&&viewingLatest&&nearBottom.current&&page&&page.latestSeq>=(data?.latestSeq??0))markRead(page.latestSeq);};window.addEventListener("focus",focus);return()=>window.removeEventListener("focus",focus);},[page,viewingLatest,data?.latestSeq,markRead,verifyingVisit]);
  const branches=useQuery({queryKey:[...threadKey(host,threadId),"branches"],enabled:host.state==="connected"&&!!data&&host.info?.capabilities.forks===true,queryFn:()=>window.nexus.call(serverId,"listBranches",threadId).then(unwrap),refetchInterval:30000,retry:false});
  const nodes=branches.data?.branches??[];
  const parent=nodes.find(node=>node.relation==="parent"),self=nodes.find(node=>node.relation==="self");
  const childLinks=(messageId:number|null)=>nodes.filter(node=>node.relation==="child"&&node.forkBoundaryMessageId===messageId).map(node=><button key={node.conversationId} className="branch-link" onClick={()=>openBranch(node.conversationId)}><GitBranch size={13}/>Branch · {node.title||"Untitled"}</button>);
  const actions=inputActions(data,draft);
  const primary=actions[0];
  const {editable,canSubmit,canAttach:attachmentAllowed}=composerAccess({data,receiptReady,writeReady,operationBusy,uploading,pending});
  const canSend=canSubmit&&dialog!=="settings"&&hasInput(draft);
  const canAttach=attachmentAllowed&&host.info?.capabilities.artifacts===true&&draft.artifactIds.length<20;
  const changeDraft=(next:ConversationInput)=>setDraft(current=>editDraft(current,draft,next));
  const begin=()=>{if(!writeReady||operationLock.current||uploadLock.current)return false;operationLock.current=true;setOperationBusy(true);setError("");return true;};
  const end=()=>{operationLock.current=false;setOperationBusy(false);};
  const submittedDraft=useRef<{requestId:string;input:ConversationInput}|null>(null);
  const settleDraft=(requestId:string)=>{
    const submitted=submittedDraft.current;
    if(submitted?.requestId===requestId){
      clearSubmittedDraft(submitted.input);clearNotice();submittedDraft.current=null;
    }else if(hasInput(draft)){
      setError("The original input was accepted. Review the retained draft before sending again.");
    }
  };
  const readPending=async()=>{
    const result=await window.nexus.pendingSend(serverId,threadId).catch(()=>null);
    if(result?.ok){setPending(result.value);setReceiptReady(true);return result.value;}
    setReceiptReady(false);
    return undefined;
  };
  const entries=page?buildTimeline(page.blocks):[];
  const unreadKey=unreadStartKey(entries,botHomeId?unreadFrom:null,page?.hasMoreOlder??false);
  const showPendingBubble=shouldRenderPendingBubble(entries,pendingBubble,viewingLatest);
  const showPendingSpinner=shouldShowPendingSpinner(pendingBubble);
  const suppressPendingBanner=shouldSuppressPendingBanner(pendingBubble,entries,viewingLatest);
  useEffect(()=>{
    if(!pendingBubble||pendingBubble.phase!=="accepted")return;
    if(hasCanonicalPendingMessage(entries,pendingBubble)||shouldClearAcceptedBubble(entries,pendingBubble,page?.latestSeq??null)){
      setPendingBubble(null);
    }
  },[entries,pendingBubble,page?.latestSeq]);
  const pendingMessage:ConversationMessage|null=pendingBubble?{
    messageId:-1,conversationId:threadId,inContext:false,turnId:null,direction:"inbound",kind:"user",phase:pendingBubble.phase,
    text:pendingBubble.text,fileRefs:pendingBubble.fileRefs,artifactIds:pendingBubble.artifactIds,
    ...(pendingBubble.invocations?.length?{invocations:pendingBubble.invocations}:{}),
    mediaUrls:[],sourceConversationId:null,sourceMessageId:null,committedSeq:null,revision:0,createdAt:"",updatedAt:""
  }:null;
  const settleSend=async(status:string,requestId:string)=>{
    if(status==="accepted"){
      settleDraft(requestId);setPending(null);history.toLatest();
      setPendingBubble(prev=>prev&&prev.clientRequestId===requestId?{...prev,phase:"accepted",submitting:false}:prev);
    }else if(status==="rejected"){
      setPending(null);setPendingBubble(prev=>prev&&prev.clientRequestId===requestId?null:prev);
      setError("The host rejected the input. Your draft has been kept.");
    }else{
      setPendingBubble(prev=>prev&&prev.clientRequestId===requestId?{...prev,phase:"uncertain",submitting:false}:prev);
      setError("Input delivery is not confirmed. Check the original request.");
    }
    await refresh();
  };
  const enqueue=async(body:QueueEnqueueRequest)=>{
    const record:PendingOperation={kind:"queue",requestId:body.clientRequestId,deviceId:host.deviceId};
    setPending(record);setQueueRetry(body);
    try{
      const result=unwrap(await window.nexus.call(serverId,"enqueueInput",threadId,body));
      settleDraft(body.clientRequestId);setPending(null);setQueueRetry(null);
      if(result.item.status==="failed"||result.item.status==="uncertain")setError("Queue registration confirmed; inspect its execution status.");
      await refresh();
    }catch(e){
      const current=await readPending();
      if(current===null)setQueueRetry(null);
      setError((e as Error).message+(current===null?"":" Check or retry the original registration."));
      await refresh();
    }
  };
  const createFresh=async(record:PendingOperation)=>{
    if(record.kind!=="fresh-thread"||record.sourceRevision===undefined)return;
    setPending(record);
    try{
      const result=unwrap(await window.nexus.call(serverId,"createFreshThread",threadId,record.sourceRevision,record.requestId));
      if(isFreshThreadCommand(draft))clearSubmittedDraft(draft);
      setPending(null);clearNotice();void refresh();
      openBranch(result.conversation.conversationId,undefined,result.sourceArchived?undefined:"The previous thread was kept because it could not be archived.",result.sourceArchived);
    }catch(error){
      await readPending();setError((error as Error).message);void refresh();
    }
  };
  const refreshHome=async(record:PendingOperation)=>{
    if(!botHomeId)return;
    setPending(record);
    try{
      const result=unwrap(await window.nexus.call(serverId,"refreshBotHome",botHomeId,threadId,record.requestId));
      if(threadCommand(draft,true)?.name==="refresh")clearSubmittedDraft(draft);
      setPending(null);clearNotice();void refresh();
      void qc.invalidateQueries({queryKey:[...hostKey(host),"bots"]});
      if(!embedded)openBranch(result.homeConversationId,undefined,undefined,true);
    }catch(error){
      await readPending();setError((error as Error).message);void refresh();
    }
  };
  const retryHomeRefresh=async()=>{
    if(pending?.kind!=="home-refresh"||pending.deviceId!==host.deviceId||!botHomeId||!begin())return;
    try{await refreshHome(pending);}finally{end();}
  };
  const retryFresh=async()=>{
    if(pending?.kind!=="fresh-thread"||pending.deviceId!==host.deviceId||!begin())return;
    try{await createFresh(pending);}finally{end();}
  };
  const [aside,setAside]=useState<SideQuestion|null>(null);
  const askAside=async(question:string)=>{
    const id=crypto.randomUUID(),base={id,threadId,question};
    setAside({...base,status:"asking"});
    let next:SideQuestion;
    try{next={...base,status:"answered",answer:unwrap(await window.nexus.call(serverId,"askSideQuestion",threadId,question)).answer};}
    catch(e){next={...base,status:"failed",error:(e as Error).message};}
    // A closed or replaced question never reappears.
    setAside(current=>current?.id===id?next:current);
  };
  const forkAside=async(question:string)=>{
    if(!data)return;
    const outcome=await submitFork({boundary:{kind:"latest",expectedSeq:data.latestSeq},intent:{kind:"fork",text:question},clientRequestId:crypto.randomUUID()});
    if(outcome.state==="success")setAside(null);else if(outcome.message)setError(outcome.message);
  };
  const send=async(action:ComposerAction)=>{
    if(!canSend||!data||!actions.includes(action)||operationLock.current||uploadLock.current)return;
    // Once admitted, a side question does not hold the Thread lock.
    if(action==="btw"){
      const command=threadCommand(draft,!!botHomeId);
      if(command?.name==="btw"){clearSubmittedDraft(draft);void askAside(command.question);}
      return;
    }
    if(!begin())return;
    const requestId=crypto.randomUUID();
    if(action==="refresh"){
      try{await refreshHome({kind:"home-refresh",requestId,deviceId:host.deviceId});}
      finally{end();}
      return;
    }
    if(action==="new"){
      try{await createFresh({kind:"fresh-thread",requestId,deviceId:host.deviceId,sourceRevision:data.conversation.attrRevision});}
      finally{end();}
      return;
    }
    if(action==="fork"){
      end();clearSubmittedDraft(draft);prepareFork("fork");
      return;
    }
    if(action==="compact"){
      try{unwrap(await window.nexus.call(serverId,"compactThread",threadId,requestId));clearSubmittedDraft(draft);await refresh();}
      catch(e){setError((e as Error).message);await refresh();}finally{end();}
      return;
    }
    submittedDraft.current={requestId,input:draft};
    try{
      if(action==="queue"){
        await enqueue({clientRequestId:requestId,
          expectedSettings:{...data.aiSettings.effective,revision:data.aiSettings.revision},input:draft});
      }else{
        const baselineLastMessageId=page&&!page.hasMoreNewer?(page.blocks.at(-1)?.lastId??0):null;
        const baselineLatestSeq=page&&!page.hasMoreNewer?page.latestSeq:null;
        setPending({kind:"send",requestId,deviceId:host.deviceId});
        setPendingBubble({
          clientRequestId:requestId,phase:"sending",submitting:true,
          text:draft.text,fileRefs:draft.fileRefs,artifactIds:draft.artifactIds,
          ...(draft.invocations?.length?{invocations:draft.invocations}:{}),
          baselineLastMessageId,baselineLatestSeq
        });
        if(viewingLatest){
          requestAnimationFrame(()=>{
            const node=timelineElement.current;
            if(node)node.scrollTop=node.scrollHeight;
          });
        }
        try{const result=unwrap(await window.nexus.call(serverId,"sendMessage",threadId,requestId,draft,action));await settleSend(result.status,requestId);}
        catch(e){
          const current=await readPending();
          if(current===null)setPendingBubble(prev=>prev&&prev.clientRequestId===requestId?null:prev);
          else setPendingBubble(prev=>prev&&prev.clientRequestId===requestId?{...prev,phase:"uncertain",submitting:false}:prev);
          setError((e as Error).message+(current===null?"":" Check the original request before sending again."));
          await refresh();
        }
      }
    }finally{end();}
  };
  const check=async()=>{
    if(!pending||pending.kind==="fork"||pending.kind==="fresh-thread"||pending.kind==="home-refresh"||!begin())return;
    try{
      if(pending.kind==="queue"){
        const receipt=unwrap(await window.nexus.call(serverId,"getQueueRequest",threadId,pending.requestId));
        settleDraft(pending.requestId);setPending(null);setQueueRetry(null);
        if(receipt.item.status==="failed"||receipt.item.status==="uncertain")setError("Queue registration confirmed; inspect its execution status.");
        await refresh();
      }else{
        const receipt=unwrap(await window.nexus.call(serverId,"getSendRequest",threadId,pending.requestId));
        if(sendReceiptDisposition(receipt)==="abandoned"){
          setPending(null);setPendingBubble(prev=>prev&&prev.clientRequestId===pending.requestId?null:prev);
          setError("The unresolved request was abandoned. Its draft has been kept.");await refresh();
        }else await settleSend(receipt.status,pending.requestId);
      }
    }catch(e){setError((e as Error).message+" Delivery has not been confirmed.");}
    finally{end();}
  };
  const forget=async()=>{
    if(!pending||!begin())return;
    const requestId=pending.requestId;
    try{if(unwrap(await window.nexus.forgetPending(serverId,threadId,requestId))){await readPending();setPendingBubble(prev=>prev&&prev.clientRequestId===requestId?null:prev);setQueueRetry(null);await refresh();}}
    catch(e){setError((e as Error).message);}finally{end();}
  };
  const retryQueue=async()=>{
    if(pending?.kind!=="queue"||!queueRetry||queueRetry.clientRequestId!==pending.requestId||!begin())return;
    try{await enqueue(queueRetry);}finally{end();}
  };
  const prepareFork=(kind:ForkPlan["kind"],message?:ConversationMessage)=>{
    if(!writeReady||!data||pending||busy||!receiptReady||!host.info?.capabilities.forks)return;
    setError("");setForkPlan({kind,message,seq:data.latestSeq});
  };
  const submitFork=async(request:ForkRequest):Promise<{state:"success"|"rejected"|"pending"|"choose-input";message?:string;candidates?:RegenerateCandidate[]}>=>{
    if(!begin())return {state:"pending",message:"Another request is in progress."};
    setPending({kind:"fork",requestId:request.clientRequestId,deviceId:host.deviceId});
    try{
      const outcome=unwrap(await window.nexus.call(serverId,"createFork",threadId,request));
      setPending(null);
      if(outcome.kind==="choose-input"){void refresh();return {state:"choose-input",candidates:outcome.candidates};}
      const result=outcome.result;
      setForkPlan(null);void refresh();openBranch(result.conversation.conversationId,result,result.sourceArchived===false?"The previous thread was kept because it could not be archived.":undefined);
      return {state:"success"};
    }catch(e){
      const current=await readPending();void refresh();
      return {state:current===null?"rejected":"pending",message:(e as Error).message};
    }finally{end();}
  };
  // Uploads may start while an immutable message is in flight. Keep their
  // lock independent so settling either operation cannot admit another send.
  const beginUpload=()=>{
    if(!canAttach||uploadLock.current||(operationLock.current&&!pending))return false;
    uploadLock.current=true;setUploading(true);return true;
  };
  const endUpload=()=>{uploadLock.current=false;setUploading(false);};
  const attach=async()=>{
    if(!beginUpload())return;
    try{
      const result=unwrap(await window.nexus.attachFile(serverId,threadId));
      if(result){nameArtifact(result.artifactId,result.fileName);setDraft(current=>appendArtifact(current,result.artifactId));}
    }catch(e){setError((e as Error).message);}finally{endUpload();}
  };
  const attachFiles=async(files:File[])=>{
    setDragging(false);
    if(!files.length||!beginUpload())return;
    const remaining=20-draft.artifactIds.length;
    try{
      if(files.length>remaining||files.some(file=>file.size===0||file.size>25*1024*1024))throw new Error("Select up to "+remaining+" non-empty files (25 MiB each).");
      for(const file of files){
        const result=unwrap(await window.nexus.attachBytes({serverId,deviceId:host.deviceId,threadId},file.name,new Uint8Array(await file.arrayBuffer())));
        if(result.conversationId!==threadId||!result.artifactId)throw new Error("Attachment result not confirmed.");
        nameArtifact(result.artifactId,result.fileName);
        setDraft(current=>appendArtifact(current,result.artifactId));
      }
    }catch(e){setError((e as Error).message);}finally{endUpload();}
  };
  const eligibleFork=writeReady&&receiptReady&&!busy&&!pending&&host.info?.capabilities.forks;
  useEffect(()=>{
    if(!writeReady||!requestedAction||consumedAction.current===requestedAction.token||!data||!receiptReady||snapshot.isError)return;
    consumedAction.current=requestedAction.token;consumeAction(requestedAction.token);
    if(busy||pending){setError("Resolve the current operation before changing this thread.");return;}
    if(requestedAction.kind==="fork"){
      if(!eligibleFork){setError("Fork is unavailable for this thread.");return;}
      prepareFork("fork");
    }else{setDetailsAction(requestedAction.kind);setDialog("details");}
  },[requestedAction?.token,!!data,receiptReady,snapshot.isError,busy,pending,eligibleFork,writeReady]);
  const context=data?.executionContext,retained=lastContext?.sessionId===data?.conversation.executionHeadSessionId&&lastContext?.model===(context?.model??settings?.model)&&(!context?.windowTokens||context.windowTokens===lastContext?.total)?lastContext:null;
  const validContext=typeof context?.usedTokens==="number"&&typeof context?.windowTokens==="number"&&context.windowTokens>0;
  const used=validContext?context!.usedTokens:retained?.used,windowTokens=validContext?context!.windowTokens:retained?.total;
  const contextLabel=typeof used==="number"&&typeof windowTokens==="number"&&windowTokens>0?Math.round(used/windowTokens*100)+"%":null;
  const pendingInteraction=data?.interactions.some(i=>i.current&&["pending","open","forwarding","timing_out","uncertain"].includes(i.status));
  const canReview=!verifyingVisit&&data?.interactions.some(i=>i.current&&i.actionable!==false&&i.status===(i.kind==="approval"?"pending":"open"));
  const lastTurn=data?.turns.filter(t=>t.current).reduce<(typeof data.turns)[number]|undefined>((a,b)=>!a||b.updatedAt>a.updatedAt?b:a,undefined);
  const quotaStop=embedded?null:findThreadQuotaStop(data,page);
  const [reviewingQuota,setReviewingQuota]=useState<number|null>(null);
  const quotaWorkGroup=quotaStop?.recentWork;
  const quotaWork=useQuery({
    queryKey:[...threadKey(host,threadId),"quota-work",quotaStop?.failureMessageId,quotaWorkGroup?.lastId,quotaWorkGroup?.revision],
    enabled:host.state==="connected"&&!!quotaWorkGroup&&reviewingQuota===quotaStop?.failureMessageId,
    queryFn:async()=>{
      const {first,last,after}=quotaRecoveryWorkCursor(quotaWorkGroup!);
      return unwrap(await window.nexus.call(serverId,"getTimelineWork",threadId,first,last,after));
    },
    retry:false
  });
  const lastQuotaWork=quotaStop&&quotaWork.data?lastReportedQuotaWork(quotaStop,quotaWork.data.messages):null;
  const openRequest=data?.interactions.find(i=>i.current&&["pending","open","forwarding","timing_out","uncertain"].includes(i.status));
  // Why the Thread needs the user, in the order they can act on it.
  const attention=data?.recoveryRequired?"Recovery required":openRequest?(openRequest.kind==="approval"?"Approval needed":"Question for you"):pending?"Unconfirmed "+pendingLabels[pending.kind]:null;
  const execution=attention?attention:running?"Running":quotaStop?"Quota stop":lastTurn?.status==="failed"?"Failed":lastTurn?.status==="interrupted"?"Interrupted":lastTurn?.status==="unknown"?"Unknown":lastTurn?.status==="completed"?"Completed":data?"Idle":"Loading";
  const [requests,setRequests]=useState({total:0,hidden:0});
  useEffect(()=>{
    const feed=timelineElement.current,nodes=Array.from(feed?.querySelectorAll("[data-request]")??[]);
    if(!feed||!nodes.length){setRequests({total:0,hidden:0});return;}
    const seen=new Map<Element,boolean>();
    // A card counts as seen only when its action row is in view.
    const observer=new IntersectionObserver(entries=>{
      for(const entry of entries)seen.set(entry.target,entry.isIntersecting&&(entry.intersectionRatio>=1||!entry.target.matches(".approval-actions")));
      setRequests({total:nodes.reduce((sum,node)=>sum+(node.querySelectorAll(".approval-item").length||1),0),hidden:nodes.filter(node=>!seen.get(node.querySelector(".approval-actions")??node)).length});
    },{root:feed,threshold:[0,1]});
    for(const node of nodes)observer.observe(node.querySelector(".approval-actions")??node);
    return()=>observer.disconnect();
  },[data?.interactions,!!page]);
  const reviewRequest=()=>{
    const feed=timelineElement.current;if(!feed)return;
    const view=feed.getBoundingClientRect(),nodes=Array.from(feed.querySelectorAll<HTMLElement>("[data-request]"));
    const next=nodes.find(node=>{const box=(node.querySelector(".approval-actions")??node).getBoundingClientRect();return box.top<view.top||box.bottom>view.bottom;})??nodes[0];
    if(!next)return;
    reveal(next);
    // A tall card keeps its decision buttons on screen.
    next.querySelector(".approval-actions")?.scrollIntoView({block:"nearest"});
  };
  useLayoutEffect(()=>{
    const feed=timelineElement.current;
    if(!visit||arrived.current||!feed||!page||!data||verifyingVisit||timeline.isError||snapshot.isError)return;
    arrived.current=true;
    if(!viewingLatest||document.activeElement!==document.body)return;
    const kind=visit.target;
    const latest=(selector:string)=>Array.from(feed.querySelectorAll<HTMLElement>(selector)).at(-1);
    let node:HTMLElement|null|undefined;
    if(data.latestSeq>=visit.seq&&page.latestSeq>=visit.seq){
      if(kind==="question"||kind==="approval")node=feed.querySelector<HTMLElement>('[data-request="'+kind+'"]');
      else if(kind==="attention")node=feed.querySelector<HTMLElement>("[data-request]");
      else if(kind==="failed"&&lastTurn?.status==="failed")node=latest('[data-message-kind="error"]')??executionRef.current;
      else if(kind==="unread"&&(data.latestSeq===visit.seq||data.conversation.activityBucket==="unread"))node=latest('[data-message-kind="assistant"]');
      else if(kind==="running"&&running)node=latest('[data-running="true"]')??executionRef.current;
    }
    if(node)reveal(node);
    else setVisitNotice("Activity changed. Check the current thread before acting.");
  },[visit,verifyingVisit,viewingLatest,data,page,timeline.isError,snapshot.isError,running,lastTurn]);
  const [find,setFind]=useState<{query:string;messageId?:number;token:number}|null>(null);
  const [match,setMatch]=useState<{messageId:number|null;query:string}>({messageId:null,query:""});
  const revealed=useRef<string>("");
  useEffect(()=>{
    if(!jump)return;
    // A Thread link names a message without a search: show it and leave Find closed.
    if(jump.query)setFind(old=>({query:jump.query,messageId:jump.messageId,token:(old?.token??0)+1}));
    revealed.current="";history.showMessage(jump.messageId);consumeJump(jump.token);
  },[jump?.token]);
  const closeFind=()=>{setFind(null);setMatch({messageId:null,query:""});CSS.highlights?.delete("thread-find");composerRef.current?.querySelector("textarea")?.focus();};
  useEffect(()=>()=>{CSS.highlights?.delete("thread-find");},[]);
  useEffect(()=>{
    const feed=timelineElement.current;
    if(!feed||!find)return;
    highlightMatches(feed,match.query);
    const key=match.messageId+"\u0000"+match.query;
    if(match.messageId===null||revealed.current===key)return;
    const node=feed.querySelector<HTMLElement>('[data-message-id="'+match.messageId+'"]');
    // Another input page holds it; the next render reveals it.
    if(!node){if(page&&!page.blocks.some(block=>match.messageId!>=block.id&&match.messageId!<=block.lastId))history.showMessage(match.messageId);return;}
    revealed.current=key;nearBottom.current=false;node.scrollIntoView({block:"center"});
  },[match,page,!!find]);
  const jumpInput=async(messageId:number,direction:"previous"|"next")=>{
    const inputs=page?buildTimeline(page.blocks).flatMap(entry=>entry.kind==="user"?[entry.firstId]:[]):[];
    const loaded=inputs[inputs.indexOf(messageId)+(direction==="previous"?-1:1)];
    try{
      const target=loaded??unwrap(await window.nexus.call(serverId,"getInputTarget",threadId,direction==="previous"?{before:messageId}:{after:messageId})).messageId;
      if(target!==null)history.showMessage(target);
    }catch(e){setError((e as Error).message);}
  };
  const actions_=useRef<(command:string)=>void>(()=>{});
  actions_.current=command=>{
    if(command==="find")setFind(old=>({...old,query:old?.query??"",token:(old?.token??0)+1}));
    else if(command==="review-request")showAttention();
    else if(command==="stop"&&activeTurn&&!busy)void stop();
  };
  useEffect(()=>{
    if(!focused)return;
    const listener=(event:Event)=>actions_.current((event as CustomEvent<string>).detail);
    window.addEventListener("nexus:thread-command",listener);
    return()=>window.removeEventListener("nexus:thread-command",listener);
  },[focused]);
  const stop=async()=>{
    if(!activeTurn||!begin())return;
    try{unwrap(await window.nexus.call(serverId,"abortTurn",threadId,activeTurn.turnId));await refresh();}catch(e){setError((e as Error).message);}finally{end();}
  };
  const showAttention=()=>{
    if(openRequest&&!data?.recoveryRequired){reviewRequest();return;}
    const node=composerRef.current?.querySelector<HTMLElement>(data?.recoveryRequired?".operation-notice button":".pending-operation button:not(:disabled)");
    node?.focus();
  };
  const scopeStatus=host.state==="offline"?"Offline"+(snapshot.dataUpdatedAt?" · synced "+formatMonthDayTime(new Date(snapshot.dataUpdatedAt).toISOString()):""):host.state==="connected"&&data&&streamState!=="connected"?"Reconnecting…":!allowed?"Access or data unconfirmed":snapshot.isError||timeline.isError?"Refresh unconfirmed":!writeReady&&data?"Confirming connection":data?.project?.name??"No project";
  const firstInput=page&&buildTimeline(page.blocks).flatMap(entry=>entry.kind==="user"?[entry.msg.text.trim()]:[])[0];
  // A later part of the history does not name the Thread; the list already knows its first input.
  const listed=navigationRows(qc.getQueriesData<{pages?:{conversations:NavigationConversation[]}[]}>({queryKey:[...hostKey(host),"navigation"]}).flatMap(([,value])=>value?.pages??[])).find(row=>row.conversationId===threadId);
  const threadTitle=data?.conversation.title||data?.conversation.firstUserMessagePreview||listed?.firstUserMessagePreview||(page?.hasMoreOlder?"Thread":firstInput?.replace(/\s+/g," ").slice(0,80)||"New thread");
  const openPageLink:OpenPageLink=link=>{
    const projectId=link.projectId??data?.project?.id;
    if(projectId)openPage({projectId,rootId:link.rootId,path:link.path});
    else setError("This page link does not name a project.");
  };
  return <ThreadLinkContext.Provider value={openThreadLink}><PageLinkContext.Provider value={openPageLink}><div className={"thread-view"+(embedded?" is-embedded":"")}><div className="stable-controls"><header className={"thread-header"+(embedded?" is-embedded":"")}><div className="thread-header-main">{!embedded&&<h1 title={threadTitle}>{threadTitle}</h1>}<span className="meta thread-scope-status" role="status" title={host.name+" · "+scopeStatus+(rootName?" · "+rootName:"")}>{host.name} · {scopeStatus}{rootName?" · "+rootName:""}</span></div><div className="header-actions"><span ref={executionRef} tabIndex={-1} className={"execution-status "+(host.state!=="connected"?"":execution==="Running"?"running":attention?"attention":(execution==="Failed"||execution==="Quota stop")?"failed":execution==="Completed"?"complete":"")}><span className="thread-dot"/>{attention&&host.state==="connected"?<button className="attention-reason" title="Show what needs attention (⌘⇧A)" onClick={showAttention}>{execution}</button>:<>{host.state!=="connected"&&data?"Last: ":""}{execution}</>}</span><div className="popover-anchor"><button className="context-indicator" aria-label="Context usage" title="Context usage" aria-expanded={contextOpen} disabled={!data} onClick={()=>setContextOpen(v=>!v)}>{contextLabel?"Context "+contextLabel:<Gauge size={13} aria-hidden="true"/>}{contextLabel&&!validContext?" · last":""}</button>{contextOpen&&<AnchoredPanel label="Context usage details" close={()=>setContextOpen(false)} className="context-details"><strong>Context usage</strong><small className="meta">{context?.model??settings?.model??"Model unknown"}</small>{contextLabel?<><strong>{contextLabel} used</strong><progress aria-label="Context tokens used" max={windowTokens??undefined} value={used??undefined}/><p>{used?.toLocaleString()} / {windowTokens?.toLocaleString()} tokens</p><small className="meta">{validContext?"Latest reported usage":"Last observed · current measurement unavailable"}</small></>:<p className="meta">Usage has not been reported for this context.</p>}</AnchoredPanel>}</div><div className="popover-anchor"><button className="icon-button" aria-label="Thread actions" aria-expanded={headerMenu} onClick={()=>setHeaderMenu(v=>!v)}><MoreHorizontal size={18}/></button>{headerMenu&&<AnchoredPanel label="Thread actions" className="action-menu" close={()=>setHeaderMenu(false)}><button disabled={!writeReady||!data} onClick={()=>{setHeaderMenu(false);setDialog("branches");}}>Thread branches</button><button disabled={!data} onClick={()=>{setHeaderMenu(false);setDialog("interactions");}}>Approval and question history</button><button disabled={!data||!eligibleFork} onClick={()=>{setHeaderMenu(false);prepareFork("fork");}}>Fork latest history</button><button onClick={()=>{setHeaderMenu(false);void refresh();}}>Refresh thread</button>{data?.queue&&<button onClick={()=>{setShowQueueControls(v=>!v);setHeaderMenu(false);}}>{showQueueControls?"Hide queue controls":"Show queue controls"}</button>}<button disabled={!writeReady||!data||busy||!!pending} onClick={()=>{setHeaderMenu(false);setDetailsAction("rename");setDialog("details");}}>Rename</button><button className="danger-button" disabled={!writeReady||!data||busy||running||!!pending} onClick={()=>{setHeaderMenu(false);setDetailsAction("delete");setDialog("details");}}>Delete thread…</button><button disabled={!writeReady||!data||busy||!!pending} onClick={()=>{setHeaderMenu(false);setDetailsAction(undefined);setDialog("details");}}>Thread details</button></AnchoredPanel>}</div></div></header>
    <GoalStrip goal={data?.goal} disabled={!writeReady} run={async action=>{try{unwrap(await window.nexus.call(serverId,"goalAction",threadId,action));}finally{await refresh();}}}/>
    {visitNotice&&<div className="interaction-banner meta" role="status">{visitNotice}<button onClick={()=>setVisitNotice("")}>Dismiss</button></div>}
    {newActivity&&<div className="new-activity"><button className="secondary" onClick={()=>{setNewActivity(false);history.toLatest();}}>New activity · Latest</button></div>}
    {find&&<FindBar key={find.messageId??"manual"} host={host} threadId={threadId} initialQuery={find.query} initialMessageId={find.messageId} focusToken={find.token} close={closeFind}
      show={(messageId,query)=>setMatch({messageId,query})}/>}
    <div className="timeline" ref={timelineElement} onWheel={e=>history.onWheel(e.deltaY)} onScroll={e=>{history.onScroll();const node=e.currentTarget;setAwayFromBottom(node.scrollHeight-node.scrollTop-node.clientHeight>320);if(!verifyingVisit&&viewingLatest&&nearBottom.current){setNewActivity(false);if(page&&page.latestSeq>=(data?.latestSeq??0))markRead(page.latestSeq);}}}>
      {history.loading&&<div className="history-loading" role="status"><span>Loading {history.loading==="older"?"earlier":"newer"} history…</span></div>}<div className="timeline-inner">
      {history.failed&&<div className="history-nav" role="alert"><button className="secondary" onClick={history.retry}>Could not load {history.failed==="older"?"earlier":"newer"} history · Retry</button></div>}
      {!data&&!page&&(snapshot.isLoading||timeline.isLoading)&&<p className="meta">Loading thread…</p>}{!page&&(snapshot.isError||timeline.isError||!allowed)&&<p role="alert" className="error">Unable to load this thread. Refresh to retry.</p>}
      {parent&&!page?.hasMoreOlder&&<button className="branch-link" onClick={()=>openBranch(parent.conversationId)}><GitBranch size={13}/>Parent thread{parent.title?" · "+parent.title:""}{self?.forkBoundaryMessageId!=null?" (branched here)":""}</button>}
      {!page?.hasMoreOlder&&childLinks(null)}
      {page?.blocks.length===0&&<div className="empty-thread">Start a conversation with your agent.</div>}
      {page&&entries.map(entry=>{if(entry.kind==="work")return <WorkLog key={entryKey(entry)} entry={entry} host={host} threadId={threadId} reveal={match.messageId} names={artifactNames} openFile={openFile}/>;if(botHomeId&&entry.kind==="assistant"&&botSilentReply(entry.msg))return <div key={entryKey(entry)} tabIndex={-1} data-entry={entryKey(entry)} data-first-id={entry.firstId} data-last-id={entry.lastId} data-message-id={entry.msg.messageId} className="bot-no-reply">No reply needed · <time dateTime={entry.msg.createdAt}>{formatMonthDayTime(entry.msg.createdAt)}</time></div>;const inlinedArtifactIds=new Set(extractArtifactRefIds(entry.msg.text));const actions=<div className="message-actions">
        <time className="message-time" dateTime={entry.msg.createdAt}>{formatMonthDayTime(entry.msg.createdAt)}{entry.msg.phase==="unconfirmed"?" · Delivery unconfirmed":entry.msg.phase==="partial"?" · Partial output":""}</time>
        {entry.kind==="user"&&<div className="input-navigation"><button className="icon-button" aria-label="Previous input" title="Previous input" disabled={!page.hasMoreOlder&&page.blocks[0]?.id===entry.firstId} onClick={()=>void jumpInput(entry.firstId,"previous")}><ArrowUp size={13}/></button><button className="icon-button" aria-label="Next input" title="Next input" disabled={!page.hasMoreNewer&&page.blocks.at(-1)?.id===entry.firstId} onClick={()=>void jumpInput(entry.firstId,"next")}><ArrowDown size={13}/></button></div>}
        {entry.kind==="assistant"&&entry.msg.kind==="assistant"&&projectId&&target?.rootId&&host.info?.capabilities.gitDiff&&
          <button className="checkout-link" onClick={showChanges}>View checkout changes</button>}
        <CopyText text={entry.msg.text} label="Copy message" compact/>{host.info?.capabilities.forks&&canForkMessage(data,entry.msg)&&<>
        <button aria-label="Fork from message" className="icon-button" disabled={!eligibleFork} onClick={()=>prepareFork("fork",entry.msg)}><GitBranch size={14}/></button>
        {entry.kind==="user"&&<><button aria-label="Edit input in new thread" className="icon-button" disabled={!eligibleFork} onClick={()=>prepareFork("edit",entry.msg)}><Pencil size={14}/></button><button aria-label="Retry input in new thread" className="icon-button" disabled={!eligibleFork} onClick={()=>prepareFork("retry",entry.msg)}><RotateCcw size={14}/></button></>}
        {entry.kind==="assistant"&&<button aria-label="Regenerate answer in new thread" className="icon-button" disabled={!eligibleFork} onClick={()=>prepareFork("regenerate",entry.msg)}><RotateCcw size={14}/></button>}
      </>}</div>;
        const live=isLiveReply(entry);
        return <article key={entryKey(entry)} tabIndex={-1} data-entry={entryKey(entry)} data-first-id={entry.firstId} data-last-id={entry.lastId} data-message-id={entry.msg.messageId} data-message-kind={entry.msg.kind} data-running={entry.kind==="assistant"&&entry.running} className={"message "+entry.kind}>{entry.kind==="assistant"&&!live&&<strong className="message-source">{entry.msg.kind==="error"?"Error":entry.msg.kind==="assistant"?"Agent reply":"Agent output"}</strong>}{entry.kind==="automated"?<AutomatedInput message={entry.msg} revealed={match.messageId===entry.msg.messageId}>{actions}</AutomatedInput>:entry.msg.text&&<Message text={entry.msg.text} allowHtmlPreview={entry.kind==="assistant"&&entry.msg.kind==="assistant"} streaming={entry.kind==="assistant"&&entry.running} artifactContext={{host,message:entry.msg,names:artifactNames}}/>}<InputReferences input={entry.msg} names={artifactNames} includeArtifacts={false} openFile={openFile}/><MessageArtifacts host={host} message={entry.msg} names={artifactNames} excludeIds={inlinedArtifactIds}/>{entry.kind!=="automated"&&!live&&actions}{childLinks(entry.msg.messageId)}</article>;}).flatMap((node,index)=>unreadKey&&entryKey(entries[index]!)===unreadKey?[<div key="unread-divider" className="unread-divider" role="separator" aria-label={botUnreadLabel(unreadFrom!.count)}><span>{botUnreadLabel(unreadFrom!.count)}</span></div>,node]:[node])}
      {showPendingBubble&&pendingBubble&&pendingMessage&&<article className={"message user pending-message"+(pendingBubble.phase==="uncertain"?" uncertain":"")} data-pending-request-id={pendingBubble.clientRequestId} data-pending-phase={pendingBubble.phase} aria-live="polite">{pendingBubble.text&&<Message text={pendingBubble.text} artifactContext={{host,message:pendingMessage,names:artifactNames}}/>}<InputReferences input={pendingMessage} names={artifactNames} includeArtifacts={false} openFile={openFile}/><MessageArtifacts host={host} message={pendingMessage} names={artifactNames} excludeIds={new Set(extractArtifactRefIds(pendingBubble.text))}/>{showPendingSpinner?<div className="pending-message-status"><span className="pending-spinner" role="status" aria-label="Sending"/></div>:pendingBubble.phase==="uncertain"?<div className="pending-message-status"><span className="meta">Delivery unconfirmed</span></div>:null}</article>}
      <div>{groupApprovals((data?.interactions??[]).filter(i=>i.kind==="approval")).map(group=><ApprovalCard key={group[0]!.capabilities?.group??interactionViewKey(group[0]!)} scope={[host.name,data?.project?.name,rootName].filter(Boolean).join(" · ")} items={group} disabled={!writeReady||busy||snapshot.isError||verifyingVisit}
        resolve={async(id,body)=>{
          if(!canResolveInteraction(readSnapshot(),id,body))throw new Error("The request changed. Review its current state.");
          if(!begin())throw new Error("Another Thread operation is in progress.");
          try{unwrap(await window.nexus.call(serverId,"resolveInteraction",threadId,id,body));}
          finally{try{await refresh();}finally{end();}}
        }}/>)}{data?.interactions.filter(i=>i.kind==="question").map(i=><InteractionCard key={interactionViewKey(i)} item={i} disabled={!writeReady||busy||snapshot.isError||verifyingVisit}
        resolve={async(id,body)=>{
          if(!canResolveInteraction(readSnapshot(),id,body))throw new Error("The request changed. Review its current state.");
          if(!begin())throw new Error("Another Thread operation is in progress.");
          try{unwrap(await window.nexus.call(serverId,"resolveInteraction",threadId,id,body));}
          finally{try{await refresh();}finally{end();}}
        }}/>)}</div>
    </div></div>
    <div className={"composer-wrap "+(dragging?"attachment-dragging":"")} ref={composerRef}
      onDragOver={e=>{if(e.dataTransfer.types.includes("Files")){e.preventDefault();e.dataTransfer.dropEffect=canAttach?"copy":"none";if(canAttach)setDragging(true);}}}
      onDragLeave={e=>{if(!(e.relatedTarget instanceof Node)||!e.currentTarget.contains(e.relatedTarget))setDragging(false);}}
      onDrop={e=>{if(e.dataTransfer.types.includes("Files")){e.preventDefault();void attachFiles(Array.from(e.dataTransfer.files));}}}>
      {pendingInteraction&&!(canReview&&!requests.hidden)&&<div className="interaction-banner">{canReview?<button className="secondary" onClick={reviewRequest}>{requests.total>1?"Review pending requests ("+requests.total+")":"Review pending request"}</button>:<span className="meta" role="status">Request pending. No action available.</span>}</div>}
      {(awayFromBottom||!viewingLatest)&&!newActivity&&<button className="scroll-latest" aria-label="Scroll to bottom" title="Scroll to bottom" onClick={()=>history.toLatest(true)}><ArrowDownToLine size={16}/></button>}
      {dragging&&<div className="attachment-drop-label">Attach files to {host.name}</div>}
      {data&&host.info?.capabilities.queue&&(showQueueControls||data.queue?.items.length||data.queue?.paused)?<QueuePanel host={host} threadId={threadId} snapshot={data} refresh={refresh} disabled={!writeReady||busy||!!pending}/>:null}
      {aside?.threadId===threadId&&<SideQuestionCard item={aside} close={()=>setAside(null)} retry={()=>void askAside(aside.question)}
        fork={host.info?.capabilities.forks?()=>void forkAside(aside.question):undefined}/>}
      <div className="composer">
        {notice&&<p className="meta">{notice}</p>}
        {error&&<p role="alert" className="error">{error}</p>}
        {!receiptReady&&!busy&&<button className="secondary" disabled={!writeReady} onClick={()=>void readPending()}>Check pending requests</button>}
        {pending&&!suppressPendingBanner&&<div className="pending-operation">
          <CircleAlert size={15} aria-hidden="true"/><p><strong>Sending is paused: a {pendingLabels[pending.kind]} was not confirmed.</strong> {pending.deviceId&&pending.deviceId!==host.deviceId?"Reconnect with the original device connection to resolve it.":pending.kind==="home-refresh"?"Retry to continue in the current Home without replacing it again.":pending.kind==="fresh-thread"?"Retry it; the same new thread is reused if the host already created it.":pending.kind==="fork"?"The branch may or may not exist. Check branches; then dismiss this warning to send again.":"The host may already have it. Check its status before sending again, so it is not sent twice."}</p>
          <div className="inline-actions">
            {pending.kind==="home-refresh"?<button className="secondary" disabled={!writeReady||busy||!botHomeId||pending.deviceId!==host.deviceId} onClick={()=>void retryHomeRefresh()}>Retry refresh</button>:pending.kind==="fresh-thread"?<button className="secondary" disabled={!writeReady||busy||pending.deviceId!==host.deviceId} onClick={()=>void retryFresh()}>Retry same new thread</button>:pending.kind==="fork"?<button className="secondary" disabled={!writeReady||busy} onClick={()=>setDialog("branches")}>Check branches</button>:<button className="secondary" disabled={!writeReady||busy||!!pending.deviceId&&pending.deviceId!==host.deviceId} onClick={()=>void check()}>Check {pending.kind==="queue"?"queue registration":"send status"}</button>}
            {pending.kind==="queue"&&queueRetry?.clientRequestId===pending.requestId&&<button className="secondary" disabled={!writeReady||busy} onClick={()=>void retryQueue()}>Retry same registration</button>}
            {pending.kind!=="fresh-thread"&&pending.kind!=="home-refresh"&&<button className="secondary" disabled={!writeReady||busy} onClick={()=>void forget()}>Dismiss warning…</button>}
          </div>
        </div>}
        {quotaStop&&<details className="operation-notice" key={quotaStop.failureMessageId} onToggle={event=>setReviewingQuota(event.currentTarget.open?quotaStop.failureMessageId:null)}>
          <summary><strong>Stopped by usage quota · {BACKEND_LABELS[quotaStop.backend].full}{quotaStop.model?" · "+quotaStop.model:""}</strong></summary>
          {quotaStop.resetAt&&<p>Provider-reported reset <time dateTime={quotaStop.resetAt}>{formatMonthDayTime(quotaStop.resetAt)} (local time)</time></p>}
          <p><strong>Last confirmed turn.</strong> {quotaStop.lastCompletedAt?<time dateTime={quotaStop.lastCompletedAt}>{formatMonthDayTime(quotaStop.lastCompletedAt)}</time>:"No completed turn in the available history."} Check the work log for individual operations reported complete.</p>
          {lastQuotaWork&&<p><strong>Latest completion in recent work log.</strong> {lastQuotaWork}</p>}
          <p><strong>Incomplete or unknown.</strong> The stopped turn is incomplete. Check files, attachments and surviving artifacts in history, and verify external actions at their destination before repeating them.</p>
          <p>Continue manually when quota is available, or choose an available model or provider in AI settings before sending the remaining work.</p>
          <div className="inline-actions">
            <button className="secondary" onClick={()=>{
              const failure=timelineElement.current?.querySelector<HTMLElement>(`[data-message-id="${quotaStop.failureMessageId}"]`);
              if(failure)reveal(failure);else history.toLatest(true);
            }}>Review history</button>
            <button className="secondary" disabled={!writeReady||!data||busy||!!pending||running} onClick={()=>setDialog("settings")}>Choose model or provider</button>
            {openDashboard&&<button className="secondary" onClick={openDashboard}>Other threads in Dashboard</button>}
          </div>
        </details>}
        {replacedHome&&embedded&&<div className="operation-notice" role="status"><p>This Bot chat was reset. Switching to the current chat…</p><button className="secondary" disabled={host.state!=="connected"} onClick={()=>void qc.invalidateQueries({queryKey:[...hostKey(host),"bots"]})}>Refresh</button></div>}
        {replacedHome&&!embedded&&<div className="operation-notice" role="status">
          <p>{replacedHomeBots.isSuccess&&!replacedHomeBot?"This Bot was deleted. This conversation is read-only.":"This Bot chat was reset and is read-only. Continue in the current Bot chat."}</p>
          {!(replacedHomeBots.isSuccess&&!replacedHomeBot)&&(botHomeId&&openBot
            ?<button className="secondary" onClick={()=>openBot(botHomeId)}>Open current Bot chat</button>
            :replacedHomeBot?.homeConversationId&&replacedHomeBot.homeConversationId!==threadId
              ?<button className="secondary" onClick={()=>openBranch(replacedHomeBot.homeConversationId!,undefined,undefined,true)}>Open current chat</button>
              :null)}
        </div>}
        {data?.recoveryRequired&&<div className="operation-notice"><p className="error">Execution cannot continue here. Fork committed history into a new thread. Unconfirmed inputs are not resent.</p><button className="secondary" disabled={!eligibleFork} onClick={()=>prepareFork("fork")}>Fork history</button>{!data.conversation.executionClosedAt&&<button className="secondary" disabled={!writeReady||busy||running} onClick={()=>{setDetailsAction("archive");setDialog("details");}}>Archive unresolved work</button>}</div>}
        <InputReferences host={host} input={draft} names={artifactNames} change={changeDraft} disabled={!editable}/>
        <ComposerTextInput host={host} threadId={threadId} botHome={data?.conversation.botRole==="home"} input={draft} change={changeDraft} hasFileScope={!!data?.workTarget?.rootId&&!!data.workTarget.workingDirectory} editable={editable} pasteFiles={canAttach?files=>void attachFiles(files):undefined} submit={()=>{if(canSend&&primary&&primary!=="steer")void send(primary);}}/>
        <div className="composer-bar">
          <div className="inline-actions composer-tools">
            <button className="icon-button" aria-label="Add reference" disabled={!writeReady||!editable} onClick={()=>setDialog("references")}><Plus size={18}/></button>
            {host.info?.capabilities.artifacts&&<button className="icon-button" aria-label="Attach file" disabled={!canAttach} onClick={()=>void attach()}><Paperclip size={16}/></button>}
            <div className="composer-models popover-anchor">
              <button
                className="model-trigger"
                aria-label="AI settings"
                disabled={!writeReady||!data||busy||!!pending||running}
                title={settings?`${BACKEND_LABELS[settings.backend].full} · ${settings.model??"Default model"} · ${settings.reasoningEffort??"Default effort"}`:"AI settings"}
                onClick={()=>setDialog(v=>v==="settings"?null:"settings")}
              >
                <span className="model-label">
                  {settings?`${BACKEND_LABELS[settings.backend].full} · ${(settings.model??"Default").replace(/^[^/]+\//,"")}${settings.reasoningEffort?` · ${settings.reasoningEffort}`:""}`:"AI settings"}
                </span>
                <ChevronDown size={12}/>
              </button>
              {data&&dialog==="settings"&&<ThreadSettings host={host} threadId={threadId} settings={data.aiSettings} close={()=>setDialog(null)} saved={()=>void refresh()}/>}
            </div>
          </div>
          <div className="inline-actions">
            {activeTurn&&<button className="secondary" title="Stop (⌘.)" disabled={!writeReady||busy} onClick={()=>void stop()}><Square size={14}/> Stop</button>}
            {actions.length>1&&<div className="popover-anchor"><button className="icon-button" aria-label="Send options" aria-expanded={sendMenu} onClick={()=>setSendMenu(v=>!v)}><ChevronDown size={16}/></button>{sendMenu&&<AnchoredPanel label="Send options" className="action-menu above" close={()=>setSendMenu(false)}>{actions.slice(1).map(action=><button key={action} disabled={!canSend} onClick={()=>{setSendMenu(false);void send(action);}}>{action==="send"?"Send now":sendLabels[action]}</button>)}</AnchoredPanel>}</div>}
            {primary?<button className="primary" disabled={!canSend} onClick={()=>void send(primary)}><ArrowUp size={17}/>{sendLabels[primary]}</button>:<button className="primary" disabled><ArrowUp size={17}/> Send</button>}
          </div>
        </div>
      </div>
    </div>
    <fieldset className="stable-controls" disabled={!writeReady&&!!data}>
    {data&&dialog==="details"&&<ThreadDetails key={detailsAction??"all"} host={host} snapshot={data} action={detailsAction} close={()=>setDialog(null)} saved={()=>void refresh()} removed={removed}/>}
    {dialog==="references"&&<ReferencePicker host={host} threadId={threadId} input={draft} selected={changeDraft} close={()=>setDialog(null)}/>}
    {dialog==="interactions"&&<InteractionHistory host={host} threadId={threadId} close={()=>setDialog(null)}/>}
    {dialog==="branches"&&<BranchesDialog host={host} threadId={threadId} close={()=>setDialog(null)} open={openBranch}/>}
    {data&&forkPlan&&<ForkDialog host={host} threadId={threadId} snapshot={data} plan={forkPlan} pending={pending?.kind==="fork"} submit={submitFork} close={()=>setForkPlan(null)}/>}
    </fieldset>
  </div></div></PageLinkContext.Provider></ThreadLinkContext.Provider>;
}
