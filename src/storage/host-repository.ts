import {APP_WORKSPACE_ID} from "../config/workspace.js";
import type {RestartRuntimeStateEntry,RestartRuntimeStateStatus} from "./types.js";
import type {DatabaseSync} from "node:sqlite";
import type {BackendKind} from "../backends/port.js";

export type PowerSettings={revision:number;keepAwake:boolean;displayAwake:boolean;closedLid:boolean;suspension:string|null};
export type PowerIntent=Pick<PowerSettings,"keepAwake"|"displayAwake"|"closedLid">;
export type HostUpdateState="draining"|"building"|"restarting"|"completed"|"failed"|"interrupted";
export type HostUpdate={operationId:string;sourceRevision:string;targetRevision:string;state:HostUpdateState;failureCode:string|null;startedAt:string;updatedAt:string};
export class HostRepository{
  constructor(private readonly db:DatabaseSync){}
  power():PowerSettings{
    const row=this.db.prepare("SELECT revision,keep_awake AS keepAwake,display_awake AS displayAwake,closed_lid AS closedLid,suspension FROM host_power WHERE id=1").get()!;
    return {revision:Number(row.revision),keepAwake:Boolean(row.keepAwake),displayAwake:Boolean(row.displayAwake),closedLid:Boolean(row.closedLid),suspension:row.suspension as string|null};
  }
  setPower(expectedRevision:number,intent:PowerIntent,resume:boolean):PowerSettings|null{
    const changes=this.db.prepare(`UPDATE host_power SET revision=revision+1,keep_awake=?,display_awake=?,closed_lid=?,
      suspension=CASE WHEN ? OR ?=0 THEN NULL ELSE suspension END WHERE id=1 AND revision=?`)
      .run(Number(intent.keepAwake),Number(intent.displayAwake),Number(intent.closedLid),Number(resume),Number(intent.keepAwake),expectedRevision).changes;
    return changes===1?this.power():null;
  }
  suspendPower(reason:string):PowerSettings{
    this.db.prepare("UPDATE host_power SET suspension=?,revision=revision+1 WHERE id=1 AND keep_awake=1 AND suspension IS NULL").run(reason);
    return this.power();
  }
  getRestartRuntimeState(): RestartRuntimeStateEntry {
    const row = this.db
      .prepare(
        `SELECT generation,
                state,
                request_id AS requestId,
                owner_pid AS ownerPid,
                owner_started_at AS ownerStartedAt,
                started_at AS startedAt,
                deadline_at AS deadlineAt,
                failure_reason AS failureReason,
                updated_at AS updatedAt
         FROM restart_runtime_state
         WHERE id = 1`
      )
      .get() as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error("restart_runtime_state row is missing");
    }
    return this.mapRestartRuntimeState(row);
  }

  updateRestartRuntimeState(input: {
    state: RestartRuntimeStateStatus;
    requestId?: string | null;
    ownerPid?: number | null;
    ownerStartedAt?: string | null;
    startedAt?: string | null;
    deadlineAt?: string | null;
    failureReason?: string | null;
    bumpGeneration?: boolean;
  }): RestartRuntimeStateEntry {
    const current = this.getRestartRuntimeState();
    this.db
      .prepare(
        `UPDATE restart_runtime_state
         SET generation = @generation,
             state = @state,
             request_id = @requestId,
             owner_pid = @ownerPid,
             owner_started_at = @ownerStartedAt,
             started_at = @startedAt,
             deadline_at = @deadlineAt,
             failure_reason = @failureReason,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = 1`
      )
      .run({
        generation: input.bumpGeneration ? current.generation + 1 : current.generation,
        state: input.state,
        requestId: input.requestId ?? null,
        ownerPid: input.ownerPid ?? null,
        ownerStartedAt: input.ownerStartedAt ?? null,
        startedAt: input.startedAt ?? null,
        deadlineAt: input.deadlineAt ?? null,
        failureReason: input.failureReason ?? null
      });
    return this.getRestartRuntimeState();
  }

  recoverRestartRuntimeState(input: {
    ownerPid: number;
    ownerStartedAt: string;
    failureReason: string;
  }): RestartRuntimeStateEntry | null {
    const current = this.getRestartRuntimeState();
    if (current.state === "idle") {
      return null;
    }
    return this.updateRestartRuntimeState({
      state: "idle",
      requestId: null,
      ownerPid: input.ownerPid,
      ownerStartedAt: input.ownerStartedAt,
      startedAt: null,
      deadlineAt: null,
      failureReason: input.failureReason
    });
  }

  /** One durable deadline decision for health, providers and admission.
   * Startup reads the unmodified row separately to correlate a new runtime. */
  refreshRestartRuntimeState():RestartRuntimeStateEntry{
    const current=this.getRestartRuntimeState();
    const expired=(state:RestartRuntimeStateEntry)=>
      (state.state==="draining"||state.state==="restarting")&&
      state.deadlineAt!==undefined&&Date.parse(state.deadlineAt)<=Date.now();
    if(!expired(current))return current;
    this.db.exec("BEGIN IMMEDIATE");
    try{
      const previous=this.getRestartRuntimeState();
      if(expired(previous)){
        const operation=this.update();
        const isUpdate=operation?.operationId===previous.requestId;
        this.updateRestartRuntimeState({
          state:"failed",requestId:previous.requestId??null,
          ownerPid:previous.ownerPid??null,ownerStartedAt:previous.ownerStartedAt??null,
          failureReason:`restart_${previous.state}_deadline_exceeded`
        });
        if(isUpdate&&operation?.state==="restarting")
          this.settleUpdate(operation.operationId,"failed","restart_unconfirmed");
        this.db.prepare("INSERT INTO event_log(workspace_id,source,event_type,payload_json,created_at) VALUES (?,'system','system.restart_runtime_expired',?,CURRENT_TIMESTAMP)")
          .run(APP_WORKSPACE_ID,JSON.stringify({previousState:previous.state,requestId:previous.requestId??null,
            operationKind:isUpdate?"update":"restart",ownerPid:previous.ownerPid??null,
            ownerStartedAt:previous.ownerStartedAt??null,startedAt:previous.startedAt??null,deadlineAt:previous.deadlineAt}));
      }
      const result=this.getRestartRuntimeState();
      this.db.exec("COMMIT");
      return result;
    }catch(error){this.db.exec("ROLLBACK");throw error;}
  }

  maintenanceActive():boolean{
    const restart=this.refreshRestartRuntimeState();
    const operation=this.update();
    // Maintenance ownership is distinct from execution admission. Preparing
    // an independent candidate reserves the update without stopping work.
    if(operation?.state==="restarting"&&restart.requestId===operation.operationId&&restart.state==="failed"){
      this.settleUpdate(operation.operationId,"failed","restart_unconfirmed");
      return false;
    }
    return restart.state==="draining"||restart.state==="restarting"||
      ["draining","building","restarting"].includes(operation?.state??"");
  }
  executionBlocked():boolean{
    if(!this.maintenanceActive())return false;
    const restart=this.getRestartRuntimeState(),operation=this.update();
    return restart.state==="draining"||restart.state==="restarting"||
      operation?.state==="draining"||operation?.state==="restarting";
  }
  activeExecution():boolean{
    return Boolean(this.db.prepare(`
      SELECT 1 FROM conversation_send_requests WHERE status='reserved'
      UNION ALL SELECT 1 FROM conversation_turns WHERE status='running'
      UNION ALL SELECT 1 FROM tasks WHERE status IN ('queued','running')
      UNION ALL SELECT 1 FROM cron_jobs WHERE running=1
      LIMIT 1`).get());
  }
  /** Native sessions requiring a drain probe, not the historical catalog. */
  restartCandidates(workspaceId:string):Array<{backendKind:BackendKind;backendSessionId:string}>{
    return this.db.prepare(`
      SELECT t.backend_kind AS backendKind,t.backend_session_id AS backendSessionId
      FROM conversation_turns t JOIN conversations c USING(workspace_id,conversation_id)
      WHERE t.workspace_id=? AND t.generation=c.generation AND t.status IN ('running','unknown')
      UNION
      SELECT b.backend_kind AS backendKind,b.backend_session_id AS backendSessionId
      FROM conversation_backend_sessions b JOIN conversations c USING(workspace_id,conversation_id)
      WHERE b.workspace_id=? AND EXISTS (
        SELECT 1 FROM conversation_send_requests r WHERE r.workspace_id=b.workspace_id
          AND r.conversation_id=b.conversation_id AND r.generation=c.generation AND r.status='uncertain'
      )`).all(workspaceId,workspaceId) as Array<{backendKind:BackendKind;backendSessionId:string}>;
  }
  update():HostUpdate|null{
    return this.db.prepare(`SELECT operation_id AS operationId,source_revision AS sourceRevision,target_revision AS targetRevision,
      state,failure_code AS failureCode,started_at AS startedAt,updated_at AS updatedAt FROM host_update WHERE id=1`).get() as HostUpdate|undefined??null;
  }
  beginUpdate(value:Pick<HostUpdate,"operationId"|"sourceRevision"|"targetRevision">){
    const now=new Date().toISOString();
    const result=this.db.prepare(`INSERT INTO host_update(id,operation_id,source_revision,target_revision,state,started_at,updated_at)
      VALUES(1,?,?,?,'building',?,?) ON CONFLICT(id) DO UPDATE SET operation_id=excluded.operation_id,
      source_revision=excluded.source_revision,target_revision=excluded.target_revision,state='building',
      failure_code=NULL,started_at=excluded.started_at,updated_at=excluded.updated_at
      WHERE host_update.state IN ('completed','failed','interrupted')`)
      .run(value.operationId,value.sourceRevision,value.targetRevision,now,now);
    if(result.changes!==1)throw new Error("host_update_in_progress");
    return this.update()!;
  }
  settleUpdate(operationId:string,state:HostUpdateState,failureCode:string|null=null){
    this.db.prepare(`UPDATE host_update SET state=?,failure_code=?,updated_at=? WHERE id=1 AND operation_id=?
      AND state IN ('draining','building','restarting')`).run(state,failureCode,new Date().toISOString(),operationId);
    return this.update();
  }

  private mapRestartRuntimeState(row: Record<string, unknown>): RestartRuntimeStateEntry {
    return {
      generation: Number(row.generation),
      state: String(row.state) as RestartRuntimeStateStatus,
      ...(row.requestId ? { requestId: String(row.requestId) } : {}),
      ...(row.ownerPid !== null && row.ownerPid !== undefined ? { ownerPid: Number(row.ownerPid) } : {}),
      ...(row.ownerStartedAt ? { ownerStartedAt: String(row.ownerStartedAt) } : {}),
      ...(row.startedAt ? { startedAt: String(row.startedAt) } : {}),
      ...(row.deadlineAt ? { deadlineAt: String(row.deadlineAt) } : {}),
      ...(row.failureReason ? { failureReason: String(row.failureReason) } : {}),
      updatedAt: String(row.updatedAt)
    };
  }
}
