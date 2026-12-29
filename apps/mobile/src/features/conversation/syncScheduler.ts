import type {ConversationEvent} from "@nexus/client/types";

export type SyncUrgency="immediate"|"throttled";

/** In-progress checkpoints. `partial` and `intermediate` are settled text and stay immediate. */
const PARTIAL_PHASES=new Set<unknown>(["streaming","delta"]);

/** Classifies the events of one connection. Only repeated checkpoints of a reply
 * already announced and Turn metadata may wait; anything else, known or not, may not.
 */
export function createSyncUrgency(){
  const announced=new Set<number>();
  return ({type,payload}:Pick<ConversationEvent,"type"|"payload">):SyncUrgency=>{
    if(type==="turn.metadata")return "throttled";
    const {messageId,phase}=payload;
    if(type!=="message.upserted"||typeof messageId!=="number"||!PARTIAL_PHASES.has(phase))return "immediate";
    if(announced.has(messageId))return "throttled";
    announced.add(messageId);
    return "immediate";
  };
}

/** Single-flight runner with a fixed-deadline throttle. The first throttled
 * request sets the deadline and later ones never move it, so the last update is
 * always flushed. `run` must handle its own errors.
 */
export function createSyncScheduler(run:()=>Promise<void>,throttleMs:number){
  let timer:ReturnType<typeof setTimeout>|null=null;
  let timerDelay=0;
  let inFlight=false;
  let rerun=false;
  let disposed=false;
  const clear=()=>{
    if(timer)clearTimeout(timer);
    timer=null;
  };
  const arm=(delay:number)=>{
    clear();
    timerDelay=delay;
    timer=setTimeout(()=>{timer=null;void start();},delay);
  };
  const start=async()=>{
    if(disposed)return;
    if(inFlight){rerun=true;return;}
    inFlight=true;
    try{
      await run();
    }finally{
      inFlight=false;
      if(rerun){rerun=false;request("immediate");}
    }
  };
  const request=(urgency:SyncUrgency)=>{
    // A pending rerun reads after this request, so it already covers it.
    if(disposed||rerun)return;
    if(urgency==="throttled"){
      if(!timer)arm(throttleMs);
    }else if(inFlight){
      clear();
      rerun=true;
    }else if(!timer||timerDelay>0){
      // Zero delay still folds the frames of one network chunk into one read.
      arm(0);
    }
  };
  const dispose=()=>{disposed=true;clear();};
  return {request,dispose};
}
