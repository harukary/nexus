import {createHash} from "node:crypto";
import {mkdtempSync,rmSync,writeFileSync,chmodSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {describe,expect,it,vi} from "vitest";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {CloudNotificationSender,readCloudEnrollment,normalizeNotificationLabel} from "../../src/runtime/cloud-notification-sender.js";
import {applyTestMigrations} from "../helpers/migrations.js";

const enrollment={origin:"https://cloud.example.test",token:"a".repeat(43),scopeHash:"scope-a"};
const fixture=()=>{
  const store=new SqliteStore(":memory:");
  applyTestMigrations(store);
  return store;
};
function turn(store:SqliteStore,name:string,runId?:string) {
  const identity={workspaceId:"default",conversationId:name,actorId:runId?"legacy:cron":"qa",requestId:"request-"+name};
  const native={workspaceId:"default",backendKind:"opencode" as const,backendSessionId:name+"-native",turnId:"turn"};
  store.upsertBackendSession({workspaceId:native.workspaceId,backendKind:native.backendKind,backendSessionId:native.backendSessionId,conversationId:name});
  store.conversations.reserveSend({...identity,requestHash:"fixture"});
  store.conversations.acceptedSend({...identity,...native,origin:runId?"cron":"human",
    inputKey:runId?"key-"+runId:"input",text:"private prompt never sent",mode:"start"});
  return native;
}
function run(store:SqliteStore,id:string,action="agent") {
  store.migrate(`INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,started_at_ms,state,request_key,action_kind)
    VALUES ('${id}','default','job-${id}','private job','scheduled','conversation',1,'dispatching','key-${id}','${action}')`);
}
function task(store:SqliteStore,id:string,automationRunId?:string) {
  store.createTask({id,workspaceId:"default",conversationId:"conv",command:["echo","private"],commandDisplay:"private",
    cwd:"/tmp",logPath:"/tmp/log",resultPath:"/tmp/result",...(automationRunId?{automationRunId}:{})});
}
function drain(store:SqliteStore) {
  const rows=[];
  for(let i=0;i<1001;i++){
    const row=store.cloudOutbox.next(enrollment.scopeHash,Date.now());
    if(!row)break;
    rows.push(row);store.cloudOutbox.remove(enrollment.scopeHash,row.seq);
  }
  return rows;
}

describe("managed notification outbox",()=>{
  it("bounds labels by code points and UTF-8 bytes, removes unsafe formatting",()=>{
    expect(normalizeNotificationLabel("  Sample\n\u202E name\t ")).toBe("Sample name");
    expect(normalizeNotificationLabel("\u0000  ")).toBeUndefined();
    expect(normalizeNotificationLabel("x".repeat(90))).toBe("x".repeat(80));
    expect(normalizeNotificationLabel("😀".repeat(80))).toBe("😀".repeat(60));
  });
  it("is disabled by default and never backfills old execution history",()=>{
    const store=fixture();
    try{
      store.conversations.markTurn({...turn(store,"old"),status:"completed"});
      store.cloudOutbox.configure(enrollment.scopeHash);
      expect(drain(store)).toEqual([]);
      store.conversations.markTurn({...turn(store,"new"),status:"completed"});
      expect(drain(store)).toMatchObject([{eventType:"turn.completed",targetId:"new"}]);
    }finally{store.close();}
  });
  it("captures opt-in snapshots only at occurrence, strips pending names on opt-out and preserves event IDs",async()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      const first=turn(store,"before");
      store.migrate("UPDATE conversations SET title='Private before' WHERE conversation_id='before'");
      store.conversations.markTurn({...first,status:"completed"});
      store.cloudOutbox.setContext(enrollment.scopeHash,true);
      expect(store.cloudOutbox.includesContext(enrollment.scopeHash)).toBe(true);
      const second=turn(store,"detailed");
      store.migrate("UPDATE conversations SET title='Original title' WHERE conversation_id='detailed'; INSERT INTO projects(workspace_id,id,name,primary_root) VALUES('default','fixture-project','Sample project','/fixture'); INSERT INTO conversation_project_bindings(workspace_id,conversation_id,project_id,working_dir) VALUES('default','detailed','fixture-project','/fixture')");
      store.conversations.markTurn({...second,status:"completed"});
      store.migrate("UPDATE conversations SET title='Renamed' WHERE conversation_id='detailed'; UPDATE projects SET name='Renamed project' WHERE id='fixture-project'");
      const sends=vi.fn<(url:string,init:RequestInit)=>Promise<Response>>().mockResolvedValue(new Response(null,{status:200}));
      const sender=new CloudNotificationSender(store.cloudOutbox,enrollment,sends);
      await sender.flush();
      const sent=sends.mock.calls.map(([,init])=>JSON.parse(String(init.body)));
      expect(sent).toHaveLength(2);
      expect(sent[0].context).toBeUndefined();
      expect(sent[1].context).toEqual({projectName:"Sample project",threadName:"Original title"});
      const third=turn(store,"queued");
      store.migrate("UPDATE conversations SET title='Private queued' WHERE conversation_id='queued'");
      store.conversations.markTurn({...third,status:"failed"});
      const before=store.cloudOutbox.next(enrollment.scopeHash,Date.now());
      expect(before?.threadName).toBe("Private queued");
      store.cloudOutbox.setContext(enrollment.scopeHash,false);
      expect(store.cloudOutbox.next(enrollment.scopeHash,Date.now())).toMatchObject({identity:before?.identity,threadName:null});
      store.cloudOutbox.setContext(enrollment.scopeHash,true);
      await sender.flush();
      expect(JSON.parse(String(sends.mock.calls[2]![1].body)).context).toBeUndefined();
      store.cloudOutbox.configure("new-scope");
      expect(store.cloudOutbox.includesContext("new-scope")).toBe(false);
      expect(store.cloudOutbox.next("new-scope",Date.now())).toBeNull();
    }finally{store.close();}
  });
  it("captures durable terminal outcomes and interruptions, not running/unknown or duplicate observations",()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      const a=turn(store,"a");
      store.conversations.markTurn({...a,status:"unknown"});
      store.conversations.markTurn({...a,status:"completed"});
      store.conversations.markTurn({...a,status:"completed"});
      store.conversations.markTurn({...turn(store,"b"),status:"interrupted"});
      store.conversations.markTurn({...turn(store,"c"),status:"failed"});
      task(store,"task-a");store.markTaskFinished({id:"task-a",status:"succeeded",exitCode:0});
      task(store,"task-b");store.markTaskFinished({id:"task-b",status:"failed",exitCode:1});
      expect(drain(store).map(row=>[row.eventType,row.targetId])).toEqual([
        ["turn.completed","a"],["turn.interrupted","b"],["turn.failed","c"],["task.completed","task-a"],["task.failed","task-b"]
      ]);
    }finally{store.close();}
  });
  it("captures questions and approvals even when the approval precedes the known native turn",()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      store.addPendingApproval({requestKey:"approve-1",workspaceId:"default",threadId:"conv-native",turnId:"turn",
        backendKind:"opencode",method:"command",payloadJson:'{"command":"private"}'});
      turn(store,"conv");
      store.conversations.ensureQuestion({workspaceId:"default",conversationId:"conv",requestId:"question-1",
        backendKind:"opencode",backendSessionId:"conv-native"});
      store.conversations.ensureQuestion({workspaceId:"default",conversationId:"conv",requestId:"question-1",
        backendKind:"opencode",backendSessionId:"conv-native"});
      expect(drain(store).map(row=>[row.eventType,row.targetId])).toEqual([
        ["approval.requested","conv"],["question.requested","conv"]
      ]);
    }finally{store.close();}
  });
  it("captures canonical Thread names and actual Task execution project",()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      store.cloudOutbox.setContext(enrollment.scopeHash,true);
      const native=turn(store,"conv");
      store.migrate("UPDATE conversations SET title='Thread title' WHERE conversation_id='conv'; INSERT INTO projects(workspace_id,id,name,primary_root) VALUES('default','p1','Thread project','/fixture/one'),('default','p2','Actual execution project','/fixture/two'); INSERT INTO conversation_project_bindings(workspace_id,conversation_id,project_id,working_dir) VALUES('default','conv','p1','/fixture/one'); INSERT INTO projects(workspace_id,id,name,primary_root) VALUES('other','p1','Other workspace project','/fixture/other'); INSERT INTO conversations(workspace_id,conversation_id,title) VALUES('other','conv','Other workspace thread'); INSERT INTO conversation_project_bindings(workspace_id,conversation_id,project_id,working_dir) VALUES('other','conv','p1','/fixture/other')");
      store.addPendingApproval({requestKey:"approval-context",workspaceId:"default",threadId:"conv-native",turnId:"turn",
        backendKind:"opencode",method:"command",payloadJson:'{"command":"private"}'});
      store.conversations.ensureQuestion({workspaceId:"default",conversationId:"conv",requestId:"question-context",
        backendKind:"opencode",backendSessionId:"conv-native"});
      store.conversations.markTurn({...native,status:"completed"});
      task(store,"task-context");
      store.migrate("UPDATE tasks SET execution_source_json=json_object('workTarget',json_object('projectId','p2')) WHERE id='task-context'");
      store.markTaskFinished({id:"task-context",status:"succeeded",exitCode:0});
      task(store,"task-no-project");
      store.migrate("UPDATE tasks SET execution_source_json=json_object('workTarget',NULL) WHERE id='task-no-project'");
      store.markTaskFinished({id:"task-no-project",status:"failed",exitCode:1});
      expect(drain(store).map(row=>[row.eventType,row.projectName,row.threadName])).toEqual([
        ["approval.requested","Thread project","Thread title"],
        ["question.requested","Thread project","Thread title"],
        ["turn.completed","Thread project","Thread title"],
        ["task.completed","Actual execution project","Thread title"],
        ["task.failed",null,"Thread title"]
      ]);
    }finally{store.close();}
  });
  it("uses Automation run IDs for the actual agent or command outcome and excludes dispatch acceptance",()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      store.cloudOutbox.setContext(enrollment.scopeHash,true);
      run(store,"agent-run");
      const native=turn(store,"agent-conv","agent-run");
      store.migrate("UPDATE conversations SET title='Agent thread' WHERE conversation_id='agent-conv'; INSERT INTO projects(workspace_id,id,name,primary_root) VALUES('default','p','Automation project','/fixture/auto'); UPDATE cron_runs SET project_id='p',conversation_id='agent-conv',job_name='Agent job' WHERE id='agent-run'");
      store.migrate("UPDATE cron_runs SET state='accepted',finished_at_ms=2 WHERE id='agent-run'");
      expect(drain(store)).toEqual([]);
      store.conversations.markTurn({...native,status:"completed"});
      run(store,"command-run","command");task(store,"command-task","command-run");
      store.migrate("UPDATE cron_runs SET project_id='p',job_name='Command job' WHERE id='command-run'");
      store.markTaskFinished({id:"command-task",status:"failed",exitCode:1});
      run(store,"dispatch-fail");
      store.migrate("UPDATE cron_runs SET project_id='p',job_name='Dispatch job',state='failed',finished_at_ms=2 WHERE id='dispatch-fail'");
      expect(drain(store).map(row=>[row.eventType,row.targetId,row.projectName,row.threadName,row.automationName])).toEqual([
        ["automation.completed","agent-run","Automation project","Agent thread","Agent job"],
        ["automation.failed","command-run","Automation project",null,"Command job"],
        ["automation.failed","dispatch-fail","Automation project",null,"Dispatch job"]
      ]);
    }finally{store.close();}
  });
  it("bounds the persistent queue and clears it when enrollment changes",()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      store.migrate(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1100)
        INSERT INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
        SELECT 'id-'||x,'turn.completed','conv',CAST(unixepoch('subsec')*1000 AS INTEGER) FROM n`);
      const rows=drain(store);
      expect(rows).toHaveLength(1000);
      expect(rows[0]?.identity).toBe("id-101");
      store.conversations.markTurn({...turn(store,"queued"),status:"completed"});
      store.cloudOutbox.configure("new-scope");
      expect(store.cloudOutbox.next("new-scope",Date.now())).toBeNull();
      store.conversations.markTurn({...turn(store,"next"),status:"completed"});
      expect(store.cloudOutbox.next(enrollment.scopeHash,Date.now())).toBeNull();
      expect(store.cloudOutbox.next("new-scope",Date.now())?.targetId).toBe("next");
      store.cloudOutbox.configure(null);
      expect(store.cloudOutbox.next("new-scope",Date.now())).toBeNull();
    }finally{store.close();}
  });
  it("sends only allowlisted fields and retries an unconfirmed delivery with the same identity",async()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      store.conversations.markTurn({...turn(store,"private-conv"),status:"completed"});
      let now=Date.now();
      const send=vi.fn<(url:string,init:RequestInit)=>Promise<Response>>()
        .mockRejectedValueOnce(new Error("network lost"))
        .mockResolvedValueOnce(new Response(null,{status:200}));
      const sender=new CloudNotificationSender(store.cloudOutbox,enrollment,send,()=>now);
      await sender.flush();await sender.flush();
      expect(send).toHaveBeenCalledTimes(1);
      now+=30_001;
      await sender.flush();
      expect(send).toHaveBeenCalledTimes(2);
      const first=send.mock.calls[0]!,second=send.mock.calls[1]!;
      expect(first[0]).toBe(enrollment.origin+"/v1/events");
      expect(first[1]).toMatchObject({method:"POST",redirect:"error",credentials:"omit"});
      const body=JSON.parse(String(first[1].body));
      expect(body).toEqual({eventKey:expect.stringMatching(/^[a-f0-9]{64}$/),eventType:"turn.completed",targetId:"private-conv",occurredAt:expect.any(Number)});
      expect(second[1].body).toBe(first[1].body);
      expect(drain(store)).toEqual([]);
      await sender.flush();expect(send).toHaveBeenCalledTimes(2);
    }finally{store.close();}
  });
  it("backs off entitlement denial and never requests an empty queue",async()=>{
    const store=fixture();
    try{
      store.cloudOutbox.configure(enrollment.scopeHash);
      let now=Date.now();
      const send=vi.fn<(url:string,init:RequestInit)=>Promise<Response>>().mockImplementation(async()=>new Response(null,{status:403}));
      const sender=new CloudNotificationSender(store.cloudOutbox,enrollment,send,()=>now);
      await sender.flush();expect(send).not.toHaveBeenCalled();
      store.conversations.markTurn({...turn(store,"expired"),status:"completed"});
      now=Date.now();
      await sender.flush();now+=60_000;await sender.flush();
      expect(send).toHaveBeenCalledTimes(1);
      now+=60*60_000;await sender.flush();
      expect(send).toHaveBeenCalledTimes(2);
    }finally{store.close();}
  });
  it("requires an explicit private HTTPS credential file",()=>{
    const root=mkdtempSync(path.join(os.tmpdir(),"cloud-enrollment-"));
    try{
      expect(readCloudEnrollment(root)).toBeNull();
      const file=path.join(root,"cloud-sender.json");
      writeFileSync(file,JSON.stringify({origin:enrollment.origin,token:enrollment.token}),{mode:0o600});
      expect(readCloudEnrollment(root)).toMatchObject({origin:enrollment.origin,scopeHash:createHash("sha256").update(enrollment.origin+"\0"+enrollment.token).digest("hex")});
      chmodSync(file,0o644);expect(readCloudEnrollment(root)).toBeNull();
      chmodSync(file,0o600);writeFileSync(file,JSON.stringify({origin:"http://cloud.example.test",token:enrollment.token}));
      expect(readCloudEnrollment(root)).toBeNull();
    }finally{rmSync(root,{recursive:true,force:true});}
  });
});
