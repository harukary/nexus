import {useRef,useState} from "react";
import type {ExternalSkillPreview,ExternalSkillSource,SharedSkill} from "@nexus/client/types";
import {unwrap,type HostStatus} from "../shared/bridge";
import {Modal} from "./Modal";

export function ExternalSkillDialog({host,revision,skill,close,changed}:{host:HostStatus;revision:string;skill?:SharedSkill;close:()=>void;changed:()=>Promise<void>}){
  const installed=skill?.installed;
  const [source,setSource]=useState<ExternalSkillSource>(installed?.source??{kind:"git",location:"",directory:""});
  const [preview,setPreview]=useState<ExternalSkillPreview|null>(null),[selected,setSelected]=useState<string[]>([]);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const lock=useRef(false);
  const [observedRevision]=useState(revision);
  const inspect=async()=>{
    if(lock.current)return;lock.current=true;setBusy(true);setError("");setPreview(null);setSelected([]);
    try{
      const result=unwrap(await window.nexus.call(host.serverId,"previewExternalSkills",source));
      setPreview(result);
      if(installed){const item=result.items.find(item=>item.name===skill?.name&&item.path===installed.path);if(item)setSelected([item.path]);else setError("Original Skill is missing from the source.");}
    }catch(cause){setError((cause as Error).message);}
    finally{lock.current=false;setBusy(false);}
  };
  const apply=async()=>{
    if(lock.current||!preview||!selected.length)return;
    lock.current=true;setBusy(true);setError("");
    try{
      const selections=preview.items.filter(item=>selected.includes(item.path)).map(({name,path,digest})=>({name,path,digest}));
      const result=unwrap(await window.nexus.call(host.serverId,"applyExternalSkills",{source:preview.source,commit:preview.commit,selections,
        expectedRevision:observedRevision,...(skill?{updateName:skill.name}:{}),confirm:true}));
      await changed();
      if(!result.context.published){setPreview(null);setError("Saved, but publication failed. Close and use Publish skills.");}
      else if(Object.values(result.context.runtime).some(state=>state.status==="failed")){setPreview(null);setError("Published, but runtime reload could not be confirmed.");}
      else close();
    }catch(cause){setPreview(null);setError((cause as Error).message+" Review the current catalog.");await changed();}
    finally{lock.current=false;setBusy(false);}
  };
  const updateSource=(next:ExternalSkillSource)=>{setSource(next);setPreview(null);setSelected([]);setError("");};
  return <Modal title={(installed?"Update "+skill?.name:"Import Skills")+" · "+host.name} close={close} busy={busy} wide>
    {!installed&&<label className="field">Source type<select value={source.kind} disabled={busy} onChange={e=>updateSource({...source,kind:e.target.value as ExternalSkillSource["kind"]})}><option value="git">Git repository</option><option value="local">Host directory</option></select></label>}
    <label className="field">Source<input value={source.location} disabled={busy||!!installed} placeholder={source.kind==="git"?"owner/repository":"~/workspace/skills"} onChange={e=>updateSource({...source,location:e.target.value})}/></label>
    {!installed&&<label className="field">Subdirectory (optional)<input value={source.directory} disabled={busy} placeholder="skills" onChange={e=>updateSource({...source,directory:e.target.value})}/></label>}
    <button className="secondary" disabled={busy||!source.location.trim()} onClick={()=>void inspect()}>Preview</button>
    {error&&<p role="alert" className="error">{error}</p>}
    {preview&&<>
      <p className="meta">{installed?"Current: "+(installed.commit??installed.digest).slice(0,12)+" → ":""}{preview.commit?.slice(0,12)??"Local source"}</p>
      {preview.items.filter(item=>!installed||item.path===installed.path&&item.name===skill?.name).map(item=><label key={item.path} className="inspector-record option">
        <input type="checkbox" checked={selected.includes(item.path)} disabled={busy||!!installed} onChange={e=>setSelected(values=>e.target.checked?[...values,item.path]:values.filter(value=>value!==item.path))}/>
        <span><strong>{item.name}</strong><small className="meta">{item.description}</small><small className="meta">{item.path||"."}{installed?" · "+item.digest.slice(0,12):""}</small></span>
      </label>)}
      {preview.rejected.length>0&&<p className="error">Rejected packages: {preview.rejected.join(", ")}</p>}
      <p className="meta">Continue only if you trust the source instructions and scripts.</p>
    </>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>Close</button>{preview&&<button className="primary" disabled={busy||!selected.length} onClick={()=>void apply()}>{installed?"Confirm update":"Install selected Skills"}</button>}</div>
  </Modal>;
}
