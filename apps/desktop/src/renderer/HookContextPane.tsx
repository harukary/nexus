import {useEffect,useRef,useState} from "react";
import {useQuery} from "@tanstack/react-query";
import {ChevronLeft,ChevronRight} from "lucide-react";
import {BACKEND_DISPLAY_ORDER,BACKEND_LABELS,type BackendKind,type HookBackendState,type HookCreateInput} from "@nexus/client/types";
import {hookSummaryLabel,hookRegistrationLabel,hookRegistrationGuidance,hookPublishFeedback,hookPublishLabel,hookRetryTargets,type HookRetry} from "@nexus/client/hookPresentation";
import {unwrap,type ContextScope,type HostStatus} from "../shared/bridge";
import {Modal} from "./Modal";

const originLabel={common:"Common",user:"User",project:"Project"} as const;
function status(row:HookBackendState):string{
  if(row.state==="published")return hookRegistrationLabel();
  if(row.state==="out_of_sync")return row.enabled?"Publish required":"Disabled · removal pending";
  if(row.state==="conflict")return "Configuration conflict";
  if(row.state==="unsupported")return "Not supported";
  return "Disabled";
}
export function HookContextPane({host,scope}:{host:HostStatus;scope:ContextScope}){
  const catalog=useQuery({queryKey:["host",host.serverId,host.deviceId,"hooks",scope],queryFn:()=>window.nexus.call(host.serverId,"listHooks",scope).then(unwrap),retry:false,staleTime:0,
    refetchInterval:query=>query.state.data?.access&&query.state.data.access.status!=="locked"?5000:false});
  const [selected,setSelected]=useState<string|null>(null);
  const [review,setReview]=useState<{id:string;revision:string;digest:string;backends:BackendKind[]}|null>(null);
  const [sourceName,setSourceName]=useState("");
  const [edit,setEdit]=useState<string|null>(null);
  const [creationToken,setCreationToken]=useState<string|null>(null);
  const [retry,setRetry]=useState<HookRetry|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const lock=useRef(false);
  const current=catalog.isError?undefined:catalog.data;
  const item=current?.items.find(row=>row.id===selected);
  const admin=current?.canManage===true&&typeof current.revision==="string";
  const revision=current?.revision;
  const access=current?.access;
  useEffect(()=>{if(!admin){setReview(null);setEdit(null);setCreationToken(null);}},[admin]);
  const source=useQuery({queryKey:["host",host.serverId,host.deviceId,"hook-source",scope,review?.id,review?.digest],
    enabled:!!review&&admin,queryFn:()=>window.nexus.call(host.serverId,"getHookSource",scope,review!.id).then(unwrap),retry:false,staleTime:0,gcTime:0});
  const reviewMatches=!!review&&source.isSuccess&&source.data.digest===review.digest&&revision===review.revision&&item?.digest===review.digest;
  const run=async(operation:()=>Promise<void>,requireManagement=true)=>{
    if(lock.current||(requireManagement&&!admin)||!current)return;
    lock.current=true;setBusy(true);setError("");setNotice("");setRetry(null);
    try{await operation();}
    catch(e){setError((e as Error).message+" Reloaded current state; review before retrying.");}
    finally{await catalog.refetch();lock.current=false;setBusy(false);}
  };
  const publish=(targets?:BackendKind[])=>void run(async()=>{
    if(!revision||!current)return;
    const result=unwrap(await window.nexus.call(host.serverId,"publishHooks",scope,revision,targets));
    const feedback=hookPublishFeedback(current,result,targets);
    setRetry(feedback.retry);
    if(feedback.error)setError(feedback.error);
    else if(feedback.notice)setNotice(feedback.notice);
  });
  const targets=hookRetryTargets(retry,current);
  const publishActions=admin&&<>
    {targets&&<button disabled={busy||catalog.isFetching} onClick={()=>publish(targets)}>{hookPublishLabel(scope.kind,targets)}</button>}
    <button className={targets?"secondary":undefined} disabled={busy||catalog.isFetching} onClick={()=>publish()}>{hookPublishLabel(scope.kind,null)}</button>
  </>;
  // Publishing also reconciles removed packages, even when the catalog is empty.
  return <>
    {catalog.isError?<p className="error" role="alert">Hooks unavailable. <button className="secondary" onClick={()=>void catalog.refetch()}>Retry</button></p>:null}
    {!current&&catalog.isLoading?<p className="meta">Loading…</p>:null}
    {error&&<p className="error" role="alert">{error}</p>}
    {notice&&<p className="meta" role="status">{notice}</p>}
    {current&&!admin&&<p className="meta">Read only · Hook execution is managed by the Host administrator.</p>}
    {current&&access?.status==="pending"&&<div className="inspector-record">
      <p>Approve this device and Context from the Host administrator CLI:</p>
      <pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{"nexusctl hooks access-approve "+access.requestId+" --confirm true"}</pre>
      <button className="secondary" disabled={busy} onClick={()=>void run(async()=>{unwrap(await window.nexus.call(host.serverId,"closeHookAccess",scope));},false)}>Cancel request</button>
    </div>}
    {current&&!admin&&access?.status==="locked"&&<button className="secondary" disabled={busy} onClick={()=>void run(async()=>{unwrap(await window.nexus.call(host.serverId,"requestHookAccess",scope));},false)}>Request management access</button>}
    {admin&&access?.status==="granted"&&<div className="inspector-toolbar"><span className="meta">Temporary Host-approved access</span><button className="secondary" disabled={busy} onClick={()=>void run(async()=>{unwrap(await window.nexus.call(host.serverId,"closeHookAccess",scope));},false)}>Lock</button></div>}
    {item?<div className="hook-detail">
      <button className="secondary" onClick={()=>{setSelected(null);setError("");setNotice("");}}><ChevronLeft size={14}/> Hooks</button>
      <h3 style={{overflowWrap:"anywhere"}}>{item.name}</h3>
      <p className="meta">{originLabel[item.origin]} · {item.definition?.event??"Invalid definition"} · {hookSummaryLabel(item)}</p>
      {item.definition&&<p style={{overflowWrap:"anywhere"}}>{item.definition.description}</p>}
      {item.problem?<p className="error">The package cannot be used. Check hook.json and its local resources.</p>:<>
        {item.definition?.command&&<p className="meta" style={{overflowWrap:"anywhere"}}>{item.definition.command} {item.definition.args?.join(" ")} · {item.definition.timeoutSeconds}s</p>}
        <h3>Backends</h3>
        {item.backends.map(row=>{const guidance=hookRegistrationGuidance(row);return <div className="inspector-record" key={row.backend}>
          <div className="inspector-toolbar"><div style={{minWidth:0}}><strong>{BACKEND_LABELS[row.backend].full}</strong><p className="meta">{status(row)}</p></div>
          {admin&&(row.enabled||item.approval==="approved"&&item.approvedBackends.includes(row.backend)&&row.state!=="unsupported"&&row.state!=="conflict")&&<label className="option"><input type="checkbox" checked={row.enabled} disabled={busy||catalog.isFetching} onChange={e=>{const next=e.target.checked;void run(async()=>{unwrap(await window.nexus.call(host.serverId,"setHookEnabled",scope,item.id,revision!,row.backend,next));});}}/>{row.enabled?"Enabled":"Enable"}</label>}</div>
          {row.state==="conflict"||row.state==="unsupported"?<p className="meta">{row.detail}</p>:guidance?<p className="meta">{guidance}</p>:null}
        </div>;})}
        {item.backends.length===0&&<p className="meta">Native publication unavailable.</p>}
        {admin&&item.digest&&item.definition&&<div className="inspector-toolbar" style={{flexWrap:"wrap"}}>
          <button className="secondary" disabled={busy||catalog.isFetching} onClick={()=>{setSourceName("");setEdit(null);setReview({id:item.id,revision:revision!,digest:item.digest!,backends:item.definition!.backends.filter(backend=>item.backends.some(row=>row.backend===backend&&row.state!=="unsupported"))});}}>Review source</button>
          {item.approval!=="unapproved"&&<button className="secondary" disabled={busy||catalog.isFetching} onClick={()=>{if(window.confirm("Revoke authorization for "+item.name+" on "+host.name+"? Existing registrations will no longer execute it."))void run(async()=>{unwrap(await window.nexus.call(host.serverId,"revokeHook",scope,item.id,revision!));});}}>Revoke approval</button>}
          {publishActions}
        </div>}
      </>}
    </div>:current?<>
      {admin&&<div className="inspector-toolbar" style={{flexWrap:"wrap"}}>
        {current.creationToken&&<button className="secondary" disabled={busy} onClick={()=>setCreationToken(current.creationToken!)}>New Hook</button>}
        {publishActions}
      </div>}
      {!current.items.length?<p className="meta">No Hook packages.</p>:null}
      {(["common","user","project"] as const).map(origin=>{
        const rows=current.items.filter(row=>row.origin===origin);if(!rows.length)return null;
        return <section key={origin}><h3>{originLabel[origin]}</h3>{rows.map(row=><button key={row.id} className="completion-row" onClick={()=>{setSelected(row.id);setError("");setNotice("");}}><span style={{minWidth:0}}><strong>{row.name}</strong><small>{row.definition?.event??"Invalid definition"} · {hookSummaryLabel(row)}</small></span><ChevronRight size={15}/></button>)}</section>;
      })}
      <p className="meta">Hooks run inside a native agent lifecycle. Automation Events are managed separately.</p>
    </>:null}
    {creationToken&&admin&&<NewHookDialog token={creationToken} scope={scope} busy={busy} close={()=>setCreationToken(null)} submit={input=>void run(async()=>{
      const result=unwrap(await window.nexus.call(host.serverId,"createHook",scope,input));
      setCreationToken(null);setSelected(result.id);setNotice("Hook saved, not approved or enabled.");
    })}/>}
    {review&&item&&admin&&<Modal title={"Source · "+item.name+" · "+host.name} close={()=>{if(edit===null||window.confirm("Discard unsaved changes?")){setReview(null);setEdit(null);}}} busy={busy} wide>
      <p>Approved hooks can execute code with Host OS permissions. Review the exact source and select the backends you trust. Approval does not enable or publish it.</p>
      <p className="meta" style={{overflowWrap:"anywhere"}}>Source SHA-256: {review.digest}</p>
      {source.isError?<p className="error">Source unavailable. Close and reopen the review.</p>:source.isLoading?<p className="meta">Loading source…</p>:null}
      {source.data&&<><label className="field">Source file<select disabled={edit!==null||busy} value={sourceName||source.data.files[0]?.name||""} onChange={e=>setSourceName(e.target.value)}>{source.data.files.map(file=><option key={file.name}>{file.name}</option>)}</select></label>
        {(()=>{const data=source.data,file=data.files.find(row=>row.name===(sourceName||data.files[0]?.name));
          if(!file||file.text===null)return <p className="meta">This resource must be inspected on the Host before approval.</p>;
          return edit!==null?<><label className="field">Edit source<textarea rows={12} spellCheck={false} value={edit} onChange={e=>setEdit(e.target.value)}/></label>
            <div className="inspector-toolbar"><button className="secondary" disabled={busy} onClick={()=>setEdit(null)}>Cancel edit</button>
              <button disabled={busy||!reviewMatches||edit===file.text||!data.rootToken||!file.revision} onClick={()=>void run(async()=>{
                unwrap(await window.nexus.call(host.serverId,"saveHookFile",scope,item.id,{rootToken:data.rootToken!,expectedDigest:data.digest,name:file.name,revision:file.revision!,text:edit}));
                setReview(null);setEdit(null);setNotice("Source saved. Changed bytes require a new approval.");
              })}>Save file</button></div></>:<>
              <pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",maxHeight:"32vh",overflow:"auto"}}>{file.text}</pre>
              {data.rootToken&&file.revision&&<button className="secondary" disabled={busy||!reviewMatches} onClick={()=>setEdit(file.text)}>Edit file</button>}
            </>;})()}
      </>}
      <h3>Authorize backends</h3>
      {item.backends.filter(row=>row.state!=="unsupported").map(row=><label className="option" key={row.backend}><input type="checkbox" checked={review.backends.includes(row.backend)} disabled={busy} onChange={e=>setReview({...review,backends:e.target.checked?[...review.backends,row.backend]:review.backends.filter(value=>value!==row.backend)})}/>{BACKEND_LABELS[row.backend].full}</label>)}
      {!reviewMatches&&!source.isLoading&&<p className="error">Source or authorization changed. Reopen the review.</p>}
      <button disabled={busy||edit!==null||!reviewMatches||!review.backends.length||source.data?.files.some(file=>file.text===null)||catalog.isFetching} onClick={()=>void run(async()=>{unwrap(await window.nexus.call(host.serverId,"approveHook",scope,review.id,review.revision,review.digest,review.backends));setReview(null);setNotice("Source approved. Enable the intended backend before publishing.");})}>Approve exact source</button>
    </Modal>}
  </>;
}

function NewHookDialog({token,scope,busy,close,submit}:{token:string;scope:ContextScope;busy:boolean;close:()=>void;submit:(input:HookCreateInput)=>void}){
  const [name,setName]=useState(""),[description,setDescription]=useState(""),[script,setScript]=useState("// Empty output means no opinion.\n");
  const [event,setEvent]=useState<"PreToolUse"|"PostToolUse">("PreToolUse");
  const [backends,setBackends]=useState<BackendKind[]>([]);
  const valid=/^[a-z][a-z0-9_-]{0,63}$/.test(name)&&description.trim()&&backends.length>0;
  return <Modal title="New Hook" busy={busy} close={()=>{if(!name&&!description||window.confirm("Discard draft?"))close();}} wide>
    <p className="meta">{scope.kind==="shared"?"User":"Project"} source · saved unapproved and disabled</p>
    <label className="field">Name<input value={name} onChange={e=>setName(e.target.value)} maxLength={64} placeholder="check-tool"/></label>
    <label className="field">Description<input value={description} onChange={e=>setDescription(e.target.value)} maxLength={500}/></label>
    <label className="field">Event<select value={event} onChange={e=>setEvent(e.target.value as typeof event)}><option>PreToolUse</option><option>PostToolUse</option></select></label>
    <h3>Backends</h3>{BACKEND_DISPLAY_ORDER.map(backend=><label key={backend} className="option"><input type="checkbox" checked={backends.includes(backend)} onChange={e=>setBackends(e.target.checked?[...backends,backend]:backends.filter(value=>value!==backend))}/>{BACKEND_LABELS[backend].full}</label>)}
    <label className="field">Script (Node.js)<textarea rows={10} spellCheck={false} value={script} onChange={e=>setScript(e.target.value)}/></label>
    <button disabled={busy||!valid} onClick={()=>submit({rootToken:token,definition:{name,description,event,command:"node",args:["./hook.mjs"],backends,timeoutSeconds:5},script})}>Create Hook</button>
  </Modal>;
}
