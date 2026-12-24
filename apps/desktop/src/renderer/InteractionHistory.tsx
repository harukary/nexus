import {useState} from "react";
import {useInfiniteQuery} from "@tanstack/react-query";
import {approvalTitle} from "@nexus/client/approvalView";
import type {ApprovalInteraction,ConversationInteraction} from "@nexus/client/types";
import {unwrap,type HostStatus} from "../shared/bridge";
import {Modal} from "./Modal";
import {threadKey} from "./useThreadSync";

const en=(_ja:string,value:string)=>value;

/** Each fact keeps its own label so a directory is never read as part of the command. */
export function ApprovalFacts({item}:{item:ApprovalInteraction}){
  const facts=([["Command",item.command],["Detail",item.detail],["Resources",item.resources?.join("\n")],["Working directory",item.cwd],["Files",item.files.join("\n")],["Reason",item.reason]] as const).filter(([,value])=>value);
  if(!facts.length)return <pre>{item.method}</pre>;
  return <dl className="approval-facts">{facts.map(([label,value])=><div key={label}><dt>{label}</dt><dd><pre>{value}</pre></dd></div>)}</dl>;
}

function Entry({item}:{item:ConversationInteraction}){
  return <article className="interaction">
    <div className="approval-head"><strong>{item.kind==="approval"?approvalTitle(item,1,en):"Question"}</strong>
      <small className="meta">{item.status.replaceAll("_"," ")}</small></div>
    {item.kind==="approval"?<ApprovalFacts item={item}/>:item.prompts.map((prompt,index)=><div key={prompt.id}>
      <p>{prompt.question}</p><p className="meta">{item.answers[index]?.join(", ")||"No answer"}</p></div>)}
  </article>;
}

/** Settled approvals and questions, which the timeline no longer shows. */
export function InteractionHistory({host,threadId,close}:{host:HostStatus;threadId:string;close:()=>void}){
  const [kind,setKind]=useState<"approval"|"question">("approval");
  const query=useInfiniteQuery({queryKey:[...threadKey(host,threadId),"interaction-history",kind],enabled:host.state==="connected",
    queryFn:({pageParam})=>window.nexus.call(host.serverId,"getInteractionHistory",threadId,kind,pageParam).then(unwrap),
    initialPageParam:undefined as string|undefined,getNextPageParam:page=>page.nextCursor??undefined});
  const items=query.data?.pages.flatMap(page=>page.interactions)??[];
  return <Modal title="Approval and question history" wide close={close}>
    <div className="inline-actions">{(["approval","question"] as const).map(value=><button key={value} className={kind===value?"primary":"secondary"} aria-pressed={kind===value} onClick={()=>setKind(value)}>{value==="approval"?"Approvals":"Questions"}</button>)}</div>
    <div className="interaction-history">
      {query.isLoading&&<p className="meta">Loading…</p>}
      {query.isError&&<p role="alert" className="error">Unable to read the history. <button className="text-button" onClick={()=>void query.refetch()}>Retry</button></p>}
      {query.data&&!items.length&&<p className="meta">No history</p>}
      {items.map(item=><Entry key={item.id} item={item}/>)}
      {query.hasNextPage&&<button className="secondary" disabled={query.isFetchingNextPage} onClick={()=>void query.fetchNextPage()}>Load older</button>}
    </div>
  </Modal>;
}
