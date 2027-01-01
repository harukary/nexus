import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { SqliteStore } from "../../src/storage/sqlite.js";
import { TEST_MIGRATIONS, applyTestMigrations } from "../helpers/migrations.js";

describe("storage migrations", () => {
  it("preserves committed WAL data before pending migrations without duplicating current schemas",()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-migration-")));
    const store=new SqliteStore(path.join(root,"live.sqlite3"));
    const recovery=path.join(root,"recovery");
    const first={name:"001_initial",sql:"CREATE TABLE example(value TEXT); INSERT INTO example VALUES ('before');"};
    const second={name:"002_add",sql:"ALTER TABLE example ADD COLUMN extra TEXT;"};
    try{
      expect(store.protectMigrations([first],recovery)).toBeNull();
      store.applyMigrations([first]);
      store.migrate("INSERT INTO example VALUES ('wal');");
      expect(store.protectMigrations([first],recovery)).toBeNull();
      const snapshot=store.protectMigrations([first,second],recovery)!;
      expect(fs.statSync(snapshot).mode&0o777).toBe(0o600);
      const copy=new DatabaseSync(snapshot,{readOnly:true});
      try{
        expect(copy.prepare("SELECT value FROM example ORDER BY rowid").all().map(row=>row.value)).toEqual(["before","wal"]);
        expect(copy.prepare("SELECT name FROM schema_migrations").all().map(row=>row.name)).toEqual([first.name]);
      }finally{copy.close();}
      store.applyMigrations([first,second]);
      expect(store.protectMigrations([first,second],recovery)).toBeNull();
    }finally{store.close();fs.rmSync(root,{recursive:true,force:true});}
  });
  it("applies the real production migration list to a fresh database", () => {
    const store = new SqliteStore(":memory:");

    const first = store.applyMigrations(TEST_MIGRATIONS);
    expect(first.applied).toContain("001_initial_schema.sql");
    const second = store.applyMigrations(TEST_MIGRATIONS);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(TEST_MIGRATIONS.map(({ name }) => name));

    store.close();
  });

  it("freezes historical Thread ownership and settles abandoned work without erasing evidence (#86, #93)",()=>{
    const store=new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name<"039_"));
      store.migrate(`
        INSERT INTO conversations(workspace_id,conversation_id,generation,context_start_generation)
        VALUES ('default','old',2,1),('default','sibling',1,0),('default','ordinary',0,0);
        INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,direction,kind,phase,draft_text)
        VALUES ('default','old',0,'old','inbound','user','final','Historical'),
               ('default','old',1,'active','inbound','user','final','Retained context'),
               ('default','old',2,'current','inbound','user','final','Current input');
        INSERT INTO conversation_send_requests(workspace_id,conversation_id,actor_id,request_id,request_hash,status,generation)
        VALUES ('default','old','legacy:task','task:finished:finished','hash','uncertain',1),
               ('default','old','user','accepted','hash','accepted',0),
               ('default','old','user','current','hash','uncertain',2);
        INSERT INTO tasks(id,workspace_id,conversation_id,command_json,command_display,cwd,status,log_path,result_path,notified_started_at)
        VALUES ('finished','default','old','[]','test','/tmp','succeeded','log','result',CURRENT_TIMESTAMP),
               ('detached','default','old','[]','test','/tmp','succeeded','log','result',CURRENT_TIMESTAMP),
               ('sibling-detached','default','sibling','[]','test','/tmp','succeeded','log','result',CURRENT_TIMESTAMP),
               ('ordinary-sibling','default','sibling','[]','test','/tmp','queued','log','result',NULL);
        INSERT INTO nexus_goals(id,workspace_id,conversation_id,objective,status,created_by)
        VALUES ('orphan','default','old','Preserve goal','waiting','user'),
               ('with-sibling','default','sibling','Ordinary work','waiting','user'),
               ('unrelated','default','ordinary','Other goal','paused','user');
        INSERT INTO nexus_goal_task_attachments(goal_id,goal_generation,task_id,detached_at,detach_reason)
        VALUES ('orphan',1,'detached',CURRENT_TIMESTAMP,'parent_generation_changed'),
               ('with-sibling',1,'sibling-detached',CURRENT_TIMESTAMP,'parent_generation_changed'),
               ('with-sibling',1,'ordinary-sibling',NULL,NULL);
        INSERT INTO conversation_queues(workspace_id,conversation_id) VALUES ('default','old');
        INSERT INTO conversation_queue_items(id,workspace_id,conversation_id,actor_id,request_id,request_hash,generation,position,status,input_json,settings_json)
        VALUES ('stale','default','old','user','q1','hash',1,0,'uncertain','{"text":"Keep old input"}','{}'),
               ('current','default','old','user','q2','hash',2,1,'queued','{"text":"Current input"}','{}');
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      const repo=store.conversations,ws="default";
      expect(repo.get(ws,"old")).toMatchObject({generation:2,contextStartGeneration:1,executionClosedAt:null});
      expect(repo.listMessages(ws,"old",10).map(m=>m.text)).toEqual(["Historical","Retained context","Current input"]);
      expect(repo.listContextMessages(ws,"old",1,2).map(m=>m.text)).toEqual(["Retained context","Current input"]);
      expect(repo.getSendRequest({workspaceId:ws,conversationId:"old",actorId:"legacy:task",requestId:"task:finished:finished"})).toMatchObject({status:"uncertain",generation:1});
      expect(repo.getSendRequest({workspaceId:ws,conversationId:"old",actorId:"user",requestId:"accepted"})).toMatchObject({status:"accepted",generation:0});
      expect(repo.requiresRecovery(ws,"old")).toBe(true);
      expect(store.getTask("finished")?.finishNotificationAbandonedAt).toBeTruthy();
      expect(store.getTask("finished")?.notifiedFinishedAt).toBeUndefined();
      expect(store.getNexusGoalById("orphan")).toMatchObject({status:"paused",objective:"Preserve goal"});
      expect(store.getNexusGoalById("with-sibling")?.status).toBe("waiting");
      expect(store.getNexusGoalTaskAttachment("ordinary-sibling")?.detachedAt).toBeUndefined();
      expect(store.getNexusGoalById("unrelated")?.status).toBe("paused");
      const queue=store.conversationQueue;
      expect(queue.get({workspaceId:ws,conversationId:"old"},"stale")).toMatchObject({status:"removed",errorCode:"historical_context_retired",input:{text:"Keep old input"}});
      expect(queue.get({workspaceId:ws,conversationId:"old"},"current")).toMatchObject({status:"queued"});
      expect(()=>store.migrate("UPDATE conversations SET generation=3 WHERE conversation_id='old'")).toThrow(/conversation_execution_generation_immutable/);
      expect(store.applyMigrations(TEST_MIGRATIONS).applied).toEqual([]);
    }finally{store.close();}
  });

  it("retires the empty legacy adapter queue and rolls back intact when legacy inputs remain",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-retire-opencode-"));
    const dbPath=path.join(root,"db.sqlite");
    let store=new SqliteStore(dbPath);
    let read:DatabaseSync|undefined;
    const name="034_retire_opencode_message_queue.sql";
    const payload=JSON.stringify({sessionId:"session",turnId:"old-turn",workspaceId:"default",conversationId:"old",message:"Original pending input"});
    try{
      store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name<name));
    }finally{store.close();}
    try{
      read=new DatabaseSync(dbPath);
      read.prepare("INSERT INTO opencode_message_queue(turn_id,payload) VALUES (?,?)").run("old-turn",payload);
      read.close();read=undefined;
      store=new SqliteStore(dbPath);
      expect(()=>store.applyMigrations(TEST_MIGRATIONS)).toThrow(/legacy_opencode_queue_nonempty_recover_on_previous_release/);
      store.close();
      read=new DatabaseSync(dbPath);
      expect(read.prepare("SELECT turn_id,payload FROM opencode_message_queue").all()).toEqual([{turn_id:"old-turn",payload}]);
      expect(read.prepare("SELECT name FROM schema_migrations WHERE name=?").get(name)).toBeUndefined();
      // Simulate an operator having safely resolved the input in the prior release.
      read.prepare("DELETE FROM opencode_message_queue WHERE turn_id=?").run("old-turn");
      read.close();read=undefined;
      store=new SqliteStore(dbPath);
      expect(store.applyMigrations(TEST_MIGRATIONS).applied).toContain(name);
      expect(()=>store.migrate("SELECT * FROM opencode_message_queue")).toThrow(/no such table/);
      expect(store.applyMigrations(TEST_MIGRATIONS).applied).toEqual([]);
    }finally{
      read?.close();
      try{store.close();}catch{/* Already closed before inspection. */}
      fs.rmSync(root,{recursive:true,force:true});
    }
  });

  it("preserves scheduled definitions and receipt identities without fabricating historical snapshots",()=>{
    const store=new SqliteStore(":memory:");
    try{
      store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name<"028_"));
      store.migrate(`
        INSERT INTO cron_jobs(id,name,enabled,schedule_kind,schedule_hour,schedule_minute,schedule_timezone,workspace_id,
          conversation_id,target_kind,message,delete_after_run,running,next_run_at_ms,created_at,updated_at,probe_json,condition_json)
        VALUES ('old','Old',1,'daily',8,30,'Asia/Tokyo','default','conv_old','dedicated','fixture',0,1,123456,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,
          '{"kind":"command","command":"true"}','{"kind":"command_success"}');
        INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,started_at_ms,state,request_key)
        VALUES ('old-run','default','old','Old','scheduled','dedicated',123456,123456,'preparing','old-receipt');
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.getCronJob("old")).toMatchObject({enabled:true,running:true,nextRunAtMs:123456,conversationId:"conv_old",
        schedule:{kind:"daily",hour:8,minute:30,timeZone:"Asia/Tokyo"},probe:{kind:"command",command:"true"},condition:{kind:"command_success"}});
      expect(store.getCronRun("default","old-run")).toMatchObject({state:"preparing",requestKey:"old-receipt",definitionRevision:null,triggerIdentity:null});
      expect(store.getCronRunDefinition("default","old-run")).toBeNull();
    }finally{store.close();}
  });

  it("retires only the built-in review definition and preserves ordinary definitions and input provenance",()=>{
    const store=new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name<"030_"));
      const trigger='{"kind":"schedule","schedule":{"kind":"daily","hour":4,"minute":0,"timeZone":"Asia/Tokyo"}}';
      store.migrate(`
        INSERT INTO cron_jobs(id,name,enabled,trigger_json,workspace_id,conversation_id,target_kind,message,delete_after_run,running,created_at,updated_at)
        VALUES
          ('retired','global-context-review-daily',1,'${trigger}','default','system:global-context-review','conversation','retired',0,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
          ('ordinary','global-context-review-daily',1,'${trigger}','default','ordinary','conversation','keep',0,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      `);
      store.recordConversationInput({workspaceId:"default",conversationId:"ordinary",inputKey:"human:one",origin:"human",backendKind:"codex",backendSessionId:"session",turnId:"turn"});
      const before=store.getLatestHumanConversationInput("default","ordinary");
      store.migrate(`INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,started_at_ms,state,request_key,conversation_id)
        VALUES ('retired-run','default','retired','global-context-review-daily','scheduled','conversation',123456,'dispatching','retired-key','system:global-context-review');`);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.getCronJob("retired")).toBeNull();
      expect(store.getCronJob("ordinary")).toMatchObject({enabled:true,message:"keep"});
      expect(store.getLatestHumanConversationInput("default","ordinary")).toBe(before);
      expect(store.getCronRun("default","retired-run")).toMatchObject({state:"uncertain",reasonCode:"automation_retired"});
    } finally {store.close();}
  });

  it("migrates 050_bot_automations by dropping legacy bot check tables and legacy bot-action jobs while preserving triggers", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "050_"));
      const trigger = '{"kind":"schedule","schedule":{"kind":"every","everySec":3600}}';
      store.migrate(`
        INSERT INTO bots(id,workspace_id,slug,name,is_leader,status) VALUES('bot_1','default','leader','Nex',1,'active');
        INSERT INTO bot_checks(id,bot_id,name) VALUES('chk_1','bot_1','legacy check');
        INSERT INTO cron_jobs(id,name,enabled,trigger_json,workspace_id,conversation_id,target_kind,message,delete_after_run,running,action_options_json,created_at,updated_at)
        VALUES
          ('legacy-bot','Legacy Bot Check',1,'${trigger}','default',NULL,'new_each_run','Bot check',0,0,'{"kind":"bot","botId":"bot_1","checkId":"chk_1"}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
          ('keep-thread','Keep Thread Job',1,'${trigger}','default','conv_1','conversation','Run check',0,0,'{"kind":"agent"}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.getCronJob("legacy-bot")).toBeNull();
      expect(store.getCronJob("keep-thread")).toMatchObject({ enabled: true, message: "Run check" });
      store.addCronJob({
        id: "new-bot-job", workspaceId: "default", name: "Bot Daily", enabled: true,
        schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
        target: { kind: "bot", botId: "bot_1" }, message: "Summarize.", actionOptions: { kind: "agent" }
      });
      expect(store.listCronJobsForBot("default", "bot_1")).toMatchObject([{ id: "new-bot-job", target: { kind: "bot", botId: "bot_1" } }]);
    } finally { store.close(); }
  });

  it("migrates 053_bot_notices by carrying asks over and releasing the unanswered-run counter", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "053_"));
      store.migrate(`
        INSERT INTO bots(id,workspace_id,slug,name,is_leader,status) VALUES('bot_1','default','leader','Nex',1,'active');
        INSERT INTO bot_asks(id,bot_id,text,options_json,scope,state,topic_key) VALUES
          ('open','bot_1','Ship?','["yes"]','once','pending','release'),
          ('old','bot_1','Publish?','["yes"]','once','dismissed',NULL);
        INSERT INTO cron_jobs(id,name,enabled,trigger_json,workspace_id,target_kind,bot_id,message,delete_after_run,running,unanswered_runs,disabled_by,created_at,updated_at)
        VALUES('quiet','Patrol',0,'{"kind":"schedule","schedule":{"kind":"every","everySec":3600}}','default','bot','bot_1','Look',0,0,3,'unresponsive',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.bots.listOpenNotices("bot_1", "ask")).toMatchObject([{ id: "open", topicKey: "release", text: "Ship?" }]);
      expect(store.bots.getNotice("bot_1", "old")).toMatchObject({ kind: "ask", state: "dismissed", topicKey: "old" });
      expect(store.getCronJob("quiet")).toMatchObject({ enabled: false, disabledBy: "operator" });
      // Existing Bots count as just looked at, so nothing rests merely because of the upgrade.
      expect(store.bots.attention("bot_1")).toMatchObject({ unseen: 0, quiet: false });
    } finally { store.close(); }
  });

  it("migrates 060_automation_revisit_at with NULL compatibility and positive timestamp check", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "060_"));
      store.migrate(`
        INSERT INTO bots(id,workspace_id,slug,name,is_leader,status) VALUES('bot_1','default','leader','Nex',1,'active');
        INSERT INTO cron_jobs(id,name,enabled,trigger_json,workspace_id,target_kind,bot_id,message,delete_after_run,running,created_at,updated_at)
        VALUES('existing','Watch',1,'{"kind":"schedule","schedule":{"kind":"every","everySec":3600}}','default','bot','bot_1','Look',0,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      `);
      const applied = store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "061_"));
      expect(applied.applied).toEqual(["060_automation_revisit_at.sql"]);
      expect(store.getCronJob("existing")).toMatchObject({ id: "existing", enabled: true });
      expect(store.getCronJob("existing")?.revisitAtMs).toBeUndefined();
      expect(() => store.migrate("UPDATE cron_jobs SET revisit_at_ms = 0 WHERE id = 'existing'")).toThrow(/CHECK constraint/);
      store.migrate("UPDATE cron_jobs SET revisit_at_ms = 1799999999000 WHERE id = 'existing'");
      expect(store.getCronJob("existing")?.revisitAtMs).toBe(1799999999000);
    } finally { store.close(); }
  });

  it("upgrades 061 Bots in place, preserving preferences, inbox, indexes and foreign keys", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot-migration-"));
    const file = path.join(root, "test.sqlite3");
    const store = new SqliteStore(file);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const at = TEST_MIGRATIONS.findIndex(m => m.name.startsWith("062_"));
      expect(TEST_MIGRATIONS[at - 1]?.name).toMatch(/^061_/);
      store.applyMigrations(TEST_MIGRATIONS.slice(0, at));
      store.migrate(`INSERT INTO bots(id,workspace_id,slug,name,is_leader,status,revision,pinned_at,last_read_message_id)
          VALUES('b','default','ops','Ops',1,'active',9,'2026-01-01',42);
        INSERT INTO bot_wakes(id,bot_id,reason,source_key) VALUES('w','b','automation','automation:r')`);
      const columns = () => db.prepare("PRAGMA table_info(bots)").all().map(c => c.name);
      const indexes = () => db.prepare("PRAGMA index_list(bots)").all();
      const before = columns(), originalIndexes = indexes();
      const migration = TEST_MIGRATIONS[at]!;
      const column = /DROP COLUMN (\w+)/.exec(migration.sql)![1]!;
      expect(before).toContain(column);
      store.migrate(`UPDATE bots SET ${column}=0`);
      expect(store.applyMigrations(TEST_MIGRATIONS.slice(0, at + 1)).applied).toEqual([migration.name]);
      expect(columns()).toEqual(before.filter(name => name !== column));
      expect(indexes()).toEqual(originalIndexes);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(store.bots.getBot("default", "b")).toMatchObject({ revision: 9, pinnedAt: "2026-01-01", lastReadMessageId: 42 });
      expect(store.bots.listWakes("b", "pending")).toMatchObject([{ id: "w", sourceKey: "automation:r" }]);
      expect(() => store.migrate("INSERT INTO bot_wakes(id,bot_id,reason,source_key) VALUES('x','missing','automation','x')"))
        .toThrow(/FOREIGN KEY/);
    } finally {
      db.close();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves historical approval outcomes and prevents replay of old timeout attempts", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "016_"));
      store.migrate(`
        INSERT INTO pending_approvals (request_key,workspace_id,thread_id,turn_id,backend_kind,method,payload_json,status,created_at,status_updated_at,attempt_count)
        VALUES
          ('unattempted','default','s','t','codex','command','{}','pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,0),
          ('requeued','default','s','t','codex','command','{}','pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1),
          ('timeout','default','s','t','codex','command','{}','timing_out',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1),
          ('forwarding','default','s','t','codex','command','{}','forwarding',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,0),
          ('resolved','default','s','t','codex','command','{}','accepted',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,0);
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.markInterruptedApprovalSubmissionsUncertain("default")).toBe(2);
      expect(store.getApprovalByRequestKey("requeued")).toMatchObject({status:"uncertain",attemptedDecision:"decline"});
      expect(store.getApprovalByRequestKey("timeout")).toMatchObject({status:"uncertain",attemptedDecision:"decline"});
      expect(store.getApprovalByRequestKey("forwarding")).toMatchObject({status:"uncertain"});
      expect(store.getApprovalByRequestKey("forwarding")?.attemptedDecision).toBeUndefined();
      expect(store.getApprovalByRequestKey("resolved")?.status).toBe("accepted");
      expect(store.listPendingApprovals(10).map(row=>row.requestKey)).toEqual(["unattempted"]);
    } finally {store.close();}
  });

  it("bounds historical draft invalidations during migration without dropping committed events",()=>{
    const store=new SqliteStore(":memory:");
    try{
      store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name<"011_"));
      store.migrate(`
        INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','old');
        INSERT INTO conversation_events(workspace_id,conversation_id,event_type,payload_json) VALUES ('default','old','message.upserted','{"phase":"final","messageId":1}');
        WITH RECURSIVE snapshots(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM snapshots WHERE n<530)
        INSERT INTO conversation_events(workspace_id,conversation_id,event_type,payload_json,source_key)
        SELECT 'default','old','message.upserted','{"phase":"streaming","messageId":2}','draft:'||n FROM snapshots;
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      const repo=store.conversations;
      const events=repo.listEvents("default","old",0,600);
      expect(events).toHaveLength(513);
      expect(events[0]?.payload.phase).toBe("final");
      expect(repo.isSyncCursorValid("default","old",1)).toBe(false);
      expect(repo.isSyncCursorValid("default","old",19)).toBe(true);
      expect(repo.latestSeq("default","old")).toBe(531);
    }finally{store.close();}
  });

  it("migrates existing attachments into relational message membership and derives reference ownership", () => {
    const store=new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name < "008_"));
      store.migrate(`
        INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','parent');
        INSERT INTO artifacts(id,workspace_id,conversation_id,original_name,mime_type,size_bytes,sha256,storage_key,uploaded_by,referenced)
          VALUES ('a','default','parent','a.txt','text/plain',1,'hash','a','user',1),('b','default','parent','b.txt','text/plain',1,'hash','b','user',0);
        INSERT INTO session_messages(workspace_id,thread_id,provider,direction,text,conversation_id,created_at,artifact_ids_json)
          VALUES ('default','native','ui','inbound','question','parent',CURRENT_TIMESTAMP,'["a","b","a","missing"]');
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.conversations.listMessages("default","parent",10)[0]?.artifactIds).toEqual(["a","b"]);
      expect(store.artifacts.getArtifact("a")?.referenced).toBe(true);
      expect(store.artifacts.getArtifact("b")?.referenced).toBe(true);
      expect(store.artifacts.deleteArtifact("a")).toBe(false);
      expect(store.conversations.delete("default","parent",0).sort()).toEqual(["a","b"]);
      expect(store.artifacts.getArtifact("a")).toBeNull();
    } finally { store.close(); }
  });

  it("enforces goal uniqueness, task attachment foreign keys, and cascading deletion", () => {
    const store = new SqliteStore(":memory:");
    try {
      applyTestMigrations(store);
      store.migrate(`
        INSERT INTO tasks(id, workspace_id, conversation_id, command_json, command_display, cwd, status, log_path, result_path)
        VALUES ('task', 'default', 'conversation', '[]', 'test', '/tmp', 'succeeded', '/tmp/log', '/tmp/result');
        INSERT INTO nexus_goals(id, workspace_id, conversation_id, objective, status, created_by)
        VALUES ('goal', 'default', 'conversation', 'Preserve me', 'paused', 'user');
        INSERT INTO nexus_goal_task_attachments(goal_id, goal_generation, task_id)
        VALUES ('goal', 1, 'task');
      `);
      expect(store.getNexusGoalById("goal")).toMatchObject({ objective: "Preserve me", status: "paused" });
      expect(store.getNexusGoalTaskAttachment("task")).toMatchObject({ goalId: "goal", taskId: "task" });
      expect(() => store.migrate("INSERT INTO nexus_goals(id, workspace_id, conversation_id, objective, status, created_by) VALUES ('duplicate', 'default', 'conversation', 'Duplicate', 'active', 'user')")).toThrow(/UNIQUE constraint/);
      expect(() => store.migrate("INSERT INTO nexus_goal_task_attachments(goal_id, goal_generation, task_id) VALUES ('missing', 1, 'task')")).toThrow(/FOREIGN KEY constraint/);
      store.migrate("DELETE FROM nexus_goals WHERE id = 'goal'");
      expect(store.getNexusGoalTaskAttachment("task")).toBeNull();
    } finally {
      store.close();
    }
  });

  it("stores nexus goals and task attachments", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);

    const goal = store.createNexusGoal({
      id: "goal-1",
      workspaceId: "default",
      conversationId: "conv-1",
      objective: "finish the delegated work",
      createdBy: "user",
      minUsageRemainingPercent: 20
    });
    expect(goal.status).toBe("active");
    expect(goal.minUsageRemainingPercent).toBe(20);
    expect(store.markNexusGoalContinuationRequested({ id: goal.id, reason: "goal_started" })?.continuationReason).toBe(
      "goal_started"
    );
    expect(store.listNexusGoalsWithPendingContinuation()).toHaveLength(1);
    const requestId = store.getNexusGoalById(goal.id)!.continuationRequestId!;
    expect(store.claimNexusGoalContinuation({ id: goal.id, requestId, token: "sending:goal" })).toBe(true);
    expect(store.claimNexusGoalContinuation({ id: goal.id, requestId, token: "sending:goal-2" })).toBe(false);
    expect(store.releaseNexusGoalContinuation({ id: goal.id, token: "sending:goal", error: "busy" })).toBe(true);
    expect(store.listNexusGoalsWithPendingContinuation()).toHaveLength(1);

    store.createTask({
      id: "11111111-1111-4111-8111-111111111111",
      workspaceId: "default",
      conversationId: "conv-1",
      command: ["echo", "ok"],
      commandDisplay: "echo ok",
      cwd: "/tmp",
      logPath: "/tmp/task.log",
      resultPath: "/tmp/result.json"
    });
    const attachment = store.attachTaskToCurrentNexusGoal({
      workspaceId: "default",
      conversationId: "conv-1",
      taskId: "11111111-1111-4111-8111-111111111111",
      role: "worker"
    });
    expect(attachment?.goalId).toBe("goal-1");
    expect(store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "conv-1" })?.status).toBe("waiting");

    store.markTaskFinished({
      id: "11111111-1111-4111-8111-111111111111",
      status: "succeeded",
      exitCode: 0
    });
    expect(store.listNexusGoalTaskAttachmentsMissingTerminalMark()).toHaveLength(1);
    expect(store.markNexusGoalTaskTerminal("11111111-1111-4111-8111-111111111111")?.terminalAt).toBeDefined();
    expect(store.listNexusGoalTaskAttachmentsMissingTerminalMark()).toHaveLength(0);
    expect(store.countUnfinishedNexusGoalTasks({ goalId: "goal-1", goalGeneration: 1 })).toBe(0);
    store.updateNexusGoalStatus({ id: "goal-1", status: "active" });
    expect(store.listNexusGoalTaskContinuationsReady()).toHaveLength(1);
    expect(
      store.claimNexusGoalTaskResume({
        taskId: "11111111-1111-4111-8111-111111111111",
        token: "sending:test"
      })
    ).toBe(true);
    expect(
      store.claimNexusGoalTaskResume({
        taskId: "11111111-1111-4111-8111-111111111111",
        token: "sending:test-2"
      })
    ).toBe(false);

    store.close();
  });

  it("cuts over Cron targets without deleting logical conversations or provider sessions", () => {
    const store = new SqliteStore(":memory:");
    try {
      const migrationName = "005_native_cron_targets.sql";
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < migrationName));
      store.migrate(`
        INSERT INTO cron_jobs(id, name, enabled, schedule_kind, schedule_every_sec, workspace_id, conversation_id, target_kind, target_conversation_id, message, delete_after_run, running, created_at, updated_at)
        VALUES ('native', 'Native', 1, 'every', 60, 'default', 'old-id', 'conversation', 'conv_keep', 'Keep', 0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
               ('old-transport', 'Old', 0, 'every', 60, 'default', 'old-channel', 'discord_channel', NULL, 'Replace', 0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `);
      store.migrate(`
        INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','conv_keep');
        INSERT INTO conversation_backend_sessions(workspace_id,conversation_id,backend_kind,backend_session_id)
        VALUES ('default','conv_keep','claude','keep-session');
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.getCronJob("native")).toMatchObject({ conversationId: "conv_keep", target: { kind: "conversation", conversationId: "conv_keep" } });
      expect(store.getCronJob("old-transport")).toBeNull();
      expect(store.getBackendSession({ workspaceId: "default", conversationId: "conv_keep", backendKind: "claude" })?.backendSessionId).toBe("keep-session");
      expect(() => store.migrate("SELECT target_guild_id FROM cron_jobs")).toThrow(/no such column/);
    } finally { store.close(); }
  });

  it("removes obsolete Discord cleanup schedules without deleting conversation history", () => {
    const store = new SqliteStore(":memory:");
    try {
      const migrationName = "003_remove_discord_thread_lifecycle.sql";
      store.applyMigrations(TEST_MIGRATIONS.filter(migration => migration.name < migrationName));
      store.migrate(`
        INSERT INTO discord_thread_lifecycle
          (workspace_id, conversation_id, guild_id, parent_channel_id, thread_id, status, reason, closed_at, cleanup_after, updated_at)
        VALUES ('default','old-conversation','guild','parent','native-thread','closed_pending_cleanup','archived',
          '2000-01-01','2000-01-08',CURRENT_TIMESTAMP);
        INSERT INTO session_messages (workspace_id, thread_id, provider, direction, text, conversation_id, created_at)
        VALUES ('default','native-thread','ui','inbound','Keep this conversation','old-conversation',CURRENT_TIMESTAMP);
      `);
      expect(store.applyMigrations(TEST_MIGRATIONS).applied).toEqual(TEST_MIGRATIONS.filter(migration => migration.name >= migrationName).map(migration => migration.name));
      expect(() => store.migrate("SELECT * FROM discord_thread_lifecycle")).toThrow(/no such table/);
      expect(store.conversations.listMessages("default", "old-conversation", 10).map(message => message.text))
        .toEqual(["Keep this conversation"]);
    } finally {
      store.close();
    }
  });

  it("removes obsolete transport presentation without deleting native history", () => {
    const store = new SqliteStore(":memory:");
    try {
      const name = "006_remove_discord_presentation.sql";
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < name));
      store.migrate(`
        INSERT INTO discord_turn_presentation (workspace_id, thread_id, turn_id, conversation_id)
        VALUES ('default', 'session-keep', 'turn-old', 'conv_keep');
        INSERT INTO session_messages (workspace_id, thread_id, provider, direction, text, conversation_id, created_at)
        VALUES ('default','session-keep','ui','inbound','Preserve history','conv_keep',CURRENT_TIMESTAMP);
      `);
      store.migrate(`
        INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','conv_keep');
        INSERT INTO conversation_backend_sessions(workspace_id,conversation_id,backend_kind,backend_session_id)
        VALUES ('default','conv_keep','claude','session-keep');
      `);
      expect(store.applyMigrations(TEST_MIGRATIONS).applied).toContain(name);
      expect(() => store.migrate("SELECT * FROM discord_turn_presentation")).toThrow(/no such table/);
      expect(store.conversations.listMessages("default", "conv_keep", 10).map(m => m.text)).toEqual(["Preserve history"]);
      expect(store.getBackendSession({ workspaceId: "default", conversationId: "conv_keep", backendKind: "claude" })?.backendSessionId).toBe("session-keep");
    } finally { store.close(); }
  });

  it("applies each migration atomically with migration record insert", () => {
    const store = new SqliteStore(":memory:");

    expect(() =>
      store.applyMigrations([
        {
          name: "001_bad",
          sql: `
CREATE TABLE migration_atomic_test (
  id INTEGER PRIMARY KEY
);
SELECT * FROM missing_table_for_atomicity;
`.trim()
        }
      ])
    ).toThrow();

    const res = store.applyMigrations([
      {
        name: "001_bad",
        sql: `
CREATE TABLE migration_atomic_test (
  id INTEGER PRIMARY KEY
);
`.trim()
      }
    ]);
    expect(res.applied).toEqual(["001_bad"]);

    // If the first failed run had partially committed, this insert would fail.
    expect(() => store.migrate(`INSERT INTO migration_atomic_test(id) VALUES (1);`)).not.toThrow();

    store.close();
  });

  it("keeps workspace-scoped conversation thread mapping and latest schema columns", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);

    store.upsertConversationThread({
      workspaceId: "ws-a",
      conversationId: "conv-1",
      threadId: "thread-a"
    });
    store.upsertConversationThread({
      workspaceId: "ws-b",
      conversationId: "conv-1",
      threadId: "thread-b"
    });

    expect(store.getConversationThread({ workspaceId: "ws-a", conversationId: "conv-1" })?.threadId).toBe("thread-a");
    expect(store.getConversationThread({ workspaceId: "ws-b", conversationId: "conv-1" })?.threadId).toBe("thread-b");

    const settings = store.getSettings();
    expect(settings.approvalPolicy).toBe("never");
    expect(settings.cwdPolicy).toBe("unrestricted");

    expect(() =>
      store.migrate(
        `INSERT INTO session_profiles (session_key, model, reasoning_effort, send_policy, updated_at)
         VALUES ('s1', 'm1', 'medium', 'allow', CURRENT_TIMESTAMP);`
      )
    ).toThrow(/no such table: session_profiles/i);

    store.close();
  });

  it("returns unique conversation count when deleting backend sessions by session id", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);

    store.upsertConversationThread({
      workspaceId: "ws-a",
      conversationId: "conv-1",
      threadId: "thread-1"
    });
    const deleted = store.deleteBackendSessionsBySessionId({
      workspaceId: "ws-a",
      backendKind: "codex",
      backendSessionId: "thread-1"
    });
    expect(deleted).toBe(1);
    expect(store.getConversationThread({ workspaceId: "ws-a", conversationId: "conv-1" })).toBeNull();

    store.close();
  });

  it("migrates canonical bindings to registered Threads and removes retired mapping tables", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "009_"));
      store.migrate(`
        INSERT INTO conversation_backend_sessions(workspace_id,conversation_id,backend_kind,backend_session_id,updated_at)
          VALUES ('ws-a','bound','codex','native','2025-01-01 00:00:00');
        INSERT INTO conversation_threads(workspace_id,conversation_id,thread_id,updated_at)
          VALUES ('ws-a','legacy-only','retired',CURRENT_TIMESTAMP);
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      expect(store.conversations.list("ws-a", 10).map(row => row.conversationId)).toEqual(["bound"]);
      expect(store.getBackendSession({workspaceId:"ws-a",conversationId:"bound",backendKind:"codex"})).toMatchObject({backendSessionId:"native"});
      expect(() => store.migrate("SELECT * FROM conversation_threads")).toThrow(/no such table/);
      expect(() => store.migrate("SELECT * FROM conversation_cwd_requests")).toThrow(/no such table/);
      expect(() => store.migrate(`INSERT INTO conversation_backend_sessions(workspace_id,conversation_id,backend_kind,backend_session_id)
        VALUES ('ws-a','orphan','codex','native-2')`)).toThrow(/FOREIGN KEY/);
      expect(store.conversations.get("ws-a","orphan")).toBeNull();
    } finally { store.close(); }
  });

  it("returns latest backend session preference per conversation", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);

    store.migrate(
      `INSERT INTO conversations(workspace_id, conversation_id) VALUES ('ws-a', 'conv-pref');
       INSERT INTO conversation_backend_sessions (workspace_id, conversation_id, backend_kind, backend_session_id, updated_at)
       VALUES
         ('ws-a', 'conv-pref', 'codex', 'thread-codex', '2025-01-01 00:00:00'),
         ('ws-a', 'conv-pref', 'opencode', 'thread-opencode', '2025-01-01 00:00:01');`
    );

    expect(
      store.getPreferredBackendSession({
        workspaceId: "ws-a",
        conversationId: "conv-pref"
      })
    ).toEqual({
      backendKind: "opencode",
      backendSessionId: "thread-opencode",
      updatedAt: "2025-01-01 00:00:01"
    });

    store.close();
  });

  it("stores backend monitoring raw events in dedicated tables", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);

    store.addCodexBackendEvent({
      workspaceId: "ws-a",
      conversationId: "conv-codex",
      threadId: "thread-codex",
      turnId: "turn-codex",
      requestId: "req-codex",
      eventMethod: "turn/started",
      payloadJson: "{}"
    });
    store.addOpencodeBackendEvent({
      workspaceId: "ws-a",
      conversationId: "conv-opencode",
      threadId: "thread-opencode",
      turnId: "turn-opencode",
      eventType: "backend.opencode.turn_started",
      payloadJson: "{}"
    });
    store.addClaudeBackendEvent({
      workspaceId: "ws-a",
      conversationId: "conv-claude",
      threadId: "thread-claude",
      turnId: "turn-claude",
      requestId: "req-claude",
      eventType: "backend.claude.turn_started",
      payloadJson: "{}"
    });
    store.addOpencodeBackendEvent({
      workspaceId: "ws-a",
      conversationId: "conv-opencode",
      threadId: "thread-opencode",
      turnId: "turn-opencode",
      requestId: "req-opencode",
      eventType: "backend.opencode.turn_started",
      payloadJson: "{}"
    });

    expect(store.listCodexBackendEvents({ workspaceId: "ws-a", limit: 10 })[0]).toMatchObject({
      workspaceId: "ws-a",
      conversationId: "conv-codex",
      threadId: "thread-codex",
      turnId: "turn-codex",
      requestId: "req-codex",
      eventMethod: "turn/started"
    });
    expect(store.listOpencodeBackendEvents({ workspaceId: "ws-a", limit: 10 })[0]).toMatchObject({
      workspaceId: "ws-a",
      conversationId: "conv-opencode",
      threadId: "thread-opencode",
      turnId: "turn-opencode",
      eventType: "backend.opencode.turn_started"
    });
    expect(store.listOpencodeBackendEvents({ workspaceId: "ws-a", limit: 10 })[0]).toMatchObject({
      workspaceId: "ws-a",
      conversationId: "conv-opencode",
      threadId: "thread-opencode",
      turnId: "turn-opencode",
      requestId: "req-opencode",
      eventType: "backend.opencode.turn_started"
    });
    expect(store.listClaudeBackendEvents({ workspaceId: "ws-a", limit: 10 })[0]).toMatchObject({
      workspaceId: "ws-a",
      conversationId: "conv-claude",
      threadId: "thread-claude",
      turnId: "turn-claude",
      requestId: "req-claude",
      eventType: "backend.claude.turn_started"
    });

    store.close();
  });

  it("stores monitoring turn dimensions in dedicated table", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);

    store.upsertMonitoringTurnDimension({
      workspaceId: "ws-a",
      conversationId: "conv-a",
      backend: "codex",
      threadId: "thread-a",
      turnId: "turn-a",
      model: "openai-codex/gpt-5.3-codex-spark",
      provider: "openai-codex",
      reasoningEffort: "high"
    });
    store.upsertMonitoringTurnDimension({
      workspaceId: "ws-a",
      conversationId: "conv-a",
      backend: "codex",
      threadId: "thread-a",
      turnId: "turn-a",
      model: "openai-codex/gpt-5.3-codex-spark",
      provider: "openai-codex",
      reasoningEffort: "xhigh"
    });

    const db = (store as unknown as { db: DatabaseSync }).db;
    expect(db.prepare("SELECT * FROM monitoring_turn_dimensions").all()).toMatchObject([{
      workspace_id: "ws-a",
      conversation_id: "conv-a",
      backend_kind: "codex",
      thread_id: "thread-a",
      turn_id: "turn-a",
      model: "openai-codex/gpt-5.3-codex-spark",
      provider: "openai-codex",
      reasoning_effort: "xhigh"
    }]);

    store.close();
  });
  it("drops only obsolete transport tables and reply settings while preserving native state", () => {
    const store = new SqliteStore(":memory:");
    try {
      const name = "007_remove_discord_transport_state.sql";
      store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < name));
      store.migrate(`
        INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','keep');
        INSERT INTO conversation_backend_sessions(workspace_id,conversation_id,backend_kind,backend_session_id)
        VALUES ('default','keep','claude','keep-session');
        INSERT INTO session_messages(workspace_id,thread_id,provider,direction,text,conversation_id,created_at)
        VALUES ('default','keep-session','ui','inbound','Preserved message','keep',CURRENT_TIMESTAMP);
        INSERT INTO conversation_question_progress(workspace_id,conversation_id,request_id,backend_kind,backend_session_id,answers_json,status,revision)
        VALUES ('default','keep','question','claude','keep-session','[["answer"]]','open',1);
        UPDATE runtime_settings SET model='keep-model';
      `);
      expect(store.applyMigrations(TEST_MIGRATIONS).applied).toContain(name);
      for (const table of ["channel_bindings","channel_policies","discord_channel_controls","discord_channel_profiles",
        "discord_question_answers","discord_question_selection_drafts","discord_thread_whoami_notices","outbound_queue","setting_change_requests","approval_action_tokens"]) {
        expect(() => store.migrate("SELECT * FROM " + table)).toThrow(/no such table/);
      }
      expect(store.getSettings().model).toBe("keep-model");
      expect(store.getSettings()).not.toHaveProperty("discordReplyModeCodex");
      expect(store.getBackendSession({workspaceId:"default",conversationId:"keep",backendKind:"claude"})).toMatchObject({backendSessionId:"keep-session"});
      expect(store.conversations.listMessages("default","keep",10).map(m=>m.text)).toEqual(["Preserved message"]);
      expect(store.conversations.getQuestionProgress("default","keep","question")).toMatchObject({answers:[["answer"]],revision:1});
    } finally {store.close();}
  });

});
