import type {DatabaseSync} from "node:sqlite";
import fs from "node:fs";
import type {AutomationExecutionSource} from "./types.js";
import type {BackendKind} from "../backends/contract.js";
import type {SourceWorkTarget} from "./conversation-repository.js";
import type {TurnMetadata} from "../conversations/turn-metadata.js";
import {isWithinRoot} from "../projects/workspace-reader.js";

export type AgentCaller={conversationId:string;taskId?:string|undefined};
export type AgentOperationSource={caller:AgentCaller;automationRunId:string|null};

export function parseAgentSource(value:unknown):AgentOperationSource|null{
  return typeof value==="string"?JSON.parse(value) as AgentOperationSource:null;
}

/** A caller names an execution scope, never a client-selected automation run.
 * Capture the server's attribution before dispatch or queue admission. */
export function captureAgentSource(db:DatabaseSync,workspaceId:string,caller:AgentCaller):AgentOperationSource{
  const thread=db.prepare("SELECT archived_at AS archivedAt,execution_closed_at AS executionClosedAt FROM conversations WHERE workspace_id=? AND conversation_id=?")
    .get(workspaceId,caller.conversationId);
  if(!thread||thread.archivedAt!==null||thread.executionClosedAt!==null)throw new Error("source_conversation_unavailable");
  const source=captureExecutionSource(db,{workspaceId,conversationId:caller.conversationId,
    ...(caller.taskId?{parentTaskId:caller.taskId}:{})});
  return {caller:{conversationId:caller.conversationId,...(caller.taskId?{taskId:caller.taskId}:{})},automationRunId:source?.automationRunId??null};
}

export function parseExecutionSource(value:unknown):AutomationExecutionSource|null{
  return typeof value==="string"?JSON.parse(value) as AutomationExecutionSource:null;
}

/** Capture the actual accepted execution of this generation. A new human
 * start supersedes prior ancestry, but a steer cannot launder it. */
export function captureExecutionSource(db:DatabaseSync,input:{workspaceId:string;conversationId:string;parentTaskId?:string}):AutomationExecutionSource|null{
  const {workspaceId,conversationId,parentTaskId}=input;
  if(parentTaskId){
    const parent=db.prepare(`SELECT execution_source_json AS source FROM tasks
      WHERE workspace_id=? AND conversation_id=? AND id=? AND status IN ('queued','running')`).get(workspaceId,conversationId,parentTaskId);
    if(!parent)throw new Error("automation_parent_task_unavailable");
    // The child belongs to this exact execution, not a later Thread input.
    return parseExecutionSource(parent.source);
  }
  // An unresolved newer send may be the actual caller before native acceptance.
  // Do not attribute its work to a previous accepted human turn.
  const pending=db.prepare(`SELECT r.generation,j.id AS automationRunId,r.agent_source_json AS agentSource FROM conversation_send_requests r
    JOIN conversations c ON c.workspace_id=r.workspace_id AND c.conversation_id=r.conversation_id AND c.generation=r.generation
    LEFT JOIN cron_runs j ON j.workspace_id=r.workspace_id AND j.request_key=r.request_id AND r.actor_id='legacy:cron'
    WHERE r.workspace_id=? AND r.conversation_id=? AND r.status IN ('reserved','uncertain')
      AND c.archived_at IS NULL ORDER BY r.rowid DESC LIMIT 1`).get(workspaceId,conversationId);
  if(pending){
    const agentSource=parseAgentSource(pending.agentSource);
    const runId=typeof pending.automationRunId==="string"?pending.automationRunId:agentSource?.automationRunId??null;
    return runId||agentSource?{
      workspaceId,conversationId,generation:Number(pending.generation),backend:null,backendSessionId:null,turnId:null,
      inputMessageId:null,boundarySeq:0,origin:runId?"cron":"system",automationRunId:runId,
      model:null,requestedModel:null,reasoningEffort:null,workTarget:null
    }:null;
  }
  const row=db.prepare(`SELECT i.generation,i.backend_kind AS backend,i.backend_session_id AS backendSessionId,i.turn_id AS turnId,
    i.message_id AS inputMessageId,COALESCE(i.causal_origin,i.origin) AS origin,i.automation_run_id AS automationRunId,
    t.requested_model AS requestedModel,t.requested_effort AS requestedEffort,t.metadata_json AS metadata,t.work_target_json AS workTarget,
    (SELECT MAX(seq) FROM conversation_events WHERE workspace_id=i.workspace_id AND conversation_id=i.conversation_id) AS boundarySeq
    FROM conversation_inputs i JOIN conversations c ON c.workspace_id=i.workspace_id AND c.conversation_id=i.conversation_id AND c.generation=i.generation
    JOIN conversation_turns t ON t.workspace_id=i.workspace_id AND t.conversation_id=i.conversation_id AND t.generation=i.generation
      AND t.backend_kind=i.backend_kind AND t.backend_session_id=i.backend_session_id AND t.turn_id=i.turn_id
    WHERE i.workspace_id=? AND i.conversation_id=? AND c.archived_at IS NULL
    ORDER BY i.id DESC LIMIT 1`).get(workspaceId,conversationId);
  if(!row){
    const created=db.prepare("SELECT creation_agent_source_json AS agentSource FROM conversations WHERE workspace_id=? AND conversation_id=? AND generation=0 AND archived_at IS NULL")
      .get(workspaceId,conversationId);
    const agentSource=parseAgentSource(created?.agentSource);
    return agentSource?{workspaceId,conversationId,generation:0,backend:null,backendSessionId:null,turnId:null,
      inputMessageId:null,boundarySeq:0,origin:agentSource.automationRunId?"cron":"system",automationRunId:agentSource.automationRunId,
      model:null,requestedModel:null,reasoningEffort:null,workTarget:null}:null;
  }
  const metadata=typeof row.metadata==="string"?JSON.parse(row.metadata) as TurnMetadata:null;
  // Also cover a non-automation input steered into an automation-owned turn.
  const ancestor=db.prepare(`SELECT automation_run_id AS runId FROM conversation_inputs
    WHERE workspace_id=? AND conversation_id=? AND generation=? AND backend_kind=? AND backend_session_id=? AND turn_id=?
      AND automation_run_id IS NOT NULL ORDER BY id LIMIT 1`).get(workspaceId,conversationId,Number(row.generation),String(row.backend),String(row.backendSessionId),String(row.turnId));
  return {
    workspaceId,conversationId,generation:Number(row.generation),backend:row.backend as BackendKind,
    backendSessionId:String(row.backendSessionId),turnId:String(row.turnId),
    inputMessageId:typeof row.inputMessageId==="number"?row.inputMessageId:null,boundarySeq:Number(row.boundarySeq??0),
    origin:String(row.origin),automationRunId:typeof ancestor?.runId==="string"?ancestor.runId:null,
    model:metadata?.model??null,requestedModel:typeof row.requestedModel==="string"?row.requestedModel:null,
    reasoningEffort:metadata?.effort??(typeof row.requestedEffort==="string"?row.requestedEffort:null),
    workTarget:typeof row.workTarget==="string"?JSON.parse(row.workTarget) as SourceWorkTarget:null
  };
}

/** A task's actual cwd may differ from the initiating turn. Attribute a
 * project only inside that captured checkout, never a current binding. */
export function taskExecutionSource(source:AutomationExecutionSource|null,cwd:string):AutomationExecutionSource|null{
  if(!source)return null;
  let workingDir:string;
  try{workingDir=fs.realpathSync.native(cwd);}catch{return {...source,workTarget:null};}
  const target=source.workTarget;
  const workTarget:SourceWorkTarget=target?.projectId&&target.checkoutRoot&&isWithinRoot(target.checkoutRoot,workingDir)?
    {...target,workingDir}:{projectId:null,workingDir};
  return {...source,workTarget};
}

export function currentGoalExecutionSource(db:DatabaseSync,input:{workspaceId:string;conversationId:string}):AutomationExecutionSource|null{
  const row=db.prepare(`SELECT execution_source_json AS source FROM nexus_goals WHERE workspace_id=? AND conversation_id=?
    AND status IN ('active','waiting','paused','blocked','usage_limited') ORDER BY created_at DESC LIMIT 1`).get(input.workspaceId,input.conversationId);
  return parseExecutionSource(row?.source);
}

/** Only server-generated notification keys and committed source records
 * establish attribution. The text of a prompt is never evidence. */
export function continuationExecutionSource(db:DatabaseSync,input:{workspaceId:string;conversationId:string;origin:string;inputKey:string}):AutomationExecutionSource|null{
  const {workspaceId,conversationId,origin,inputKey}=input;
  const readTask=(id:string)=>{
    const row=db.prepare("SELECT execution_source_json AS source FROM tasks WHERE workspace_id=? AND conversation_id=? AND id=?")
      .get(workspaceId,conversationId,id);
    return parseExecutionSource(row?.source);
  };
  if(origin==="task"){
    const match=/^task:([^:]+):(started|finished)$/.exec(inputKey);
    return match?readTask(match[1]!):null;
  }
  if(origin==="goal"){
    const match=/^goal:([^:]+):(\d+):(task|request):([^:]+)$/.exec(inputKey);
    if(!match)return null;
    const row=db.prepare("SELECT execution_source_json AS source FROM nexus_goals WHERE workspace_id=? AND conversation_id=? AND id=? AND generation=?")
      .get(workspaceId,conversationId,match[1]!,Number(match[2]));
    const goal=parseExecutionSource(row?.source);
    const task=match[3]==="task"?readTask(match[4]!):null;
    return task?.automationRunId?task:goal?.automationRunId?goal:task??goal;
  }
  return null;
}
