import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ConversationMessage, ConversationSnapshot, ForkResponse, RegenerateCandidate } from "@nexus/client/types";
import { unwrap, type ForkRequest, type HostStatus } from "../shared/bridge";
import { threadKey } from "./useThreadSync";
import { Modal } from "./Modal";
import { InputReferences } from "./ComposerInput";
import { GitBranch } from "lucide-react";

export type ForkPlan={kind:"fork"|"edit"|"retry"|"regenerate";message?:ConversationMessage;seq:number};
export function ForkDialog({host,threadId,snapshot,plan,close,submit,pending}:{host:HostStatus;threadId:string;snapshot:ConversationSnapshot;plan:ForkPlan;close:()=>void;submit:(request:ForkRequest)=>Promise<{state:"success"|"rejected"|"pending"|"choose-input";message?:string;candidates?:RegenerateCandidate[]}>;pending:boolean}){
  const [text,setText]=useState(plan.message?.text??"");
  const original=snapshot.workTarget;
  const [root,setRoot]=useState(original?.rootId??"");
  const [busy,setBusy]=useState(false);
  const [request,setRequest]=useState<ForkRequest|null>(null);
  const [error,setError]=useState("");
  const [candidates,setCandidates]=useState<RegenerateCandidate[]>([]);
  const [candidate,setCandidate]=useState<number|null>(null);
  const lock=useRef(false);
  const projectId=original?.projectId;
  const worktrees=useQuery({
    queryKey:["host",host.serverId,host.deviceId,"worktrees",projectId],
    queryFn:()=>window.nexus.call(host.serverId,"listProjectWorktrees",projectId!).then(unwrap),
    enabled:!!projectId&&plan.kind==="fork"
  });
  const validTarget=!projectId||root===original?.rootId||!!worktrees.data?.roots.some(r=>r.rootId===root&&r.access==="read_write");
  const create=async()=>{
    if(lock.current)return;
    if(!request&&(!validTarget))return;
    const choice=candidates.find(c=>c.messageId===candidate);
    if(!request&&candidates.length&&!choice)return;
    const body:ForkRequest=request??{
      ...(choice?{boundary:{kind:"beforeInput" as const,messageId:choice.messageId,revision:choice.revision}}:plan.kind==="regenerate"?{}:{boundary:plan.message?{kind:plan.kind==="fork"?"afterMessage" as const:"beforeInput" as const,messageId:plan.message.messageId,revision:plan.message.revision}:{kind:"latest" as const,expectedSeq:plan.seq}}),
      intent:choice?{kind:"retry"}:plan.kind==="regenerate"?{kind:"regenerate",assistantMessageId:plan.message!.messageId}:plan.kind==="edit"?{kind:"edit",text}:plan.kind==="retry"?{kind:"retry"}:{kind:"fork"},
      clientRequestId:crypto.randomUUID(),
      ...(plan.kind==="fork"&&projectId&&root!==original?.rootId?{target:{rootId:root}}:{})
    };
    lock.current=true;setBusy(true);setRequest(body);setError("");
    try{
      const outcome=await submit(body);
      if(outcome.state==="rejected"||outcome.state==="choose-input")setRequest(null);
      if(outcome.state==="choose-input"){setCandidates(outcome.candidates??[]);setCandidate(null);}
      if(outcome.message)setError(outcome.message);
    }finally{setBusy(false);lock.current=false;}
  };
  const title=plan.kind==="edit"?"Edit in new thread":plan.kind==="retry"?"Retry in new thread":plan.kind==="regenerate"?"Regenerate in new thread":"Fork thread";
  return <Modal title={title} close={close} busy={busy}>
    <p className="meta">{plan.kind==="fork"?"Creates a new thread from the selected committed history. The original thread and its queue are not modified.":"Continues from the selected input in a replacement thread. The original thread is archived, or kept if it still has pending work."}</p>
    <p className="meta">Workspace files are not automatically restored.</p>
    {plan.kind==="edit"?<textarea aria-label="Edited input" value={text} maxLength={200000} rows={6} disabled={busy||!!request} onChange={e=>setText(e.target.value)}/>:plan.message&&<div className="fork-preview">{plan.message.text}</div>}
    {plan.message&&<InputReferences input={plan.message}/>}
    {candidates.length>0&&<fieldset><legend>Choose input to retry</legend><p className="meta">Multiple inputs contributed to this answer. Select the exact input; its history will remain unchanged.</p>{candidates.map(c=><label className="option" key={c.messageId}><input type="radio" name="regenerate-input" value={c.messageId} checked={candidate===c.messageId} disabled={busy||!!request} onChange={()=>setCandidate(c.messageId)}/><span>{c.textPreview||"Input "+c.messageId}<small className="meta"> · {new Date(c.createdAt).toLocaleString()}</small></span></label>)}</fieldset>}
    {projectId&&plan.kind==="fork"&&<label className="field">Worktree<select aria-label="Fork worktree" disabled={busy||!!request} value={root} onChange={e=>setRoot(e.target.value)}>
      {!worktrees.data?.roots.some(r=>r.rootId===original.rootId)&&<option value={original.rootId}>{original.rootId} (current)</option>}
      {worktrees.data?.roots.filter(r=>r.access==="read_write").map(r=><option key={r.rootId} value={r.rootId}>{r.label}</option>)}
    </select></label>}
    {root!==original?.rootId&&<p className="meta">The new thread will use a different checkout. Only committed conversation history is copied.</p>}
    {request&&pending&&<p className="meta">The result is not confirmed. Retry uses the same request ID and exact original input.</p>}
    {error&&<p role="alert" className="error">{error}</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>{request?"Close":"Cancel"}</button><button className="primary" disabled={busy||(!request&&(!validTarget||!!candidates.length&&candidate===null||(plan.kind==="edit"&&!text.trim()&&!plan.message?.invocations?.length)))} onClick={()=>void create()}><GitBranch size={15}/>{request?"Retry same request":title}</button></div>
  </Modal>;
}
const relations={parent:"Parent",self:"Current thread",sibling:"Sibling",child:"Child"};
export function BranchesDialog({host,threadId,close,open}:{host:HostStatus;threadId:string;close:()=>void;open:(id:string,result?:ForkResponse)=>void}){
  const list=useQuery({queryKey:[...threadKey(host,threadId),"branches"],queryFn:()=>window.nexus.call(host.serverId,"listBranches",threadId).then(unwrap)});
  return <Modal title="Thread branches" close={close}>
    {list.isLoading&&<p className="meta">Loading branches…</p>}
    {list.isError&&<p className="error">Could not load branches. <button onClick={()=>void list.refetch()}>Retry</button></p>}
    {list.data?.branches.map(branch=><button key={branch.conversationId} className={"completion-row"+(branch.conversationId===threadId?" current-branch":"")} aria-current={branch.conversationId===threadId?"true":undefined} disabled={branch.conversationId===threadId} onClick={()=>{open(branch.conversationId);close();}}><GitBranch size={15}/><span><strong>{branch.title||"Untitled thread"}</strong><small>{relations[branch.relation]}{branch.forkIntent?" · "+branch.forkIntent:""}</small></span></button>)}
    {list.data?.branches.length===0&&<p className="meta">No branches</p>}
  </Modal>;
}
