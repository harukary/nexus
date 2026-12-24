import type {RestartRuntimeStateEntry,EventLogEntry} from "../storage/types.js";
import type {HostUpdate} from "../storage/host-repository.js";

export type MaintenanceKind="restart"|"update";
export type RestartStartupOperation={requestId:string;operationKind:MaintenanceKind;scheduled:boolean};
const requestIdPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** Identify a requested operation, not an arbitrary process start or recovery. */
export function startupOperation(previous:RestartRuntimeStateEntry,latestSchedule:EventLogEntry|undefined,update:HostUpdate|null):RestartStartupOperation|null{
  const requestId=previous.requestId;
  if(!requestId||!requestIdPattern.test(requestId)||previous.state==="idle"||previous.state==="failed"){
    // Preparation does not acquire a restart generation. Its durable update
    // reservation still needs an interrupted receipt if the process dies.
    return update&&["building","draining","restarting"].includes(update.state)&&requestIdPattern.test(update.operationId)
      ?{requestId:update.operationId,operationKind:"update",scheduled:false}:null;
  }
  let matchingSchedule=false;
  try{
    const payload=JSON.parse(latestSchedule?.payloadJson??"{}");
    matchingSchedule=latestSchedule?.eventType==="system.restart_scheduled"&&payload.requestId===requestId;
  }catch{/* Unreadable evidence is not a successful restart. */}
  return {requestId,operationKind:update?.operationId===requestId?"update":"restart",
    scheduled:previous.state==="restarting"&&matchingSchedule};
}

/** Called only after the new host has completed startup. Update success also
 * requires the existing verified target-revision receipt. */
export function startupOutcome(operation:RestartStartupOperation,update:HostUpdate|null):"completed"|"interrupted"{
  if(!operation.scheduled)return "interrupted";
  return operation.operationKind==="update"&&!(update?.operationId===operation.requestId&&update.state==="completed")
    ?"interrupted":"completed";
}
