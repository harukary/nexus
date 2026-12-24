import {useState} from "react";
import {useInfiniteQuery} from "@tanstack/react-query";
import {ArrowUp,ChevronRight,Folder} from "lucide-react";
import {unwrap,type HostStatus} from "../shared/bridge";
import {hostKey} from "./Navigation";

/** Chooses one of the host's allowed folders. Choosing does not register a Project. */
export function FolderPicker({host,initial,select}:{host:HostStatus;initial?:string;select:(path:string)=>void}){
  const [path,setPath]=useState(initial);
  const folders=useInfiniteQuery({
    queryKey:[...hostKey(host),"folders",path],
    queryFn:({pageParam})=>window.nexus.call(host.serverId,"listProjectFolders",path,pageParam).then(unwrap),
    initialPageParam:undefined as string|undefined,
    getNextPageParam:page=>page.nextCursor??undefined
  });
  const page=folders.data?.pages[0];
  const entries=folders.data?.pages.flatMap(p=>p.entries)??[];
  return <div className="folder-picker" role="group" aria-label="Choose working directory">
    <div className="folder-location"><button className="secondary" disabled={!page?.parentPath} onClick={()=>setPath(page?.parentPath??undefined)}><ArrowUp size={14}/> Up</button><span className="path-tail" title={page?.currentPath??"Allowed roots"}><bdi dir="ltr">{page?.currentPath??"Allowed roots"}</bdi></span><button className="primary" disabled={!page?.currentPath||folders.isError} onClick={()=>select(page!.currentPath!)}>Use this folder</button></div>
    <div className="folder-list">
      {folders.isLoading&&<p className="empty-small">Loading folders…</p>}
      {folders.isError&&<p className="error">Unable to load folders. <button onClick={()=>void folders.refetch()}>Retry</button></p>}
      {!page?.currentPath&&page?.roots.map(root=><button key={root} className="folder-row" onClick={()=>setPath(root)}><Folder size={16}/><span>{root}</span><ChevronRight size={14}/></button>)}
      {entries.map(entry=><button key={entry.path} className="folder-row" onClick={()=>setPath(entry.path)}><Folder size={16}/><span>{entry.name}</span><ChevronRight size={14}/></button>)}
      {page?.currentPath&&!entries.length&&!folders.isLoading&&<p className="empty-small">No subfolders</p>}
      {folders.hasNextPage&&<button disabled={folders.isFetchingNextPage} onClick={()=>void folders.fetchNextPage()}>Load more</button>}
    </div>
  </div>;
}
