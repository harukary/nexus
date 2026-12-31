import type { DatabaseSync } from "node:sqlite";
import {randomUUID,createHash} from "node:crypto";
import {captureCronWorkActor,type CronWorkCaller} from "./bot-repository.js";
import {readIdleEventState,type IdleEventCandidate} from "./automation-idle.js";
import {serializeAutomationDefinition,cronJobConfigVersion,parseAutomationDefinitionSnapshot} from "../runtime/automation-definition.js";
import {parseAutomationActionOptions,parseAutomationTiming,serializeAutomationTiming,matchesAutomationEvent} from "../runtime/automation-contract.js";
import {nextRunAfterError,nextRunAfterSuccess} from "../runtime/cron-schedule.js";
import type { CronJobCondition, CronJobDecision, CronDecisionStatus, CronJobDisabledBy, CronJobEntry, CronJobProbe, CronJobTarget,CronJobClaim,CronRunMode,CronRunEntry,CronFinishInput,CronFinishResult,CronDefinitionInput,AutomationEvent } from "./types.js";

const RUN_COLUMNS=`seq,id,workspace_id AS workspaceId,job_id AS jobId,job_name AS jobName,mode,
  CASE WHEN json_extract(definition_json,'$.actionOptions.sourceContext')='fork' THEN 'fork' ELSE target_kind END AS targetKind,
  scheduled_for_ms AS scheduledForMs,started_at_ms AS startedAtMs,
  finished_at_ms AS finishedAtMs,state,reason_code AS reasonCode,conversation_id AS conversationId,
  request_key AS requestKey,generation,backend_kind AS backendKind,backend_session_id AS backendSessionId,
  turn_id AS turnId,project_id AS projectId,task_id AS taskId,
  decision_status AS decisionStatus,decision_reason AS decisionReason,
  action_kind AS actionKind,
  definition_revision AS definitionRevision,trigger_identity AS triggerIdentity,queued_at_ms AS queuedAtMs,event_json AS eventJson,
  CASE WHEN mode='event' OR json_extract(definition_json,'$.eventTrigger.kind')='event' OR json_extract(definition_json,'$.hook.kind')='hook' THEN 'event' ELSE 'schedule' END AS triggerKind`;
// An unknown current native turn is unresolved, not complete. A reset abandons its old generation.
const ACTIVE_ACTION_SQL=`SELECT 1 FROM cron_runs r WHERE r.job_id=cron_jobs.id AND r.workspace_id=cron_jobs.workspace_id AND r.state='accepted' AND (
  EXISTS(SELECT 1 FROM tasks t WHERE t.id=r.task_id AND t.workspace_id=r.workspace_id AND t.status IN ('queued','running'))
  OR EXISTS(SELECT 1 FROM conversation_turns t JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id AND c.generation=t.generation
    WHERE t.workspace_id=r.workspace_id AND t.backend_kind=r.backend_kind AND t.backend_session_id=r.backend_session_id AND t.turn_id=r.turn_id
    AND t.conversation_id=r.conversation_id AND t.generation=r.generation AND t.status IN ('running','unknown'))
)`;
// Select the oldest due send for each fixed Thread before applying the batch limit.
// A claim can still be preparing a probe, or its accepted turn can outlive the job.
const readyScheduledTargetSql = `(
  cron_jobs.conversation_id IS NULL OR COALESCE(json_extract(cron_jobs.action_options_json,'$.kind'),'agent') <> 'agent'
  OR (
    NOT EXISTS (SELECT 1 FROM cron_jobs other
      WHERE other.workspace_id=cron_jobs.workspace_id AND other.conversation_id=cron_jobs.conversation_id
        AND other.id<>cron_jobs.id AND COALESCE(json_extract(other.action_options_json,'$.kind'),'agent')='agent'
        AND (other.running=1 OR (other.enabled=1 AND (other.next_run_at_ms,other.id)<(cron_jobs.next_run_at_ms,cron_jobs.id))))
    AND NOT EXISTS (SELECT 1 FROM conversations c
      WHERE c.workspace_id=cron_jobs.workspace_id AND c.conversation_id=cron_jobs.conversation_id AND (
        EXISTS (SELECT 1 FROM conversation_turns t WHERE t.workspace_id=c.workspace_id
          AND t.conversation_id=c.conversation_id AND t.generation=c.generation AND t.status IN ('running','unknown'))
        OR EXISTS (SELECT 1 FROM conversation_send_requests s WHERE s.workspace_id=c.workspace_id
          AND s.conversation_id=c.conversation_id AND s.generation=c.generation AND s.status IN ('reserved','uncertain'))
      ))
  )
)`;
const receiptActor="legacy:cron";
// The column only separates detached Commands; Bot runs are identified by their definition snapshot.
const storedActionKind=(job:CronJobEntry)=>job.actionOptions?.kind==="command"?"command":"agent";

export class CronRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, operationName?: string) => T
  ) {}

  addCronJob(input:CronDefinitionInput&{caller?:CronWorkCaller;id:string;workspaceId:string;nextRunAtMs?:number;revisitAtMs?:number|null;disabledBy?:CronJobDisabledBy|null}): void {
    this.transaction(() => {
      const actor=input.caller && input.schedule?.kind==="at" && input.target.kind==="conversation" &&
        input.target.conversationId===input.caller.conversationId && input.actionOptions?.kind!=="command"
        ? captureCronWorkActor(this.db,input.workspaceId,input.caller) : null;
      this.db
        .prepare(
          `INSERT INTO cron_jobs
            (id, name, enabled, trigger_json, workspace_id, conversation_id, bot_id, target_kind, probe_json, condition_json, decision_json, action_options_json, message, delete_after_run, running, next_run_at_ms, revisit_at_ms, disabled_by, work_actor_id, created_at, updated_at)
           VALUES
            (@id, @name, @enabled, @triggerJson, @workspaceId, @conversationId, @botId, @targetKind, @probeJson, @conditionJson, @decisionJson, @actionOptionsJson, @message, @deleteAfterRun, 0, @nextRunAtMs, @revisitAtMs, @disabledBy, @workActorId, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run({
          id: input.id,
          workActorId: actor,
          name: input.name,
          enabled: input.enabled ? 1 : 0,
          triggerJson:serializeAutomationTiming(input),
          workspaceId: input.workspaceId,
          conversationId: this.conversationIdForTarget(input.id, input.target),
          botId: input.target.kind === "bot" ? input.target.botId : null,
          targetKind: input.target.kind,
          probeJson: input.probe ? JSON.stringify(input.probe) : null,
          conditionJson: input.condition ? JSON.stringify(input.condition) : null,
          decisionJson: input.decision ? JSON.stringify(input.decision) : null,
          actionOptionsJson: input.actionOptions ? JSON.stringify(input.actionOptions) : null,
          message: input.message,
          deleteAfterRun: input.deleteAfterRun ? 1 : 0,
          nextRunAtMs: input.nextRunAtMs ?? null,
          revisitAtMs: input.revisitAtMs ?? null,
          disabledBy: input.enabled ? null : (input.disabledBy ?? null)
        });
    }, "addCronJob");
  }

  getCronJob(id: string): CronJobEntry | null {
    return this.executeWithRetry(() => {
      const row = this.db
        .prepare(this.selectCronJobsSql("WHERE id = ?"))
        .get(id) as Record<string, unknown> | undefined;
      return row ? this.rowToCronJob(row) : null;
    }, "getCronJob");
  }

  listCronJobs(input?: { includeDisabled?: boolean; limit?: number; botId?: string }): CronJobEntry[] {
    return this.executeWithRetry(() => {
      const includeDisabled = input?.includeDisabled ?? false;
      const limit = input?.limit ?? 200;
      const where = input?.botId
        ? "WHERE (? = 1 OR enabled = 1) AND bot_id = ?"
        : "WHERE (? = 1 OR enabled = 1)";
      const args = input?.botId ? [includeDisabled ? 1 : 0, input.botId, limit] : [includeDisabled ? 1 : 0, limit];
      const rows = this.db
        .prepare(
          `${this.selectCronJobsSql(where)}
           ORDER BY COALESCE(next_run_at_ms, 9223372036854775807), id
           LIMIT ?`
        )
        .all(...args) as Array<Record<string, unknown>>;
      return rows.map((row) => this.rowToCronJob(row));
    }, "listCronJobs");
  }

  listForBot(workspaceId: string, botId: string): CronJobEntry[] {
    return this.executeWithRetry(() => {
      const rows = this.db
        .prepare(`${this.selectCronJobsSql("WHERE workspace_id = ? AND bot_id = ?")} ORDER BY created_at, id`)
        .all(workspaceId, botId) as Array<Record<string, unknown>>;
      return rows.map((row) => this.rowToCronJob(row));
    }, "listCronJobsForBot");
  }

  countForConversation(workspaceId: string, conversationId: string): number {
    return this.executeWithRetry(() => {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS count FROM cron_jobs WHERE workspace_id = ? AND conversation_id = ?"
      ).get(workspaceId, conversationId) as {count: number};
      return Number(row.count);
    }, "countCronJobsForConversation");
  }

  updateCronJob(input:CronDefinitionInput&{id:string;nextRunAtMs?:number;revisitAtMs?:number|null;disabledBy?:CronJobDisabledBy|null}): boolean {
    return this.transaction(() => {
      const before=this.getCronJob(input.id);
      const probeChanged = Boolean(before && JSON.stringify(before.probe ?? null) !== JSON.stringify(input.probe ?? null));
      const setDisabledBy = input.enabled || input.disabledBy !== undefined;
      const nextDisabledBy = input.enabled ? null : (input.disabledBy ?? null);
      const setRevisitAt = input.revisitAtMs !== undefined || Boolean(input.eventTrigger);
      const nextRevisitAt = input.eventTrigger ? null : (input.revisitAtMs ?? null);
      const result = this.db
        .prepare(
          `UPDATE cron_jobs
           SET name = @name,
               enabled = @enabled,
               work_actor_id = CASE WHEN conversation_id = @conversationId AND trigger_json = @triggerJson
                 AND message = @message AND action_options_json IS @actionOptionsJson THEN work_actor_id END,
               trigger_json = @triggerJson,
               conversation_id = @conversationId,
               bot_id = @botId,
               target_kind = @targetKind,
               probe_json = @probeJson,
               condition_json = @conditionJson,
               decision_json = @decisionJson,
               action_options_json = @actionOptionsJson,
               message = @message,
               delete_after_run = @deleteAfterRun,
               next_run_at_ms = @nextRunAtMs,
               revisit_at_ms = CASE WHEN @setRevisitAt = 1 THEN @revisitAtMs ELSE revisit_at_ms END,
               last_probe_hash = CASE WHEN @clearProbeHash = 1 THEN NULL ELSE last_probe_hash END,
               last_probe_excerpt = CASE WHEN @clearProbeExcerpt = 1 THEN NULL ELSE last_probe_excerpt END,
               disabled_by = CASE WHEN @setDisabledBy = 1 THEN @disabledBy ELSE disabled_by END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = @id
             AND running = 0`
        )
        .run({
          id: input.id,
          name: input.name,
          enabled: input.enabled ? 1 : 0,
          triggerJson:serializeAutomationTiming(input),
          conversationId: this.conversationIdForTarget(input.id, input.target),
          botId: input.target.kind === "bot" ? input.target.botId : null,
          targetKind: input.target.kind,
          probeJson: input.probe ? JSON.stringify(input.probe) : null,
          conditionJson: input.condition ? JSON.stringify(input.condition) : null,
          decisionJson: input.decision ? JSON.stringify(input.decision) : null,
          actionOptionsJson: input.actionOptions ? JSON.stringify(input.actionOptions) : null,
          message: input.message,
          deleteAfterRun: input.deleteAfterRun ? 1 : 0,
          nextRunAtMs: input.nextRunAtMs ?? null,
          setRevisitAt: setRevisitAt ? 1 : 0,
          revisitAtMs: nextRevisitAt,
          clearProbeHash: probeChanged ? 1 : 0,
          clearProbeExcerpt: probeChanged || !input.decision?.enabled ? 1 : 0,
          setDisabledBy: setDisabledBy ? 1 : 0,
          disabledBy: nextDisabledBy
        });
      if(result.changes>0&&before&&cronJobConfigVersion(before)!==cronJobConfigVersion(this.getCronJob(input.id)!))
        this.skipQueuedEvents(input.id,"definition_changed");
      return result.changes > 0;
    }, "updateCronJob");
  }

  removeForBot(workspaceId: string, botId: string): void {
    this.transaction(() => {
      const ids = this.db.prepare("SELECT id, running FROM cron_jobs WHERE workspace_id = ? AND bot_id = ?")
        .all(workspaceId, botId) as Array<{ id: string; running: number }>;
      for (const row of ids) {
        this.skipQueuedEvents(row.id, "definition_removed");
        if (Number(row.running) === 1) {
          this.db.prepare("UPDATE cron_jobs SET enabled = 0, next_run_at_ms = NULL, disabled_by = 'operator', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(row.id);
        } else {
          this.db.prepare("DELETE FROM cron_jobs WHERE id = ? AND running = 0").run(row.id);
        }
      }
    }, "removeCronJobsForBot");
  }

  removeCronJob(id: string): "removed" | "not_found" | "already_running" {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT running FROM cron_jobs WHERE id = ?`).get(id) as { running: number } | undefined;
      if (!row) {
        return "not_found";
      }
      if (Number(row.running) === 1) {
        return "already_running";
      }
      const result = this.db.prepare(`DELETE FROM cron_jobs WHERE id = ? AND running = 0`).run(id);
      if(result.changes>0)this.skipQueuedEvents(id,"definition_removed");
      return result.changes > 0 ? "removed" : "already_running";
    }, "removeCronJob");
  }

  private transaction<T>(operation:()=>T,label:string):T{
    return this.executeWithRetry(()=>{
      this.db.exec("BEGIN IMMEDIATE");
      try{const value=operation();this.db.exec("COMMIT");return value;}
      catch(error){this.db.exec("ROLLBACK");throw error;}
    },label);
  }

  private skipQueuedEvents(jobId:string,reason:string):void{
    this.db.prepare("UPDATE cron_runs SET state='skipped',reason_code=?,finished_at_ms=? WHERE job_id=? AND state='queued'").run(reason,Date.now(),jobId);
    this.db.prepare("DELETE FROM automation_idle_candidates WHERE job_id=?").run(jobId);
  }

  /** Called in the same transaction as the authoritative input/turn transition.
   * No retrospective polling, provider callback replay, or uncommitted event. */
  enqueueAutomationEvent(event:AutomationEvent):void{
    if(event.automationRunId||!["human","bot"].includes(event.origin))return;
    const events:AutomationEvent[]=[event];
    if(event.type==="input.accepted")events.push({...event,type:"thread.idle",
      id:createHash("sha256").update("thread.idle:"+event.id).digest("hex")});
    for(const fact of events){
      const jobs=this.db.prepare(this.selectCronJobsSql(
        "WHERE workspace_id=? AND enabled=1 AND json_extract(trigger_json,'$.kind')='event' AND json_extract(trigger_json,'$.event')=?"
      )).all(fact.workspaceId,fact.type) as Record<string,unknown>[];
      for(const row of jobs){
        const job=this.rowToCronJob(row);
        if(!job.eventTrigger||!matchesAutomationEvent(job.eventTrigger,fact))continue;
        if(fact.type==="thread.idle")this.reserveIdleCandidate(job,fact);
        else this.enqueueEventRun(job,fact);
      }
    }
  }

  private enqueueEventRun(job:CronJobEntry,event:AutomationEvent,skipReason?:string):void{
    const queued=Number(this.db.prepare("SELECT COUNT(*) AS n FROM cron_runs WHERE workspace_id=? AND job_id=? AND state='queued'")
      .get(job.workspaceId,job.id)?.n??0);
    const reason=skipReason??(queued>=100?"event_queue_limit":null);
    const id=randomUUID(),requestKey="cron:"+job.id+":event:"+id;
    this.db.prepare(`INSERT OR IGNORE INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,started_at_ms,state,request_key,
      action_kind,definition_revision,definition_json,trigger_identity,queued_at_ms,event_json,finished_at_ms,reason_code)
      VALUES(?,?,?,?,'event',?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,job.workspaceId,job.id,job.name,job.target.kind,event.occurredAtMs,reason?"skipped":"queued",requestKey,
        storedActionKind(job),cronJobConfigVersion(job),serializeAutomationDefinition(job),event.id,event.occurredAtMs,
        JSON.stringify(event),reason?event.occurredAtMs:null,reason);
  }

  private reserveIdleCandidate(job:CronJobEntry,event:AutomationEvent):void{
    const key=[job.workspaceId,job.id,event.conversationId] as const;
    const prior=this.db.prepare("SELECT input_event_id AS id FROM automation_idle_candidates WHERE workspace_id=? AND job_id=? AND conversation_id=?").get(...key);
    if(prior?.id===event.id)return;
    if(!prior&&Number(this.db.prepare("SELECT COUNT(*) AS n FROM automation_idle_candidates WHERE workspace_id=? AND job_id=?")
      .get(job.workspaceId,job.id)?.n??0)>=100){
      this.enqueueEventRun(job,event,"idle_candidate_limit");return;
    }
    this.db.prepare(`INSERT INTO automation_idle_candidates(workspace_id,job_id,conversation_id,definition_revision,input_event_id,event_json,next_check_at_ms)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(workspace_id,job_id,conversation_id) DO UPDATE SET
      definition_revision=excluded.definition_revision,input_event_id=excluded.input_event_id,event_json=excluded.event_json,
      next_check_at_ms=excluded.next_check_at_ms,quiet_since_ms=NULL,boundary_seq=NULL`)
      .run(...key,cronJobConfigVersion(job),event.id,JSON.stringify(event),event.occurredAtMs);
  }

  listDueIdleEvents(workspaceId:string,nowMs:number,limit:number):IdleEventCandidate[]{
    return (this.db.prepare(`SELECT job_id AS jobId,definition_revision AS revision,event_json AS eventJson,
      next_check_at_ms AS nextCheckAtMs,quiet_since_ms AS quietSinceMs,boundary_seq AS boundarySeq
      FROM automation_idle_candidates WHERE workspace_id=? AND next_check_at_ms<=?
      ORDER BY next_check_at_ms,job_id,conversation_id LIMIT ?`).all(workspaceId,nowMs,limit) as unknown as
      Array<Omit<IdleEventCandidate,"event">&{eventJson:string}>).map(({eventJson,...row})=>({...row,event:JSON.parse(eventJson) as AutomationEvent}));
  }

  getIdleEventState(event:AutomationEvent){return readIdleEventState(this.db,event);}

  /** Native observations happen outside SQLite. Only admit if the observed
   * candidate and history boundary still match within this transaction. */
  advanceIdleEvent(candidate:IdleEventCandidate,observedSeq:number|null,nowMs:number):void{
    this.transaction(()=>{
      const {event,jobId,revision}=candidate,key=[event.workspaceId,jobId,event.conversationId] as const;
      const current=this.db.prepare(`SELECT input_event_id AS id,definition_revision AS revision,next_check_at_ms AS nextCheckAtMs,
        quiet_since_ms AS quietSinceMs,boundary_seq AS boundarySeq FROM automation_idle_candidates
        WHERE workspace_id=? AND job_id=? AND conversation_id=?`).get(...key);
      if(!current||current.id!==event.id||current.revision!==revision||current.nextCheckAtMs!==candidate.nextCheckAtMs)return;
      const job=this.getCronJob(jobId);
      const remove=()=>this.db.prepare("DELETE FROM automation_idle_candidates WHERE workspace_id=? AND job_id=? AND conversation_id=?").run(...key);
      if(!job?.enabled||job.eventTrigger?.event!=="thread.idle"||!job.eventTrigger.idleSeconds||cronJobConfigVersion(job)!==revision){remove();return;}
      const state=readIdleEventState(this.db,event);
      if(state.status==="stale"){remove();return;}
      const duration=job.eventTrigger.idleSeconds*1000,interval=Math.min(5000,duration);
      const ready=state.status==="ready"&&state.boundarySeq===observedSeq;
      const quietSince=ready?(current.boundarySeq===observedSeq&&typeof current.quietSinceMs==="number"?current.quietSinceMs:nowMs):null;
      if(ready&&quietSince!==null&&nowMs-quietSince>=duration){
        this.enqueueEventRun(job,{...event,occurredAtMs:nowMs,boundarySeq:state.boundarySeq,
          model:state.metadata?.model??event.model,reasoningEffort:state.metadata?.effort??event.reasoningEffort});
        remove();return;
      }
      this.db.prepare(`UPDATE automation_idle_candidates SET next_check_at_ms=?,quiet_since_ms=?,boundary_seq=?
        WHERE workspace_id=? AND job_id=? AND conversation_id=?`).run(
          quietSince===null?nowMs+interval:Math.min(nowMs+interval,quietSince+duration),
          quietSince,ready?observedSeq:null,...key);
    },"advanceIdleEvent");
  }

  claimQueuedEvents(nowMs:number,limit:number,workspaceId:string):CronJobClaim[]{
    return this.transaction(()=>{
      // Per-definition FIFO. Later distinct events remain durable while an action is active.
      const rows=this.db.prepare(`SELECT r.id,r.job_id AS jobId,r.request_key AS requestKey,r.definition_revision AS revision,r.event_json AS eventJson
        FROM cron_runs r JOIN cron_jobs ON cron_jobs.id=r.job_id AND cron_jobs.workspace_id=r.workspace_id
        WHERE r.workspace_id=? AND r.state='queued' AND cron_jobs.enabled=1 AND cron_jobs.running=0
        AND NOT EXISTS(${ACTIVE_ACTION_SQL})
        AND r.seq=(SELECT MIN(q.seq) FROM cron_runs q WHERE q.workspace_id=r.workspace_id AND q.job_id=r.job_id AND q.state='queued')
        ORDER BY r.seq LIMIT ?`).all(workspaceId,limit) as Array<{id:string;jobId:string;requestKey:string;revision:string;eventJson:string}>;
      const claimed:CronJobClaim[]=[];
      for(const row of rows){
        const job=this.getCronJob(row.jobId);
        if(!job?.eventTrigger||cronJobConfigVersion(job)!==row.revision){
          this.db.prepare("UPDATE cron_runs SET state='skipped',reason_code='definition_changed',finished_at_ms=? WHERE id=? AND state='queued'").run(nowMs,row.id);
          continue;
        }
        if(!this.acquire(job.id))continue;
        if(this.db.prepare("UPDATE cron_runs SET state='preparing',started_at_ms=? WHERE id=? AND state='queued'").run(nowMs,row.id).changes!==1)
          throw new Error("automation_event_claim_lost");
        claimed.push({...job,running:true,runId:row.id,runMode:"event",claimedAtMs:nowMs,requestKey:row.requestKey,sourceEvent:JSON.parse(row.eventJson) as AutomationEvent});
      }
      return claimed;
    },"claimQueuedEvents");
  }

  private acquire(id:string):boolean{
    return this.db.prepare("UPDATE cron_jobs SET running=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND running=0 AND NOT EXISTS("+ACTIVE_ACTION_SQL+")").run(id).changes===1;
  }

  private claim(job:CronJobEntry,mode:Exclude<CronRunMode,"event">,nowMs:number,identity?:{id:string;hash:string}):CronJobClaim|null{
    if(!this.acquire(job.id))return null;
    const runId=identity?.id??randomUUID(),requestKey=`cron:${job.id}:${mode}:${runId}`;
    // Bind attribution at claim, before dispatch can finish a turn or settlement can delete the job.
    const workJobId=mode==="scheduled"&&job.schedule?.kind==="at"?job.id:null;
    const triggerIdentity=mode==="scheduled"?"schedule:"+job.nextRunAtMs:"manual:"+runId;
    this.db.prepare(`INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,
      started_at_ms,state,request_key,action_kind,definition_revision,definition_json,trigger_identity,manual_request_hash,work_actor_id)
      VALUES(?,?,?,?,?,?,?,?,'preparing',?,?,?,?,?,?,(SELECT work_actor_id FROM cron_jobs WHERE id=?))`)
      .run(runId,job.workspaceId,job.id,job.name,mode,job.target.kind,mode==="scheduled"?job.nextRunAtMs??null:null,nowMs,requestKey,
        storedActionKind(job),cronJobConfigVersion(job),serializeAutomationDefinition(job),triggerIdentity,identity?.hash??null,workJobId);
    return {...job,running:true,runId,runMode:mode,claimedAtMs:nowMs,requestKey};
  }

  claimDueCronJobs(nowMs:number,limit:number,workspaceId?:string):CronJobClaim[]{
    return this.transaction(()=>{
      const rows=this.db.prepare(`${this.selectCronJobsSql(
        "WHERE enabled=1 AND running=0 AND next_run_at_ms IS NOT NULL AND next_run_at_ms<=?"+
        " AND NOT EXISTS("+ACTIVE_ACTION_SQL+") AND "+readyScheduledTargetSql+
        (workspaceId?" AND workspace_id=?":""))} ORDER BY next_run_at_ms,id LIMIT ?`)
        .all(nowMs,...(workspaceId?[workspaceId]:[]),limit) as Record<string,unknown>[];
      return rows.flatMap(row=>{const claim=this.claim(this.rowToCronJob(row),"scheduled",nowMs);return claim?[claim]:[];});
    },"claimDueCronJobs");
  }

  getManualRunReceipt(workspaceId:string,identity:{id:string;hash:string}):string|null{
    const row=this.db.prepare("SELECT workspace_id AS workspaceId,manual_request_hash AS hash FROM cron_runs WHERE id=?").get(identity.id) as {workspaceId:string;hash:string|null}|undefined;
    if(row&&(row.workspaceId!==workspaceId||row.hash!==identity.hash))throw new Error("client_request_id_conflict");
    return row?identity.id:null;
  }

  claimCronJobForManualRun(id:string,workspaceId?:string,options?:{expectedRevision?:string;identity?:{id:string;hash:string}}):CronJobClaim|null{
    return this.transaction(()=>{
      const job=this.getCronJob(id);
      if(!job||(workspaceId&&job.workspaceId!==workspaceId))return null;
      if(options?.expectedRevision!==undefined&&cronJobConfigVersion(job)!==options.expectedRevision)throw new Error("scheduled_task_changed");
      if(options?.identity&&this.getManualRunReceipt(job.workspaceId,options.identity))return null;
      return this.claim(job,"manual",Date.now(),options?.identity);
    },"claimCronJobForManualRun");
  }

  /** Probe testing owns the same exclusion lock, but is not a scheduled run. */
  claimCronJobForProbe(id:string,workspaceId:string):boolean{
    return this.executeWithRetry(()=>this.db.prepare(`UPDATE cron_jobs SET running=1,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND workspace_id=? AND enabled=0 AND running=0 AND NOT EXISTS(${ACTIVE_ACTION_SQL})`).run(id,workspaceId).changes===1,"claimCronJobForProbe");
  }
  releaseCronJobClaim(id:string):void{
    this.executeWithRetry(()=>{
      this.db.prepare(`UPDATE cron_jobs SET running=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND running=1
        AND NOT EXISTS(SELECT 1 FROM cron_runs WHERE job_id=cron_jobs.id AND state IN ('preparing','dispatching'))`).run(id);
    },"releaseCronJobClaim");
  }

  getCronRun(workspaceId:string,id:string):CronRunEntry|null{
    return (this.db.prepare("SELECT "+RUN_COLUMNS+" FROM cron_runs WHERE workspace_id=? AND id=?").get(workspaceId,id) as unknown as CronRunEntry|undefined)??null;
  }

  getCronRunDefinition(workspaceId:string,id:string):unknown|null{
    const row=this.db.prepare("SELECT definition_json AS definitionJson FROM cron_runs WHERE workspace_id=? AND id=?").get(workspaceId,id) as {definitionJson:string|null}|undefined;
    return row?.definitionJson?parseAutomationDefinitionSnapshot(row.definitionJson):null;
  }

  /** The exclusive job claim serializes starts. A burst pause resets the window on resume. */
  hasBotAutomationBurst(workspaceId: string, jobId: string, now: number, windowMs: number, limit: number): boolean {
    const recent = this.db.prepare(`SELECT reason_code FROM cron_runs
      WHERE workspace_id=? AND job_id=? AND target_kind='bot' AND mode<>'manual'
        AND started_at_ms>? AND started_at_ms<=?
        AND (state='accepted' OR decision_status IS NOT NULL OR reason_code='bot_automation_burst')
      ORDER BY started_at_ms DESC,seq DESC LIMIT ?`).all(workspaceId, jobId, now - windowMs, now, limit);
    return recent.length === limit && recent.every(row => row.reason_code !== "bot_automation_burst");
  }

  listCronRuns(input:{workspaceId:string;jobId?:string;beforeSeq?:number;limit:number;activeOnly?:boolean}):CronRunEntry[]{
    const filters=["workspace_id=?"];
    const args:Array<string|number>=[input.workspaceId];
    if(input.jobId){filters.push("job_id=?");args.push(input.jobId);}
    if(input.beforeSeq!==undefined){filters.push("seq<?");args.push(input.beforeSeq);}
    // Drive active reads from the small pending/active-turn indexes, not a
    // correlated scan of all retained historical runs on every Home poll.
    const source=input.activeOnly?`(
      SELECT seq AS runSeq FROM cron_runs WHERE workspace_id=? AND state IN ('queued','preparing','dispatching')
      UNION ALL
      SELECT r.seq FROM conversation_turns t CROSS JOIN cron_runs r
        ON r.workspace_id=t.workspace_id AND r.backend_kind=t.backend_kind
        AND r.backend_session_id=t.backend_session_id AND r.turn_id=t.turn_id
        AND r.conversation_id=t.conversation_id AND r.generation=t.generation
      WHERE t.workspace_id=? AND t.status='running' AND r.state='accepted'
      UNION
      SELECT r.seq FROM tasks t JOIN cron_runs r ON r.task_id=t.id AND r.workspace_id=t.workspace_id
        WHERE t.workspace_id=? AND t.status IN ('queued','running') AND r.state='accepted'
    ) active CROSS JOIN cron_runs ON cron_runs.seq=active.runSeq`:"cron_runs";
    return this.db.prepare("SELECT "+RUN_COLUMNS+" FROM "+source+" WHERE "+filters.join(" AND ")+" ORDER BY seq DESC LIMIT ?")
      .all(...(input.activeOnly?[input.workspaceId,input.workspaceId,input.workspaceId]:[]),...args,input.limit) as unknown as CronRunEntry[];
  }

  /** Retention never removes unsettled scheduler work or a linked active turn. */
  pruneCronRuns(cutoffMs:number,limit:number):number{
    return this.executeWithRetry(()=>Number(this.db.prepare(`DELETE FROM cron_runs WHERE seq IN (
      SELECT r.seq FROM cron_runs r WHERE r.finished_at_ms IS NOT NULL AND r.finished_at_ms<?
        AND NOT EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=r.workspace_id AND t.conversation_id=r.conversation_id
          AND t.generation=r.generation AND t.backend_kind=r.backend_kind AND t.backend_session_id=r.backend_session_id
          AND t.turn_id=r.turn_id AND t.status IN ('running','unknown'))
        AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.workspace_id=r.workspace_id AND t.id=r.task_id AND t.status IN ('queued','running'))
        ORDER BY r.finished_at_ms,r.seq LIMIT ?)`).run(cutoffMs,limit).changes),"pruneCronRuns");
  }

  beginCronDispatch(workspaceId:string,runId:string,conversationId:string):void{
    const changed=this.executeWithRetry(()=>this.db.prepare(`UPDATE cron_runs SET state='dispatching',conversation_id=?
      WHERE workspace_id=? AND id=? AND state='preparing'
        AND EXISTS(SELECT 1 FROM cron_jobs WHERE id=cron_runs.job_id AND running=1 AND workspace_id=cron_runs.workspace_id)`)
      .run(conversationId,workspaceId,runId),"beginCronDispatch");
    if(changed.changes!==1)throw new Error("cron_run_claim_lost");
  }

  /** A Bot run has no send or task receipt; its caller's outcome is authoritative. */
  beginCronBotDispatch(workspaceId:string,runId:string):void{
    const changed=this.executeWithRetry(()=>this.db.prepare(`UPDATE cron_runs SET state='dispatching'
      WHERE workspace_id=? AND id=? AND state='preparing'
        AND EXISTS(SELECT 1 FROM cron_jobs WHERE id=cron_runs.job_id AND running=1 AND workspace_id=cron_runs.workspace_id)`)
      .run(workspaceId,runId),"beginCronBotDispatch");
    if(changed.changes!==1)throw new Error("cron_run_claim_lost");
  }

  recordCronDecision(workspaceId:string,runId:string,status:CronDecisionStatus,reason:string|null):void{
    const changed=this.executeWithRetry(()=>this.db.prepare(`UPDATE cron_runs SET decision_status=?,decision_reason=?
      WHERE workspace_id=? AND id=? AND state='preparing'`).run(status,reason,workspaceId,runId),"recordCronDecision");
    if(changed.changes!==1)throw new Error("cron_run_claim_lost");
  }

  /** Whether this Automation's failing Decision calls were already reported: its last
   * judged run failed, or one failed since `sinceMs`. A rejected key is reported by
   * the automatic switch-off instead. */
  hasRecentDecisionError(workspaceId:string,jobId:string,excludeRunId:string,sinceMs:number):boolean{
    return Boolean(this.db.prepare(`WITH judged AS (
        SELECT seq,started_at_ms,decision_status='error' AND decision_reason IS NOT 'auth_failed' AS failed
        FROM cron_runs WHERE workspace_id=? AND job_id=? AND id<>? AND decision_status IS NOT NULL)
      SELECT 1 FROM judged WHERE failed AND (started_at_ms>=? OR seq=(SELECT MAX(seq) FROM judged)) LIMIT 1`)
      .get(workspaceId,jobId,excludeRunId,sinceMs));
  }

  beginCronTaskDispatch(workspaceId:string,runId:string,projectId:string):void{
    const changed=this.executeWithRetry(()=>this.db.prepare(`UPDATE cron_runs SET state='dispatching',task_id=?,project_id=?
      WHERE workspace_id=? AND id=? AND state='preparing' AND action_kind='command'
      AND EXISTS(SELECT 1 FROM cron_jobs WHERE id=cron_runs.job_id AND running=1 AND workspace_id=cron_runs.workspace_id)`)
      .run(runId,projectId,workspaceId,runId),"beginCronTaskDispatch");
    if(changed.changes!==1)throw new Error("cron_run_claim_lost");
  }

  private taskReceipt(run:CronRunEntry):boolean{
    if(!run.taskId)return false;
    return Boolean(this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND workspace_id=? AND automation_run_id=?")
      .get(run.taskId,run.workspaceId,run.id));
  }

  private activeRun(jobId:string):CronRunEntry|null{
    return (this.db.prepare("SELECT "+RUN_COLUMNS+" FROM cron_runs WHERE job_id=? AND state IN ('preparing','dispatching')")
      .get(jobId) as unknown as CronRunEntry|undefined)??null;
  }

  private receipt(run:CronRunEntry){
    if(!run.conversationId)return null;
    return (this.db.prepare(`SELECT r.status,r.generation,r.backend_kind AS backendKind,r.backend_session_id AS backendSessionId,
      r.turn_id AS turnId,json_extract(t.work_target_json,'$.projectId') AS projectId
      FROM conversation_send_requests r LEFT JOIN conversation_turns t
        ON t.workspace_id=r.workspace_id AND t.conversation_id=r.conversation_id AND t.generation=r.generation
        AND t.backend_kind=r.backend_kind AND t.backend_session_id=r.backend_session_id AND t.turn_id=r.turn_id
      WHERE r.workspace_id=? AND r.conversation_id=? AND r.actor_id=? AND r.request_id=?`)
      .get(run.workspaceId,run.conversationId,receiptActor,run.requestKey) as
      {status:string;generation:number;backendKind:string|null;backendSessionId:string|null;turnId:string|null;projectId:string|null}|undefined)??null;
  }

  /** Close the claim and update/remove the definition in one transaction.
   * A stale callback cannot finalize a later execution of the same job. */
  private finish(run:CronRunEntry,input:CronFinishInput):Extract<CronFinishResult,{updated:true}>{
    const receipt=this.receipt(run);
    if(input.outcome==="accepted"&&run.state!=="dispatching")throw new Error("cron_dispatch_not_started");
    if(input.outcome==="skipped"&&run.state!=="preparing")throw new Error("cron_skip_after_dispatch");
    // An accepted canonical receipt is stronger evidence than a callback error.
    const deferred=input.deferBusy===true && input.outcome==="failed" && run.mode==="scheduled" &&
      run.state==="dispatching" && run.actionKind==="agent" && run.scheduledForMs!==null && !receipt;
    const outcome=this.taskReceipt(run)||receipt?.status==="accepted"?"accepted":
      receipt?.status==="uncertain"||receipt?.status==="reserved"?"uncertain":deferred?"skipped":input.outcome;
    const accepted=outcome==="accepted"&&receipt?.status==="accepted"?receipt:null;
    const lastStatus=outcome==="accepted"?"ok":outcome==="skipped"?"skipped":"error";
    const proposedReason=deferred?"cron_target_busy":outcome===input.outcome?input.reasonCode:undefined;
    const reason=outcome==="accepted"?null:proposedReason??(outcome==="skipped"?"condition_not_matched":outcome==="failed"?"cron_run_failed":outcome==="uncertain"?"cron_dispatch_unconfirmed":"cron_run_interrupted");
    const changed=this.db.prepare(`UPDATE cron_runs SET state=?,reason_code=?,finished_at_ms=?,generation=?,
      backend_kind=?,backend_session_id=?,turn_id=?,project_id=? WHERE id=? AND state IN ('preparing','dispatching')`)
      .run(outcome,reason,input.finishedAtMs,receipt?.generation??null,accepted?.backendKind??null,
        accepted?.backendSessionId??null,accepted?.turnId??null,accepted?.projectId??run.projectId??null,run.id);
    if(changed.changes!==1)throw new Error("cron_run_claim_lost");
    if(deferred && outcome==="skipped"){
      // Retain the original due time, order and last actual result. Never replay an ambiguous send.
      const released=this.db.prepare("UPDATE cron_jobs SET running=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND running=1").run(run.jobId);
      if(released.changes!==1)throw new Error("cron_run_claim_lost");
      return {removed:false,updated:true,outcome};
    }
    const once=input.reschedule?.schedule?.kind==="at";
    const disable=Boolean(input.disable||outcome==="uncertain"||outcome==="interrupted"||
      (once&&(outcome==="skipped"||(outcome==="accepted"&&!input.reschedule?.deleteAfterRun))));
    const remove=Boolean(outcome==="accepted"&&(input.remove||(once&&input.reschedule?.deleteAfterRun)));
    // A manual run can finish after the scheduled occurrence became due.
    // Keep the stored time (including NULL) unless settlement pauses the job.
    const schedule=input.reschedule?.schedule;
    const preserveDue=!disable && run.mode==="manual" && schedule!==undefined && !once &&
      !(schedule.kind==="every" && input.reschedule?.resetInterval);
    const nextRunAtMs=disable||preserveDue?null:
      !input.reschedule?input.nextRunAtMs??null:
      outcome==="failed"?nextRunAfterError(input.reschedule,input.finishedAtMs)??null:
      nextRunAfterSuccess(input.reschedule,input.finishedAtMs)??null;
    const consumeRevisit = outcome === "accepted" && input.consumeRevisitAtMs !== undefined;
    const result=remove?this.db.prepare("DELETE FROM cron_jobs WHERE id=? AND running=1").run(run.jobId):
      this.db.prepare(`UPDATE cron_jobs SET running=0,enabled=CASE WHEN ? THEN 0 ELSE enabled END,
        next_run_at_ms=CASE WHEN ? THEN next_run_at_ms ELSE ? END,
        revisit_at_ms=CASE WHEN ? AND revisit_at_ms=? THEN NULL ELSE revisit_at_ms END,
        last_run_at_ms=?,last_status=?,last_error=?,last_duration_ms=?,
        last_probe_hash=CASE WHEN ? THEN ? ELSE last_probe_hash END,
        last_probe_excerpt=CASE WHEN ? THEN ? ELSE last_probe_excerpt END,
        disabled_by=CASE WHEN ? THEN ? ELSE disabled_by END,
        updated_at=CURRENT_TIMESTAMP WHERE id=? AND running=1`)
        .run(disable?1:0,preserveDue?1:0,nextRunAtMs,
          consumeRevisit?1:0,input.consumeRevisitAtMs??null,
          input.finishedAtMs,lastStatus,
          outcome==="accepted"?null:input.error??reason,Math.max(0,input.finishedAtMs-run.startedAtMs),
          input.lastProbeHash!==undefined?1:0,input.lastProbeHash??null,
          input.lastProbeExcerpt!==undefined?1:0,input.lastProbeExcerpt??null,
          input.disabledBy!==undefined?1:0,input.disabledBy??null,
          run.jobId);
    if(result.changes!==1)throw new Error("cron_run_claim_lost");
    if(disable||remove)this.skipQueuedEvents(run.jobId,remove?"definition_removed":"definition_paused");
    return {removed:remove,updated:true,outcome};
  }

  recoverStaleRunningCronJobs(olderThanSec:number,activeIds:string[]=[],workspaceId?:string):string[]{
    return this.transaction(()=>{
      const rows=this.db.prepare(`SELECT id FROM cron_jobs WHERE running=1
        AND updated_at<=datetime('now','-'||?||' seconds')
        ${workspaceId?"AND workspace_id=?":""}
        ${activeIds.length?`AND id NOT IN (${activeIds.map(()=>"?").join(",")})`:""}`)
        .all(olderThanSec,...(workspaceId?[workspaceId]:[]),...activeIds) as Array<{id:string}>;
      for(const {id} of rows){
        const run=this.activeRun(id);
        if(run){
          this.finish(run,{id,runId:run.id,finishedAtMs:Date.now(),disable:true,
            outcome:run.state==="dispatching"?"uncertain":"interrupted",
            reasonCode:run.state==="dispatching"?"cron_dispatch_unconfirmed":"cron_run_interrupted",
            error:"stale running state recovered"});
        }else{
          // A pre-migration or probe claim has no reliable execution identity.
          // Do not replay the old due occurrence.
          this.db.prepare(`UPDATE cron_jobs SET running=0,enabled=0,next_run_at_ms=NULL,last_status='error',
            last_error='stale running state recovered',updated_at=CURRENT_TIMESTAMP WHERE id=? AND running=1`).run(id);
          this.skipQueuedEvents(id,"definition_paused");
        }
      }
      return rows.map(row=>row.id);
    },"recoverStaleRunningCronJobs");
  }

  finishCronJob(input:CronFinishInput, onSkipped?: () => void):CronFinishResult{
    return this.transaction(()=>{
      const run=this.activeRun(input.id);
      if(!run||run.id!==input.runId)return {removed:false,updated:false};
      const result = this.finish(run,input);
      // Persist the Bot notice and its outbox entry in the same transaction as the pause.
      if (result.outcome === "skipped") onSkipped?.();
      return result;
    },"finishCronJob");
  }

  private selectCronJobsSql(whereClause: string): string {
    return `SELECT id,
                   name,
                   enabled,
                   trigger_json AS triggerJson,
                   workspace_id AS workspaceId,
                   conversation_id AS conversationId,
                   bot_id AS botId,
                   target_kind AS targetKind,
                   probe_json AS probeJson,
                   condition_json AS conditionJson,
                   decision_json AS decisionJson,
                   action_options_json AS actionOptionsJson,
                   message,
                   delete_after_run AS deleteAfterRun,
                   running,
                   next_run_at_ms AS nextRunAtMs,
                   revisit_at_ms AS revisitAtMs,
                   last_run_at_ms AS lastRunAtMs,
                   last_status AS lastStatus,
                   last_error AS lastError,
                   last_duration_ms AS lastDurationMs,
                   last_probe_hash AS lastProbeHash,
                   last_probe_excerpt AS lastProbeExcerpt,
                   disabled_by AS disabledBy,
                   created_at AS createdAt,
                   updated_at AS updatedAt
            FROM cron_jobs
            ${whereClause}`;
  }

  private rowToCronJob(row: Record<string, unknown>): CronJobEntry {
    const target = this.rowToCronTarget(row);
    const out: CronJobEntry = {
      id: String(row.id),
      name: String(row.name),
      enabled: Number(row.enabled) === 1,
      ...parseAutomationTiming(String(row.triggerJson)),
      workspaceId: String(row.workspaceId),
      conversationId: row.conversationId === null ? null : String(row.conversationId),
      target,
      message: String(row.message),
      deleteAfterRun: Number(row.deleteAfterRun) === 1,
      running: Number(row.running) === 1,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    };
    if (typeof row.actionOptionsJson === "string") {
      out.actionOptions = parseAutomationActionOptions(row.actionOptionsJson);
    }
    if (typeof row.probeJson === "string" && row.probeJson.length > 0) {
      out.probe = JSON.parse(row.probeJson) as CronJobProbe;
    }
    if (typeof row.conditionJson === "string" && row.conditionJson.length > 0) {
      out.condition = JSON.parse(row.conditionJson) as CronJobCondition;
    }
    if (typeof row.decisionJson === "string" && row.decisionJson.length > 0) {
      out.decision = JSON.parse(row.decisionJson) as CronJobDecision;
    }
    if (typeof row.lastProbeExcerpt === "string") {
      out.lastProbeExcerpt = row.lastProbeExcerpt;
    }
    if (row.nextRunAtMs !== null && row.nextRunAtMs !== undefined) {
      out.nextRunAtMs = Number(row.nextRunAtMs);
    }
    if (row.revisitAtMs !== null && row.revisitAtMs !== undefined) {
      out.revisitAtMs = Number(row.revisitAtMs);
    }
    if (row.lastRunAtMs !== null && row.lastRunAtMs !== undefined) {
      out.lastRunAtMs = Number(row.lastRunAtMs);
    }
    if (typeof row.lastStatus === "string" && row.lastStatus.length > 0) {
      out.lastStatus = row.lastStatus as "ok" | "error" | "skipped";
    }
    if (typeof row.lastError === "string" && row.lastError.length > 0) {
      out.lastError = String(row.lastError);
    }
    if (row.lastDurationMs !== null && row.lastDurationMs !== undefined) {
      out.lastDurationMs = Number(row.lastDurationMs);
    }
    if (typeof row.lastProbeHash === "string" && row.lastProbeHash.length > 0) {
      out.lastProbeHash = row.lastProbeHash;
    }
    if (typeof row.disabledBy === "string" && row.disabledBy.length > 0) {
      out.disabledBy = row.disabledBy as CronJobDisabledBy;
    }
    return out;
  }

  private conversationIdForTarget(id: string, target: CronJobTarget): string | null {
    switch (target.kind) {
      case "conversation": return target.conversationId;
      case "dedicated": return "conv_" + id;
      case "new_each_run": return null;
      case "bot": return null;
    }
  }

  private rowToCronTarget(row: Record<string, unknown>): CronJobTarget {
    if (row.targetKind === "conversation" && typeof row.conversationId === "string" && row.conversationId) {
      return { kind: "conversation", conversationId: row.conversationId };
    }
    if (row.targetKind === "dedicated") return { kind: "dedicated" };
    if (row.targetKind === "new_each_run") return { kind: "new_each_run" };
    if (row.targetKind === "bot" && typeof row.botId === "string" && row.botId) {
      return { kind: "bot", botId: row.botId };
    }
    throw new Error("invalid persisted cron target");
  }
}
