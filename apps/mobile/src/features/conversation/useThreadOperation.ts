import {useEffect,useRef,useState} from "react";

/** Synchronous admission locks for operations initiated in this mounted
 * Thread view. Server revisions and durable request IDs remain authoritative. */
export function useThreadOperation(active:boolean){
  const visible=useRef(active);visible.current=active;
  const lock=useRef<"send"|"check"|"action"|null>(null);
  const uploadLock=useRef(false);
  const [uploading,setUploading]=useState(false);
  const controlLock=useRef(false);
  const mounted=useRef(true);
  const [busy,setBusy]=useState<typeof lock.current>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const begin=(mode:NonNullable<typeof lock.current>)=>{
    if(!mounted.current||!visible.current||lock.current!==null||uploadLock.current)return false;
    lock.current=mode;setBusy(mode);return true;
  };
  const end=()=>{
    lock.current=null;
    if(mounted.current)setBusy(null);
  };
  // A submitted request owns a snapshot. The next draft can receive files,
  // but a new request cannot start until the entire upload batch settles.
  const beginUpload=()=>{
    if(!mounted.current||!visible.current||uploadLock.current||lock.current==="action")return false;
    uploadLock.current=true;setUploading(true);return true;
  };
  const endUpload=()=>{
    uploadLock.current=false;
    if(mounted.current)setUploading(false);
  };
  // Immediate control actions (stop / interaction resolution) stay usable even
  // while background receipt checks or attachment uploads are in flight.
  const beginControl=()=>{
    if(!mounted.current||!visible.current||controlLock.current)return false;
    controlLock.current=true;return true;
  };
  const endControl=()=>{controlLock.current=false;};
  return {busy,uploading,beginUpload,endUpload,active,begin,end,beginControl,endControl,isBusy:()=>lock.current!==null||uploadLock.current,isMounted:()=>mounted.current,isActive:()=>mounted.current&&visible.current};
}
