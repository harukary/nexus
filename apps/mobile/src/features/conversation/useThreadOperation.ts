import {useEffect,useRef,useState} from "react";

/** One synchronous admission lock for operations initiated in this mounted
 * Thread view. Server revisions and durable request IDs remain authoritative. */
export function useThreadOperation(active:boolean){
  const visible=useRef(active);visible.current=active;
  const lock=useRef<"send"|"check"|"action"|null>(null);
  const controlLock=useRef(false);
  const mounted=useRef(true);
  const [busy,setBusy]=useState<typeof lock.current>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const begin=(mode:NonNullable<typeof lock.current>)=>{
    if(!mounted.current||!visible.current||lock.current!==null)return false;
    lock.current=mode;setBusy(mode);return true;
  };
  const end=()=>{
    lock.current=null;
    if(mounted.current)setBusy(null);
  };
  // Immediate control actions (stop / interaction resolution) stay usable even
  // while background receipt checks or attachment uploads are in flight.
  const beginControl=()=>{
    if(!mounted.current||!visible.current||controlLock.current)return false;
    controlLock.current=true;return true;
  };
  const endControl=()=>{controlLock.current=false;};
  return {busy,active,begin,end,beginControl,endControl,isBusy:()=>lock.current!==null,isMounted:()=>mounted.current,isActive:()=>mounted.current&&visible.current};
}
