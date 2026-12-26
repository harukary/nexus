import {useState} from "react";
import {useQuery} from "@tanstack/react-query";
import {Check,X} from "lucide-react";
import {unwrap} from "../shared/bridge";

export function LocalSetup({onInstalled}:{onInstalled:()=>Promise<void>}) {
  const requirements=useQuery({queryKey:["local-requirements"],queryFn:()=>window.nexus.localRequirements().then(unwrap),staleTime:0,retry:false,refetchOnWindowFocus:false});
  const [installing,setInstalling]=useState(false);
  const [error,setError]=useState("");
  const ready=Boolean(requirements.data?.every(item=>item.ok));
  const install=async()=>{
    setInstalling(true);setError("");
    try{if(unwrap(await window.nexus.installLocalHost()))await onInstalled();}
    catch(e){setError((e as Error).message);}
    finally{setInstalling(false);}
  };
  return <>
    <h3>Set up this Mac</h3>
    <p className="meta">Installs the Nexus Host, which runs your agents, and connects this app to it. Existing installations are never replaced.</p>
    {requirements.isPending&&<p role="status" className="meta">Checking requirements…</p>}
    {requirements.isError&&<p role="alert" className="meta">Unable to check requirements.</p>}
    <ul className="setup-list">
      {requirements.data?.map(item=><li key={item.id}>
        {item.ok?<Check size={15} aria-label="Ready"/>:<X size={15} aria-label="Missing"/>}
        <div>
          <strong>{item.label}</strong><span className="meta">{item.detail}</span>
          {!item.ok&&item.command&&<span className="setup-fix"><code className="ui-mono">{item.command}</code><button className="secondary" onClick={()=>void window.nexus.copyText(item.command!)}>Copy</button></span>}
          {!item.ok&&item.fix&&<span className="setup-fix"><button className="secondary" onClick={()=>void window.nexus.openExternal(item.fix!)}>Download</button></span>}
        </div>
      </li>)}
    </ul>
    <div className="setup-actions">
      <button className="primary" disabled={!ready||installing} onClick={()=>void install()}>{installing?"Installing…":"Install Nexus Host"}</button>
      <button className="secondary" disabled={requirements.isFetching||installing} onClick={()=>void requirements.refetch()}>Check again</button>
    </div>
    {installing&&<p role="status" className="meta">This can take a few minutes. Keep the app open.</p>}
    {error&&<pre role="alert" className="setup-error">{error}</pre>}
  </>;
}
