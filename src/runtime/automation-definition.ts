import {createHash} from "node:crypto";
import type {CronJobEntry} from "../storage/types.js";

/** The exact definition, excluding mutable claim and scheduling metadata. */
function definitionBody(job:CronJobEntry) {
  return {name:job.name,enabled:job.enabled,schedule:job.schedule,target:job.target,
    message:job.message,deleteAfterRun:job.deleteAfterRun,probe:job.probe,condition:job.condition,actionOptions:job.actionOptions,
    // Omitted by JSON when unset, so existing revision hashes are unchanged.
    decision:job.decision};
}

export function serializeAutomationDefinition(job:CronJobEntry):string {
  return JSON.stringify({...definitionBody(job),eventTrigger:job.eventTrigger});
}

export function cronJobConfigVersion(job:CronJobEntry):string{
  // Keep the established hash domain for existing run receipts and idle candidates.
  // Renaming the trigger must not invalidate pending work or manual request identities.
  const legacy=job.eventTrigger?{...job.eventTrigger,kind:"hook"}:undefined;
  return createHash("sha256").update(JSON.stringify({...definitionBody(job),hook:legacy})).digest("hex");
}

/** Historical snapshots are immutable evidence; expose the canonical name on read. */
export function parseAutomationDefinitionSnapshot(json:string):unknown{
  const value=JSON.parse(json);
  if(value&&typeof value==="object"&&value.hook?.kind==="hook"){
    const {hook,...body}=value;
    return {...body,eventTrigger:{...hook,kind:"event"}};
  }
  return value;
}
