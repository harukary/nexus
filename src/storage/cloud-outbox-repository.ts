import type {DatabaseSync} from "node:sqlite";

export type CloudOutboxEvent = {
  seq:number; identity:string; eventType:string; targetId:string; occurredAt:number; attempts:number;
  projectName:string|null; threadName:string|null; automationName:string|null;
  /** Thread of an Automation or Task run, so viewing it can mark the event read. */
  threadId:string|null;
};

/** No cloud credentials are stored in the event database. Changing enrollment
 * discards the previous queue before new events can be captured. */
export class CloudOutboxRepository {
  constructor(private readonly db:DatabaseSync) {}
  configure(scopeHash:string|null):void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous=this.db.prepare("SELECT scope_hash AS hash FROM cloud_notification_state WHERE singleton=1").get()?.hash;
      if(scopeHash===null||previous!==scopeHash) {
        this.db.exec("DELETE FROM cloud_notification_outbox; DELETE FROM cloud_notification_state");
        if(scopeHash!==null)this.db.prepare("INSERT INTO cloud_notification_state(singleton,scope_hash) VALUES(1,?)").run(scopeHash);
      }
      this.db.exec("COMMIT");
    }catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  enabled():boolean {
    return this.db.prepare("SELECT 1 FROM cloud_notification_state").get()!==undefined;
  }
  /** Most recent turn change for a backend; usage only moves after activity. */
  latestTurnActivity(backend:string):string|null {
    return (this.db.prepare("SELECT MAX(updated_at) AS at FROM conversation_turns WHERE backend_kind=?").get(backend)?.at as string|null|undefined)??null;
  }
  usageLevel(backend:string):"ok"|"low"|"exhausted" {
    return (this.db.prepare("SELECT level FROM usage_alert_state WHERE backend_kind=?").get(backend)?.level as "ok"|"low"|"exhausted"|undefined)??"ok";
  }
  /** Stores the level and its notification together. */
  recordUsage(backend:string,level:"ok"|"low"|"exhausted",eventType:string|null,now:number):void {
    this.db.exec("BEGIN IMMEDIATE");
    try{
      this.db.prepare(`INSERT INTO usage_alert_state(backend_kind,level) VALUES(?,?)
        ON CONFLICT(backend_kind) DO UPDATE SET level=excluded.level`).run(backend,level);
      if(eventType)this.db.prepare(`INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
        SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM cloud_notification_state)`)
        .run(JSON.stringify(["usage",backend,eventType,now]),eventType,backend,now);
      this.db.exec("COMMIT");
    }catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  /** A failed Decision call skips its run, which no trigger reports. Cloud accepts a
   * fixed set of event types, so it is delivered as that run failing. */
  recordDecisionFailure(runId:string,now:number):void {
    this.db.prepare(`INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,automation_name)
      SELECT json_array('automation-decision',r.id),'automation.failed',r.id,?,
        CASE WHEN s.include_context=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=r.workspace_id AND p.id=r.project_id),1,512) END,
        CASE WHEN s.include_context=1 THEN substr(r.job_name,1,512) END
      FROM cron_runs r JOIN cloud_notification_state s ON s.singleton=1 WHERE r.id=?`).run(now,runId);
  }
  recordUserAbort(turn:{workspaceId:string;backendKind:string;backendSessionId:string;turnId:string}):void {
    this.db.prepare("INSERT OR IGNORE INTO user_turn_aborts(workspace_id,backend_kind,backend_session_id,turn_id) VALUES(?,?,?,?)")
      .run(turn.workspaceId,turn.backendKind,turn.backendSessionId,turn.turnId);
    this.db.exec("DELETE FROM user_turn_aborts WHERE created_at<datetime('now','-30 days')");
  }
  /** Read before startup reconciliation: the turns a restart may have lost. */
  runningTurnKeys():number[] {
    return this.db.prepare("SELECT rowid AS id FROM conversation_turns WHERE status='running'").all().map(row=>Number(row.id));
  }
  /** Turns a backend could not confirm after the restart. Those observed as
   * interrupted are already captured by the status trigger. */
  recordLostTurns(keys:number[],now:number):void {
    const insert=this.db.prepare(`INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name)
      SELECT json_array('turn-interrupted',t.workspace_id,t.backend_kind,t.backend_session_id,t.turn_id),'turn.interrupted',c.conversation_id,?,
        CASE WHEN s.include_context=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=c.workspace_id AND p.id=(SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id)),1,512) END,
        CASE WHEN s.include_context=1 THEN substr(c.title,1,512) END
      FROM conversation_turns t JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id AND c.generation=t.generation
      JOIN cloud_notification_state s ON s.singleton=1
      WHERE t.rowid=? AND t.status='unknown' AND c.execution_closed_at IS NULL`);
    for(const key of keys)insert.run(now,key);
  }
  includesContext(scopeHash:string):boolean {
    return this.db.prepare("SELECT include_context AS enabled FROM cloud_notification_state WHERE singleton=1 AND scope_hash=?").get(scopeHash)?.enabled===1;
  }
  setContext(scopeHash:string,enabled:boolean):void {
    this.db.exec("BEGIN IMMEDIATE");
    try{
      const changed=this.db.prepare("UPDATE cloud_notification_state SET include_context=? WHERE singleton=1 AND scope_hash=?").run(enabled?1:0,scopeHash);
      if(Number(changed.changes)!==1)throw new Error("cloud_enrollment_changed");
      if(!enabled)this.db.exec("UPDATE cloud_notification_outbox SET project_name=NULL,thread_name=NULL,automation_name=NULL");
      this.db.exec("COMMIT");
    }catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  next(scopeHash:string,now:number):CloudOutboxEvent|null {
    if(this.db.prepare("SELECT scope_hash AS hash FROM cloud_notification_state WHERE singleton=1").get()?.hash!==scopeHash)return null;
    this.db.prepare("DELETE FROM cloud_notification_outbox WHERE occurred_at<? OR attempts>=8").run(now-86_400_000);
    const row=this.db.prepare(`SELECT seq,event_identity AS identity,event_type AS eventType,target_id AS targetId,occurred_at AS occurredAt,attempts,
      project_name AS projectName,thread_name AS threadName,automation_name AS automationName,
      CASE WHEN event_type LIKE 'automation.%' OR event_type LIKE 'task.%' THEN COALESCE(
        (SELECT conversation_id FROM cron_runs WHERE id=target_id),
        (SELECT conversation_id FROM tasks WHERE id=target_id)) END AS threadId
      FROM cloud_notification_outbox WHERE next_attempt_at<=? ORDER BY seq LIMIT 1`).get(now);
    return (row as CloudOutboxEvent|undefined)??null;
  }
  remove(scopeHash:string,seq:number):void {
    this.db.prepare("DELETE FROM cloud_notification_outbox WHERE seq=? AND EXISTS(SELECT 1 FROM cloud_notification_state WHERE scope_hash=?)").run(seq,scopeHash);
  }
  retry(scopeHash:string,seq:number,nextAt:number):void {
    this.db.prepare("UPDATE cloud_notification_outbox SET attempts=attempts+1,next_attempt_at=? WHERE seq=? AND EXISTS(SELECT 1 FROM cloud_notification_state WHERE scope_hash=?)").run(nextAt,seq,scopeHash);
  }
}
