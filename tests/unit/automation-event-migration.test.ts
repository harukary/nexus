import {createHash} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {describe,expect,it} from "vitest";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {cronJobConfigVersion} from "../../src/runtime/automation-definition.js";
import {projectCronRun} from "../../src/runtime/cron-run-view.js";
import {TEST_MIGRATIONS} from "../helpers/migrations.js";

function withStore<T>(file:string,operation:(store:SqliteStore)=>T):T{
  const store=new SqliteStore(file);
  try{return operation(store);}finally{store.close();}
}

describe("Automation Event trigger migration",()=>{
  it("preserves definition revisions, pending event order, idle observations, receipts and history across rollback, upgrade and two reopens",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-event-migration-"));
    const file=path.join(root,"state.sqlite");
    const name="041_automation_event_triggers.sql";
    const ws="default";
    const legacy={kind:"hook",event:"thread.idle",idleSeconds:5};
    const snapshot={name:"Review",enabled:true,target:{kind:"new_each_run"},message:"Keep hook wording in the prompt",deleteAfterRun:false,hook:legacy};
    const schedule={kind:"every",everySec:60};
    const scheduleSnapshot={name:"Scheduled",enabled:true,schedule,target:{kind:"new_each_run"},message:"Scheduled",deleteAfterRun:false};
    const revision=createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const fact={id:"idle-input",type:"thread.idle",workspaceId:ws,occurredAtMs:100,conversationId:"source",generation:0,backend:"codex",
      backendSessionId:"native",turnId:"turn",origin:"human",automationRunId:null,inputMessageId:1,boundarySeq:2,
      model:null,requestedModel:null,reasoningEffort:null,workTarget:null};
    try{
      withStore(file,store=>store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name<name)));
      const seed=new DatabaseSync(file);
      try{
        seed.exec("PRAGMA foreign_keys=ON");
        seed.prepare("INSERT INTO conversations(workspace_id,conversation_id,generation) VALUES (?,?,0)").run(ws,"source");
        const job=seed.prepare(`INSERT INTO cron_jobs(id,name,enabled,trigger_json,workspace_id,target_kind,message,delete_after_run,running,next_run_at_ms,created_at,updated_at)
          VALUES (?,?,?,?,?,'new_each_run',?,0,0,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
        job.run("event-def","Review",1,JSON.stringify(legacy),ws,snapshot.message,null);
        job.run("schedule-def","Scheduled",1,JSON.stringify({kind:"schedule",schedule}),ws,"Scheduled",123456);
        job.run("disabled","Disabled",0,JSON.stringify({kind:"hook",event:"turn.completed"}),ws,"Disabled",null);
        seed.prepare(`INSERT INTO automation_idle_candidates(workspace_id,job_id,conversation_id,definition_revision,input_event_id,event_json,next_check_at_ms,quiet_since_ms,boundary_seq)
          VALUES (?,?,?,?,?,?,?, ?, ?)`).run(ws,"event-def","source",revision,fact.id,JSON.stringify(fact),120,100,2);
        const run=seed.prepare(`INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,started_at_ms,finished_at_ms,state,request_key,
          definition_revision,definition_json,trigger_identity,queued_at_ms,event_json,manual_request_hash)
          VALUES (?,?,?,'Review',?,'new_each_run',100,?,?,?,?,?,?,?,?,?)`);
        run.run("queued-first",ws,"event-def","hook",null,"queued","cron:old:hook:first",revision,JSON.stringify(snapshot),"event-first",100,JSON.stringify({...fact,id:"event-first"}),null);
        run.run("queued-second",ws,"event-def","hook",null,"queued","cron:old:hook:second",revision,JSON.stringify(snapshot),"event-second",110,JSON.stringify({...fact,id:"event-second"}),null);
        run.run("manual-old",ws,"event-def","manual",150,"skipped","cron:old:manual",revision,JSON.stringify(snapshot),"manual:old",null,null,"manual-hash");
        run.run("uncertain-old",ws,"event-def","hook",150,"uncertain","cron:old:uncertain",revision,JSON.stringify(snapshot),"event-uncertain",90,JSON.stringify({...fact,id:"event-uncertain"}),null);
        seed.prepare("INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,started_at_ms,finished_at_ms,state,request_key,definition_json) VALUES (?,?,?,'Scheduled','scheduled','new_each_run',60,60,65,'accepted',?,?)")
          .run("scheduled-old",ws,"schedule-def","cron:old:schedule",JSON.stringify(scheduleSnapshot));
        // Retention may have removed the latest row; preserve the allocation high-water mark.
        seed.exec("UPDATE sqlite_sequence SET seq=999 WHERE name='cron_runs'");
      }finally{seed.close();}
      const migration=TEST_MIGRATIONS.find(m=>m.name===name)!;
      expect(()=>withStore(file,store=>store.applyMigrations([{...migration,sql:migration.sql+"\nSELECT * FROM deliberate_missing_table;"}]))).toThrow(/deliberate_missing_table/);
      const before=new DatabaseSync(file,{readOnly:true});
      try{
        expect(before.prepare("SELECT json_extract(trigger_json,'$.kind') AS kind FROM cron_jobs WHERE id='event-def'").get()?.kind).toBe("hook");
        expect(before.prepare("SELECT COUNT(*) AS n FROM automation_idle_candidates").get()?.n).toBe(1);
        expect(before.prepare("SELECT COUNT(*) AS n FROM cron_runs").get()?.n).toBe(5);
        expect(before.prepare("SELECT name FROM schema_migrations WHERE name=?").get(name)).toBeUndefined();
      }finally{before.close();}

      expect(withStore(file,store=>store.applyMigrations(TEST_MIGRATIONS).applied)).toContain(name);
      for(const reopen of [1,2]){
        withStore(file,store=>{
          expect(store.applyMigrations(TEST_MIGRATIONS).applied).toEqual([]);
          const def=store.getCronJob("event-def")!;
          expect(def).toMatchObject({id:"event-def",enabled:true,eventTrigger:{kind:"event",event:"thread.idle",idleSeconds:5},message:snapshot.message});
          expect(cronJobConfigVersion(def)).toBe(revision);
          expect(store.getCronJob("schedule-def")).toMatchObject({id:"schedule-def",enabled:true,nextRunAtMs:123456,schedule});
          expect(store.getCronJob("disabled")).toMatchObject({id:"disabled",enabled:false,eventTrigger:{kind:"event"}});
          expect(store.listDueIdleEvents(ws,120,10)).toMatchObject([{jobId:"event-def",revision,quietSinceMs:100,boundarySeq:2,event:fact}]);

          const runs=store.listCronRuns({workspaceId:ws,limit:10});
          expect(runs.map(r=>[r.id,r.seq,r.mode,r.triggerKind,r.state,r.requestKey])).toEqual([
            ["scheduled-old",5,"scheduled","schedule","accepted","cron:old:schedule"],
            ["uncertain-old",4,"event","event","uncertain","cron:old:uncertain"],
            ["manual-old",3,"manual","event","skipped","cron:old:manual"],
            ["queued-second",2,"event","event","queued","cron:old:hook:second"],
            ["queued-first",1,"event","event","queued","cron:old:hook:first"]
          ]);

          const scheduled=projectCronRun(store,store.getCronRun(ws,"scheduled-old")!);
          expect(scheduled).toMatchObject({id:"scheduled-old",mode:"scheduled",triggerKind:"schedule",scheduledForMs:60,startedAtMs:60,finishedAtMs:65});
          const manual=projectCronRun(store,store.getCronRun(ws,"manual-old")!);
          expect(manual).toMatchObject({id:"manual-old",mode:"manual",triggerKind:"event",definitionRevision:revision,eventType:null,state:"skipped"});
          expect(manual).not.toHaveProperty("definition");
          expect(manual).not.toHaveProperty("event");
          const event=projectCronRun(store,store.getCronRun(ws,"uncertain-old")!);
          expect(event).toMatchObject({id:"uncertain-old",mode:"event",triggerKind:"event",definitionRevision:revision,eventType:"thread.idle",sourceConversationId:"source",triggerIdentity:"event-uncertain"});
          expect(store.getCronRunDefinition(ws,"scheduled-old")).toEqual(scheduleSnapshot);
          const historical=store.getCronRunDefinition(ws,"manual-old");
          expect(historical).toMatchObject({eventTrigger:{kind:"event",event:"thread.idle",idleSeconds:5},message:snapshot.message});
          expect(historical).not.toHaveProperty("hook");

          if(reopen===2){
            const claim=store.claimQueuedEvents(200,10,ws);
            expect(claim).toMatchObject([{runId:"queued-first",runMode:"event",requestKey:"cron:old:hook:first",sourceEvent:{id:"event-first"}}]);
            expect(store.claimQueuedEvents(200,10,ws)).toEqual([]);
          }
        });
      }
      withStore(file,store=>{
        expect(store.getCronRun(ws,"queued-first")).toMatchObject({state:"preparing",requestKey:"cron:old:hook:first"});
        expect(store.getCronRun(ws,"queued-second")).toMatchObject({state:"queued",requestKey:"cron:old:hook:second"});
        expect(store.claimQueuedEvents(201,10,ws)).toEqual([]);
      });
      const read=new DatabaseSync(file,{readOnly:true});
      try{
        expect(read.prepare("PRAGMA integrity_check").all()).toEqual([{integrity_check:"ok"}]);
        expect(read.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(read.prepare("PRAGMA index_list('cron_runs')").all()).toContainEqual(expect.objectContaining({name:"idx_automation_event_identity",unique:1,partial:1}));
        expect(read.prepare("SELECT seq FROM sqlite_sequence WHERE name='cron_runs'").get()?.seq).toBe(999);
        expect(read.prepare("SELECT definition_json,manual_request_hash FROM cron_runs WHERE id='manual-old'").get()).toMatchObject({definition_json:JSON.stringify(snapshot),manual_request_hash:"manual-hash"});
        expect(read.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name IN ('cloud_notification_turn','cloud_notification_task','cloud_notification_automation_dispatch')").all()).toHaveLength(3);
      }finally{read.close();}
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  });
});
