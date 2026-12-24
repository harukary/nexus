import {useRef,useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import type {ConversationInput,ConversationSummary} from "@nexus/client/types";
import {projectPickerRows} from "@nexus/client/projectNavigation";
import {unwrap,type HostStatus} from "../shared/bridge";
import {hostKey} from "./Navigation";
import {Modal} from "./Modal";
import {emptyInput} from "./ComposerInput";
import {FolderPicker} from "./FolderPicker";

export function NewThreadPicker({hosts,initial,close,created}:{hosts:HostStatus[];initial?:{host:HostStatus;projectId?:string};close:()=>void;created:(host:HostStatus,thread:ConversationSummary,undelivered?:{input:ConversationInput;notice:string})=>void}){
  const qc=useQueryClient();
  const [serverId,setServerId]=useState(initial?.host.serverId??(hosts.length===1?hosts[0]!.serverId:""));
  const [projectId,setProjectId]=useState(initial?.projectId??"");
  const [rootId,setRootId]=useState("");
  const [name,setName]=useState("");
  const [cwd,setCwd]=useState(""),[browsing,setBrowsing]=useState(false);
  const [text,setText]=useState("");
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[uncertain,setUncertain]=useState(false);
  const lock=useRef(false);
  const host=hosts.find(h=>h.serverId===serverId&&h.state==="connected");
  const prefix=host?hostKey(host):["no-host"];
  const projects=useQuery({queryKey:[...prefix,"projects"],enabled:!!host,queryFn:()=>window.nexus.call(host!.serverId,"listProjects").then(unwrap)});
  const project=projects.data?.projects.find(p=>p.id===projectId);
  const targets=useQuery({queryKey:[...prefix,"worktrees",projectId],enabled:!!host&&!!project,queryFn:()=>window.nexus.call(host!.serverId,"listProjectWorktrees",projectId).then(unwrap)});
  const roots=targets.data?.roots.filter(r=>r.access==="read_write")??[];
  const selected=rootId||roots.find(r=>r.isPrimary)?.rootId||"";
  const valid=!!host&&projects.isSuccess&&!projects.isError&&(!projectId||!!project&&targets.isSuccess&&!targets.isError&&roots.some(r=>r.rootId===selected));
  const create=async()=>{
    if(lock.current||!valid||uncertain||!host)return;
    lock.current=true;setBusy(true);setError("");
    try{
      const result=await window.nexus.call(host.serverId,"createConversation",projectId||undefined,projectId?selected:undefined,name.trim()||undefined,projectId?undefined:cwd||undefined);
      if(!result.ok){
        setUncertain(!["validation","unauthenticated","forbidden","not_found","unsupported","limit"].includes(result.kind));
        setError(result.message);return;
      }
      const thread=unwrap(result);
      // The first message goes out right away. Anything unconfirmed stays in the
      // new thread's composer, next to the usual unresolved-send warning.
      let undelivered:{input:ConversationInput;notice:string}|undefined;
      if(text.trim()){
        const input={...emptyInput(),text};
        const sent=await window.nexus.call(host.serverId,"sendMessage",thread.conversationId,crypto.randomUUID(),input,"send").catch(()=>null);
        if(!sent?.ok||sent.value.status!=="accepted")undelivered={input,notice:"The thread was created, but your message was not confirmed."};
      }
      void qc.invalidateQueries({queryKey:prefix});created(host,thread,undelivered);close();
    }catch(e){setError((e as Error).message);setUncertain(true);}
    finally{lock.current=false;setBusy(false);}
  };
  return <Modal title={initial?.projectId&&project?"New thread · "+project.name:"New thread"} close={close} busy={busy} wide>
    <textarea className="new-thread-input" autoFocus aria-label="First message" placeholder="What should the agent do? (leave empty to create a blank thread)" rows={5} value={text} disabled={busy||uncertain} onChange={e=>setText(e.target.value)}
      onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key==="Enter"&&!e.repeat&&!e.nativeEvent.isComposing){e.preventDefault();void create();}}}/>
    <div className="new-thread-where">
    <label className="field">Host<select aria-label="New thread host" value={serverId} disabled={busy||uncertain} onChange={e=>{setServerId(e.target.value);setProjectId("");setRootId("");setCwd("");setBrowsing(false);}}><option value="">Choose host</option>{hosts.map(h=><option value={h.serverId} key={h.serverId} disabled={h.state!=="connected"}>{h.name}</option>)}</select></label>
    {host&&<label className="field">Project<select aria-label="New thread project" value={projectId} disabled={busy||uncertain||!projects.isSuccess||projects.isError} onChange={e=>{setProjectId(e.target.value);setRootId("");}}><option value="">No project</option>{projectPickerRows(projects.data?.projects??[]).map(({project:p,label})=><option value={p.id} key={p.id}>{label}</option>)}</select></label>}
    {project&&<label className="field">Worktree<select aria-label="Worktree" value={selected} disabled={busy||uncertain||!targets.isSuccess||targets.isError} onChange={e=>setRootId(e.target.value)}>{!roots.some(r=>r.rootId===selected)&&<option value={selected}>Choose writable worktree</option>}{roots.map(r=><option key={r.rootId} value={r.rootId}>{r.label}{r.isPrimary?" (Primary)":""}{targets.data?.worktrees.find(w=>w.rootId===r.rootId)?.branch?" · "+targets.data.worktrees.find(w=>w.rootId===r.rootId)!.branch:""}</option>)}</select></label>}
    <label className="field">Name (optional)<input aria-label="Thread name" value={name} maxLength={200} disabled={busy||uncertain} onChange={e=>setName(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)void create();}} placeholder="Named from the first message if empty"/></label>
    </div>
    {host&&!projectId&&<div className="new-thread-folder">
      <span className="meta">Working directory: <span className="path-label">{cwd||"Host default"}</span></span>
      <button className="secondary" disabled={busy||uncertain} aria-expanded={browsing} onClick={()=>setBrowsing(v=>!v)}>{browsing?"Cancel":"Choose folder"}</button>
      {cwd&&!browsing&&<button className="text-button" disabled={busy||uncertain} onClick={()=>setCwd("")}>Use host default</button>}
    </div>}
    {host&&!projectId&&browsing&&<FolderPicker key={host.serverId} host={host} initial={cwd||undefined} select={path=>{setCwd(path);setBrowsing(false);}}/>}
    {projects.isError&&<p className="error">Projects unavailable. <button onClick={()=>void projects.refetch()}>Retry</button></p>}
    {targets.isError&&<p className="error">Worktrees unavailable. <button onClick={()=>void targets.refetch()}>Retry</button></p>}
    {error&&<p role="alert" className="error">{error}</p>}{uncertain&&<p className="meta">Creation result is unconfirmed. Close and check the project's Threads before another creation.</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>{uncertain?"Close":"Cancel"}</button><button className="primary" disabled={!valid||busy||uncertain} onClick={()=>void create()}>{busy?"Creating…":text.trim()?<>Create and send <kbd>⌘↩</kbd></>:"Create thread"}</button></div>
  </Modal>;
}
