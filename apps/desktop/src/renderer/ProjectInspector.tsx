import { formatMonthDayTime } from "@nexus/client/time";
import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, GitBranch, GitPullRequest, CircleDot, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { GitHubItemKind, GitHubWorkResult, WorktreeOperationRequest } from "@nexus/client/types";
import { unwrap, type HostStatus, type PendingOperation } from "../shared/bridge";
import { Modal } from "./Modal";
import {Message} from "./Markdown";

type Props={host:HostStatus;projectName:string;projectId:string;tab:"issues"|"pulls"|"worktrees";openThread:(id:string,draft?:string)=>void};
// Same wording as the Mobile worktree sheet.
const errorLabels:Record<string,string>={
  worktree_removal_not_allowed:"This checkout cannot be removed here.",
  worktree_referenced:"Used by a thread, task, or saved history.",
  worktree_dirty:"Contains local changes or untracked/ignored files.",
  worktree_status_unavailable:"Checkout status could not be verified.",
  worktree_revision_conflict:"The checkout changed. Refresh before removing it.",
  worktree_branch_invalid:"Invalid Git branch name.",
  worktree_destination_exists:"A folder already exists at the destination.",
  worktree_creation_failed:"Git did not confirm creation. Inspect the checkout list.",
  worktree_operation_interrupted:"The host restarted before recording the outcome.",
  worktree_operation_unconfirmed:"The operation outcome could not be confirmed."
};
const errorLabel=(code:string)=>errorLabels[code]??code;
function PendingProjectOperation({host,projectId,pending,refresh,openThread}:{host:HostStatus;projectId:string;pending:PendingOperation;refresh:()=>Promise<void>;openThread:Props["openThread"]}){
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const query=useQuery({queryKey:["host",host.serverId,host.deviceId,"project-operation",projectId,pending.requestId],
    queryFn:()=>window.nexus.call(host.serverId,"getWorktreeOperation",projectId,pending.requestId).then(unwrap),
    enabled:pending.deviceId===host.deviceId,retry:false,refetchInterval:q=>q.state.data?.status==="running"?1200:false});
  const receipt=query.data;
  const result=receipt?.status==="succeeded"&&receipt.result&&"conversationId" in receipt.result?receipt.result as GitHubWorkResult:null;
  const finish=async(open=false)=>{
    if(busy)return;setBusy(true);setError("");
    try{
      if(receipt&&receipt.status!=="running"&&pending.deviceId===host.deviceId){
        unwrap(await window.nexus.call(host.serverId,"acknowledgeWorktreeOperation",projectId,pending.requestId));
        await refresh();
        if(open&&result)openThread(result.conversationId,result.draft);
      }else if(unwrap(await window.nexus.forgetPending(host.serverId,"project:"+projectId,pending.requestId)))await refresh();
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  };
  return <div className="operation-notice">
    <strong>Project operation</strong><small className="meta">{pending.requestId}</small>
    <p>{receipt?.status??(query.isLoading?"Checking receipt…":"Result not confirmed")}{receipt?.error?" · "+errorLabel(receipt.error):""}</p>
    {pending.deviceId!==host.deviceId&&<p className="error">The original device connection is required.</p>}
    {error&&<p role="alert" className="error">{error}</p>}
    <div className="inline-actions"><button className="secondary" disabled={busy||query.isFetching||pending.deviceId!==host.deviceId} onClick={()=>void query.refetch()}>Check</button>
      {result?<button className="primary" disabled={busy} onClick={()=>void finish(true)}>Open thread</button>:<button className="secondary" disabled={busy||receipt?.status==="running"||query.isFetching} onClick={()=>void finish()}>{receipt&&receipt.status!=="running"?"Acknowledge":"Clear receipt…"}</button>}
    </div>
  </div>;
}
export function ProjectInspector({host,projectName,projectId,tab,openThread}:Props){
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId];
  const [state,setState]=useState<"open"|"closed"|"merged"|"all">("open");
  const [number,setNumber]=useState<number|null>(null);
  const [pending,setPending]=useState<PendingOperation|null>(null);
  const [ready,setReady]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const lock=useRef(false);
  const [creating,setCreating]=useState(false);
  const [branch,setBranch]=useState("");
  const [folder,setFolder]=useState("");
  const [createBranch,setCreateBranch]=useState(true);
  const refresh=async()=>{
    try{setPending(unwrap(await window.nexus.pendingSend(host.serverId,"project:"+projectId)));setReady(true);}
    catch(e){setReady(false);setError((e as Error).message);}
    await qc.invalidateQueries({queryKey:prefix});
  };
  useEffect(()=>{void refresh();},[]);
  const kind:GitHubItemKind=tab==="pulls"?"pulls":"issues";
  const list=useInfiniteQuery({
    queryKey:[...prefix,"github",projectId,kind,state],enabled:tab!=="worktrees",
    queryFn:({pageParam})=>window.nexus.call(host.serverId,"listGitHubItems",projectId,kind,state,pageParam).then(unwrap),
    initialPageParam:1,getNextPageParam:p=>p.nextPage??undefined,retry:false
  });
  const detail=useQuery({queryKey:[...prefix,"github-item",projectId,kind,number],enabled:tab!=="worktrees"&&number!==null,
    queryFn:()=>window.nexus.call(host.serverId,"getGitHubItem",projectId,kind,number!).then(unwrap),retry:false});
  const trees=useQuery({queryKey:[...prefix,"worktrees",projectId],enabled:tab==="worktrees",
    queryFn:()=>window.nexus.call(host.serverId,"listProjectWorktrees",projectId).then(unwrap)});
  const submit=async(work:()=>Promise<unknown>)=>{
    if(lock.current||pending||!ready)return;
    lock.current=true;setBusy(true);setError("");
    try{await work();}catch(e){setError((e as Error).message+" Check the original operation receipt.");}
    finally{await refresh();setBusy(false);lock.current=false;}
  };
  const work=()=>{
    if(!detail.data||number===null)return;
    if(!window.confirm("Create a new thread for "+(kind==="pulls"?"pull request":"issue")+" #"+number+" in "+projectName+" on "+host.name+(kind==="pulls"?"? A dedicated PR checkout will be created.":"?")))return;
    const id=crypto.randomUUID();void submit(()=>window.nexus.call(host.serverId,"workOnGitHubItem",projectId,kind,number,id).then(unwrap));
  };
  const mutateTree=(input:WorktreeOperationRequest)=>void submit(()=>window.nexus.call(host.serverId,"submitWorktreeOperation",projectId,input).then(unwrap));
  return <div className="inspector-content">
    {error&&<p role="alert" className="error">{error}</p>}
    {pending&&<PendingProjectOperation host={host} projectId={projectId} pending={pending} refresh={refresh} openThread={openThread}/>}
    {!ready&&!busy&&<button className="secondary" onClick={()=>void refresh()}>Check pending operations</button>}
    {tab==="worktrees"?<>
      <div className="inspector-toolbar"><strong>Worktrees</strong><button className="icon-button" aria-label="Create worktree" disabled={busy||!!pending||!ready||!trees.data?.canCreate} onClick={()=>setCreating(true)}><Plus size={16}/></button><button className="icon-button" aria-label="Refresh worktrees" onClick={()=>void trees.refetch()}><RefreshCw size={14}/></button></div>
      {trees.isLoading&&<p className="meta">Loading…</p>}{trees.isError&&<p className="error">Worktrees unavailable.</p>}
      {trees.data?.worktrees.map(tree=><div className="inspector-record" key={tree.rootId}><div className="inspector-toolbar"><GitBranch size={14}/><strong>{tree.label}{tree.isPrimary?" (Primary)":""}</strong>{!tree.isPrimary&&<button className="icon-button" aria-label={"Remove worktree "+tree.label} title={tree.removalBlocker?errorLabel(tree.removalBlocker):"Remove worktree"} disabled={busy||!ready||!!pending||!!tree.removalBlocker||!tree.revision} onClick={()=>{if(window.confirm("Remove clean worktree "+tree.label+" on "+host.name+"?"))mutateTree({action:"remove",requestId:crypto.randomUUID(),rootId:tree.rootId,expectedRevision:tree.revision!});}}><Trash2 size={14}/></button>}</div><p className="meta">{tree.branch??tree.head?.slice(0,10)??"No HEAD"} · {tree.dirtyCount===null?"Status unknown":tree.dirtyCount+(tree.dirtyCount===1?" change":" changes")}</p>{tree.removalBlocker&&!tree.isPrimary&&<small className="meta">{errorLabel(tree.removalBlocker)}</small>}</div>)}
      {creating&&<Modal title={"Create worktree · "+host.name} busy={busy} close={()=>setCreating(false)}>
        <label className="field">Branch<input aria-label="Worktree branch" value={branch} maxLength={200} onChange={e=>setBranch(e.target.value)}/></label>
        <label className="field">Folder name<input aria-label="Worktree folder" value={folder} maxLength={100} onChange={e=>setFolder(e.target.value)}/></label>
        <label className="option"><input type="checkbox" checked={createBranch} onChange={e=>setCreateBranch(e.target.checked)}/>Create a new branch</label>
        <button className="primary" disabled={!branch.trim()||!folder.trim()||!!pending||busy||!ready} onClick={()=>{setCreating(false);mutateTree({action:"create",requestId:crypto.randomUUID(),branch:branch.trim(),folderName:folder.trim(),createBranch});}}>Create worktree</button>
      </Modal>}
    </>:<div className="github-workspace"><div className={"github-layout "+(number!==null?"has-selection":"")}>
      <section className="github-list" aria-label={kind==="pulls"?"Pull requests":"Issues"}>
      <select aria-label="GitHub state" value={state} onChange={e=>{setState(e.target.value as typeof state);setNumber(null);}}><option value="open">Open</option><option value="closed">Closed</option>{tab==="pulls"&&<option value="merged">Merged</option>}<option value="all">All</option></select>
      {list.isLoading&&<p className="meta">Loading GitHub…</p>}{list.isError&&<p className="error">GitHub repository or host authentication unavailable. <button onClick={()=>void list.refetch()}>Retry</button></p>}
      {list.data?.pages[0]&&<p className="meta">{list.data.pages[0].repository}</p>}
      {list.data?.pages.flatMap(p=>p.items).map(item=><button className={"completion-row "+(number===item.number?"selected":"")} aria-current={number===item.number?"true":undefined} key={item.number} onClick={()=>setNumber(item.number)}>{kind==="issues"?<CircleDot size={15}/>:<GitPullRequest size={15}/>}<span><strong>#{item.number} {item.title}</strong><small>{item.state} · {item.author??"Unknown"}</small></span></button>)}
      {list.data&&!list.isError&&!list.data.pages.some(page=>page.items.length)&&<p className="meta">No matching items</p>}
      {list.hasNextPage&&<button className="secondary" disabled={list.isFetchingNextPage} onClick={()=>void list.fetchNextPage()}>Load more</button>}

      </section>
      <section className="github-detail" aria-label="GitHub item details">{number!==null?<>
      <div className="inspector-toolbar"><button className="icon-button" aria-label="Back to GitHub items" onClick={()=>setNumber(null)}><ChevronLeft size={16}/></button><strong>#{number}</strong><button className="icon-button" aria-label="Refresh item" onClick={()=>void detail.refetch()}><RefreshCw size={14}/></button></div>
      {detail.isLoading&&<p className="meta">Loading…</p>}{detail.isError&&<p className="error">Item unavailable.</p>}
      {detail.data&&<><h3>{detail.data.title}</h3><p className="meta">{detail.data.repository} · {detail.data.state} · {detail.data.author}</p>
        <button className="primary" disabled={busy||!!pending||!ready} onClick={work}>Work on {kind==="pulls"?"PR":"Issue"}</button>
        {detail.data.changes&&<p className="meta">{detail.data.changes.files} files · +{detail.data.changes.additions} / −{detail.data.changes.deletions}</p>}
        <Message text={detail.data.body||"No description"}/>
        {detail.data.comments.map(comment=><div className="inspector-record" key={comment.id}><strong>{comment.author??"Unknown author"}</strong><small className="meta">{formatMonthDayTime(comment.createdAt)}</small><Message text={comment.body}/></div>)}
      </>}

      </>:<p className="meta github-empty-detail">Select {kind==="pulls"?"a pull request":"an issue"} to read its details.</p>}</section>
    </div></div>}
  </div>;
}
