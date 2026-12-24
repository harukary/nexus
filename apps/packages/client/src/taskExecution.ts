import type {TaskExecution} from "@nexus/client/types";
export function taskExecutionTitle(task:TaskExecution):string{
  const selected=task.subagent?.selection;
  if(selected?.kind==="named")return "Subagent · "+selected.name;
  if(selected?.kind==="model")return "Subagent · "+selected.settings.backend+":"+selected.settings.model;
  return "Task "+task.id.slice(0,8);
}
export function taskExecutionStatus(task:TaskExecution):string{
  if(task.status==="failed"&&task.failureCode==="task_cancelled")return "Cancelled";
  if((task.status==="queued"||task.status==="running")&&task.cancelRequestedAt)return "Cancel requested";
  return task.status;
}
export const taskActive=(task:TaskExecution)=>task.status==="running"||task.status==="queued";
export function taskDuration(ms:number|null|undefined):string{
  if(ms==null||!Number.isFinite(ms)||ms<0)return "—";
  if(ms<1000)return Math.floor(ms)+" ms";
  const seconds=Math.floor(ms/1000);
  const h=Math.floor(seconds/3600),m=Math.floor(seconds/60)%60,s=seconds%60;
  return [h?h+"h":null,m||h?m+"m":null,s+"s"].filter(Boolean).join(" ");
}
