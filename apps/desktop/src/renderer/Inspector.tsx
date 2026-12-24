import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { File, RefreshCw, ChevronLeft, GitCommitHorizontal } from "lucide-react";
import { unwrap, type HostStatus } from "../shared/bridge";
import { FileExplorer } from "./FileExplorer";
import { AskBar, useLineSelection, type Ask } from "./lineSelection";
import { MessageSquarePlus } from "lucide-react";
import { ExecutionPane } from "./ExecutionPane";

import {threadKey,useThreadSnapshot} from "./useThreadSync";
import {CodeLine} from "./CodeLine";

const statusNames={"A":"Added","M":"Modified","D":"Deleted","R":"Renamed","?":"Untracked","BIN":"Binary"} as const;
function Changes({host,threadId,rootId,ask,quote}:{host:HostStatus;threadId:string;rootId:string;ask:Ask;quote:(text:string)=>void}) {
  const [path,setPath]=useState<string|null>(null);
  const [view,setView]=useState<"working"|"commits">("working");
  const [commit,setCommit]=useState<string|null>(null);
  const [comparison,setComparison]=useState<"working"|"staged">("working");
  const [offset,setOffset]=useState(0);
  const [revision,setRevision]=useState<string|undefined>();
  const prefix=[...threadKey(host,threadId),"changes",rootId];
  const online=host.state==="connected";
  const status=useQuery({queryKey:[...prefix,"status"],enabled:online,queryFn:()=>window.nexus.call(host.serverId,"getGitStatus",threadId,rootId).then(unwrap),refetchInterval:15000});
  const commits=useQuery({queryKey:[...prefix,"commits"],enabled:online&&view==="commits",queryFn:()=>window.nexus.call(host.serverId,"listGitCommits",threadId,rootId).then(unwrap)});
  const diff=useQuery({queryKey:[...prefix,"diff",path,commit,comparison,offset,revision],enabled:online&&(!!path||!!commit),queryFn:()=>commit?window.nexus.call(host.serverId,"getCommitDiff",threadId,rootId,commit,offset,revision).then(unwrap):window.nexus.call(host.serverId,"getGitDiff",threadId,rootId,path!,comparison,offset,revision).then(unwrap)});
  const retained=(error:unknown)=>!error||error instanceof Error&&"kind" in error&&error.kind==="network";
  const data=retained(diff.error)?diff.data:undefined;
  const selection=useLineSelection([path,commit,comparison,data?.revision,offset].join(":"));
  const [askPath,setAskPath]=useState("");
  // A file reference reads the working tree, so staged and committed diffs are quoted instead.
  const askDiff=(file:string,range?:{start:number;end:number})=>{
    if(!commit&&comparison==="working"){ask({kind:"file",rootId,path:file,...(range?{startLine:range.start,endLine:range.end}:{})});return;}
    const rows=data?.files.find(item=>item.path===file)?.hunks.flatMap(hunk=>hunk.lines).filter(row=>!range||row.newLine!=null&&row.newLine>=range.start&&row.newLine<=range.end)??[];
    const label=(commit?"Commit "+commit.slice(0,10):"Staged")+" · "+file+(range?" · L"+range.start+"–L"+range.end:"");
    quote(label+"\n```diff\n"+rows.slice(0,200).map(row=>(row.type==="add"?"+":row.type==="del"?"-":" ")+row.content).join("\n")+(rows.length>200?"\n…":"")+"\n```\n");
  };
  const open=(name:string,mode:"working"|"staged")=>{setPath(name);setComparison(mode);setOffset(0);setRevision(undefined);};
  return <div className="inspector-content">
    <p className="meta">Git for the entire checkout. Changes may come from other threads or manual edits.</p>
    <div className="inspector-tabs" role="tablist" aria-label="Change views"><button role="tab" aria-selected={view==="working"} onClick={()=>{setView("working");setCommit(null);setPath(null);}}>Working tree</button><button role="tab" aria-selected={view==="commits"} onClick={()=>{setView("commits");setPath(null);setCommit(null);}}>Commits</button></div>
    <div className="inspector-toolbar">{(path||commit)&&<button className="icon-button" aria-label="Back to changes" onClick={()=>{setPath(null);setCommit(null);}}><ChevronLeft size={17}/></button>}<strong title={path??status.data?.branch??""}>{path??commit?.slice(0,10)??status.data?.branch??"Changes"}</strong><button className="icon-button" aria-label="Refresh changes" title={diff.isError||status.isError||commits.isError?"Refresh failed · retry":"Refresh changes"} onClick={()=>{void status.refetch();void commits.refetch();if(path||commit){setOffset(0);setRevision(undefined);if(offset===0&&!revision)void diff.refetch();}}}><RefreshCw size={14}/></button></div>
    {(path||commit)?<>{path&&<div className="ui-segmented" role="group" aria-label="Compared version"><button aria-pressed={comparison==="working"} onClick={()=>open(path,"working")}>Working</button><button aria-pressed={comparison==="staged"} onClick={()=>open(path,"staged")}>Staged</button></div>}
      {!data&&diff.isLoading&&<p className="meta">Loading diff…</p>}{!data&&diff.isError&&<p className="error">Unable to read diff. It may have changed; refresh to restart.</p>}
      {data?.truncated&&<p className="meta">Diff truncated by the host.</p>}
      {data&&(data.isBinary?<p className="meta">Binary change</p>:<>
        {data.files.flatMap(file=>file.hunks.map((hunk,index)=><div className="diff-hunk" key={file.path+":"+index}><div className="diff-header"><span>{commit?file.path+" · ":""}{hunk.header}</span><button className="icon-button" aria-label={"Ask AI about "+file.path} title="Ask AI about this file" onClick={()=>askDiff(file.path)}><MessageSquarePlus size={13}/></button></div>{hunk.lines.map((row,i)=><div key={i} className={"diff-line "+row.type+(row.newLine!=null&&askPath===file.path&&selection.has(row.newLine)?" selected-line":"")}>{row.newLine!=null?<button className="diff-number" aria-label={"Select line "+row.newLine} onClick={e=>{if(askPath!==file.path)selection.clear();setAskPath(file.path);selection.pick(row.newLine!,e.shiftKey&&askPath===file.path);}}>{row.newLine}</button>:<span className="diff-number">{row.oldLine??""}</span>}<span>{row.type==="add"?"+":row.type==="del"?"−":" "}<CodeLine text={row.content} path={file.path}/></span></div>)}</div>))}
        {selection.range&&<AskBar range={selection.range} clear={selection.clear} ask={()=>askDiff(askPath,selection.range!)}/>}
        {!data.files.some(f=>f.hunks.length)&&<p className="meta">No textual changes for this comparison.</p>}
        {(offset>0||data.hasMore)&&<div className="inline-actions"><button className="secondary" disabled={offset===0} onClick={()=>{setRevision(data.revision);setOffset(Math.max(0,offset-250));}}>Previous</button><button className="secondary" disabled={!data.hasMore} onClick={()=>{setRevision(data.revision);setOffset(data.lineOffset+data.lineCount);}}>Next</button></div>}
      </>)}</>:view==="commits"?<>
      {commits.isLoading&&<p className="meta">Loading commits…</p>}{!commits.data&&commits.isError&&<p className="error">Commits unavailable.</p>}
      {commits.data?.commits.map(c=><button className="completion-row" key={c.sha} onClick={()=>{setCommit(c.sha);setOffset(0);setRevision(undefined);}}><GitCommitHorizontal size={15}/><span><strong>{c.subject}</strong><small>{c.shortSha} · {c.author??"Unknown"}</small></span></button>)}
      {commits.data?.commits.length===0&&<p className="meta">No commits</p>}
    </>:<>
      {status.isLoading&&<p className="meta">Loading changes…</p>}{!status.data&&status.isError&&<p className="error">Unable to read Git status.</p>}
      {status.data&&!status.data.isGitRepo&&<p className="meta">Not a Git repository.</p>}
      {status.data?.isGitRepo&&status.data.files.length===0&&<p className="meta">No changes.</p>}
      {status.data?.files.map(file=><button key={file.path} className="folder-row" onClick={()=>open(file.path,file.staged&&!file.unstaged?"staged":"working")}><File size={15}/><span className="change-path" title={file.path}><span>{file.path.split("/").at(-1)}</span>{file.path.includes("/")&&<small><bdi dir="ltr">{file.path.slice(0,file.path.lastIndexOf("/"))}</bdi></small>}</span><small className={"git-status status-"+(file.status==="?"?"new":file.status.toLowerCase())} role="img" aria-label={statusNames[file.status]} title={statusNames[file.status]}>{file.status}</small></button>)}
    </>}
  </div>;
}


export function Inspector({host,threadId,changesRequest,openFile,ask,quote}:{host:HostStatus;threadId:string;changesRequest:{key:string}|null;openFile:(rootId:string,path:string,line:number)=>void;ask:Ask;quote:(text:string)=>void}) {
  const [tab,setTab]=useState<"files"|"changes"|"execution">(changesRequest?"changes":"files");
  const changesTab=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!changesRequest)return;
    setTab("changes");
    changesTab.current?.focus();
  },[changesRequest]);
  const snapshot=useThreadSnapshot(host,threadId);
  const retained=!snapshot.error||snapshot.error instanceof Error&&"kind" in snapshot.error&&snapshot.error.kind==="network";
  const target=retained?snapshot.data?.workTarget:undefined;
  const rootId=target?.rootId;
  const projectId=target?.projectId;
  const targets=useQuery({queryKey:["host",host.serverId,host.deviceId,"worktrees",projectId],queryFn:()=>window.nexus.call(host.serverId,"listProjectWorktrees",projectId!).then(unwrap),enabled:host.state==="connected"&&!!projectId});
  const checkout=targets.data?.worktrees.find(root=>root.rootId===rootId);
  const hasScope=!!rootId&&!!target?.workingDirectory&&host.info?.capabilities.files===true;
  const git=!!projectId&&!!rootId&&host.info?.capabilities.gitDiff===true;
  const tabs=[...(hasScope?["files" as const]:[]),...(git?["changes" as const]:[]),"execution" as const];
  const activeTab=tabs.includes(tab)?tab:tabs[0]!;
  return <fieldset className="stable-controls" disabled={host.state!=="connected"||snapshot.isError}>
    {tabs.length>1&&<div className="inspector-tabs wrap-tabs" role="tablist" aria-label="Inspector sections">{tabs.map(t=><button ref={t==="changes"?changesTab:undefined} key={t} role="tab" aria-selected={activeTab===t} onClick={()=>setTab(t)}>{t==="execution"?"Run":t[0]!.toUpperCase()+t.slice(1)}</button>)}</div>}
    <div className="inspector-scope"><span>{host.state==="offline"?"Offline · last known":snapshot.isError?"Work target unconfirmed":snapshot.data?.project?.name??"No project"}</span>{rootId&&<small title={rootId}>{checkout?.branch??(rootId==="primary"?"Primary checkout":target?.workingDirectory??"Worktree")}</small>}</div>
    {!snapshot.data&&snapshot.isLoading?<p className="empty-small">Loading work target…</p>:!retained||!snapshot.data&&snapshot.isError?<p className="empty-small error">Work target unavailable.</p>:activeTab==="changes"&&git?<Changes key={rootId} host={host} threadId={threadId} rootId={rootId!} ask={ask} quote={quote}/>:activeTab==="execution"&&snapshot.data?<ExecutionPane host={host} threadId={threadId} snapshot={snapshot.data}/>:hasScope?<FileExplorer key={rootId} host={host} scope={{kind:"thread",threadId,rootId:rootId!}} ask={ask} openFile={(path,line)=>openFile(rootId!,path,line)}/>:<p className="empty-small">No file scope is available for this thread.</p>}
  </fieldset>;
}
