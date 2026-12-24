import {useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {unwrap,type HostStatus} from "../shared/bridge";

export function ProjectRootsCard({host}:{host:HostStatus}){
  const qc=useQueryClient(),key=["host",host.serverId,host.deviceId,"project-roots"];
  const query=useQuery({queryKey:key,queryFn:()=>window.nexus.call(host.serverId,"getProjectRoots").then(unwrap),retry:false});
  const [draft,setDraft]=useState<{text:string;base:string[]}|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const roots=query.data?.roots;
  const next=draft?.text.split("\n").map(line=>line.trim()).filter(Boolean)??[];
  const save=async()=>{
    if(!draft||!next.length||busy||!window.confirm(host.name+"\n\nAllow connected devices to browse and add projects under:\n"+next.join("\n")))return;
    setBusy(true);setError("");
    try{qc.setQueryData(key,unwrap(await window.nexus.call(host.serverId,"updateProjectRoots",draft.base,next)));setDraft(null);}
    catch(e){setError((e as Error).message+" Check that each folder exists on the host, then reload.");}
    finally{setBusy(false);}
  };
  return <section className="ui-card">
    <div className="ui-card-header"><h2>Project folders</h2></div>
    <div className="ui-card-body">
      {query.isError&&<p className="error">Project folders unavailable.</p>}
      <label className="field">One folder per line<textarea aria-label="Project folders" rows={3} disabled={!roots||busy} value={draft?.text??roots?.join("\n")??""} onChange={e=>setDraft({text:e.target.value,base:draft?.base??roots!})}/></label>
      <p className="meta">Devices can browse, add and create projects only under these folders.</p>
      {error&&<p className="error" role="alert">{error}</p>}
    </div>
    <div className="ui-card-footer"><div className="ui-card-footer-actions">
      <button className="secondary" disabled={busy} onClick={()=>{setDraft(null);setError("");void query.refetch();}}>Reload</button>
      <button className="primary" disabled={busy||!draft||!next.length} onClick={()=>void save()}>Save</button>
    </div></div>
  </section>;
}
