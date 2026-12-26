import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { ConversationService } from "../../src/conversations/service.js";
import { MAX_TRANSIENT_SYNC_EVENTS } from "../../src/storage/conversation-repository.js";
import { BackendMessageNotSentError } from "../../src/backends/send-error.js";
import { StdioAppServerClient } from "../../src/backends/appserver/client.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { buildContextHandoff } from "../../src/conversations/handoff.js";
import { readConversationExecutionContext } from "../../src/conversations/execution-context.js";
import { applyTestMigrations } from "../helpers/migrations.js";

function openStore(): SqliteStore {
  const store=new SqliteStore(":memory:");
  applyTestMigrations(store);
  return store;
}
const ws="default";

describe("multi-client conversation persistence",()=>{
  const stores:SqliteStore[]=[];
  afterEach(()=>{for(const store of stores.splice(0))store.close();});
  function fresh():SqliteStore{const store=openStore();stores.push(store);return store;}

  it.each([
    ["reserved send", "INSERT INTO conversation_send_requests(workspace_id,conversation_id,actor_id,request_id,request_hash,status) VALUES ('default','guard','user','r','h','reserved')"],
    ["uncertain current-generation send", "INSERT INTO conversation_send_requests(workspace_id,conversation_id,actor_id,request_id,request_hash,status) VALUES ('default','guard','user','r','h','uncertain')"],
    ["running turn", "INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status) VALUES ('default','guard',0,'codex','thread','turn','running')"],
    ["unknown current turn", "INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status) VALUES ('default','guard',0,'codex','thread','turn','unknown')"],
    ["forwarding question", "INSERT INTO conversation_question_progress(workspace_id,conversation_id,request_id,backend_kind,backend_session_id,status,generation,created_at) VALUES ('default','guard','q','codex','thread','forwarding',0,CURRENT_TIMESTAMP)"],
    ["forwarding approval", "INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status) VALUES ('default','guard',0,'codex','thread','turn','completed'); INSERT INTO pending_approvals(request_key,workspace_id,thread_id,turn_id,backend_kind,method,payload_json,status,created_at,status_updated_at) VALUES ('a','default','thread','turn','codex','method','{}','forwarding',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"],
    ["paused goal", "INSERT INTO nexus_goals(id,workspace_id,conversation_id,objective,status,created_by) VALUES ('g','default','guard','Goal','paused','user')"],
    ["queued task", "INSERT INTO tasks(id,workspace_id,conversation_id,command_json,command_display,cwd,status,log_path,result_path) VALUES ('t','default','guard','[]','command','/tmp','queued','log','result')"],
    ["undelivered completed task", "INSERT INTO tasks(id,workspace_id,conversation_id,command_json,command_display,cwd,status,log_path,result_path) VALUES ('t','default','guard','[]','command','/tmp','succeeded','log','result')"]
  ])("rejects archive with %s", (_label, sql) => {
    const store = fresh();
    const repo = store.conversations;
    repo.ensure(ws, "guard");
    store.migrate(sql);
    expect(() => repo.patchAttributes({workspaceId:ws,conversationId:"guard",expectedRevision:0,archived:true}))
      .toThrow("conversation_has_pending_work");
    expect(repo.get(ws,"guard")).toMatchObject({archivedAt:null,attrRevision:0});
    repo.ensure(ws,"unrelated");
    expect(repo.patchAttributes({workspaceId:ws,conversationId:"unrelated",expectedRevision:0,archived:true}).archivedAt)
      .not.toBeNull();
  });

  it("tells the Host's own inputs apart from what someone sent, including inherited history", () => {
    const store = fresh(), repo = store.conversations;
    repo.ensure(ws, "auto");
    const send = (actorId: string, requestId: string, origin: string) => {
      const identity = { workspaceId: ws, conversationId: "auto", actorId, requestId };
      repo.reserveSend({ ...identity, requestHash: requestId });
      return repo.acceptedSend({ ...identity, origin, inputKey: requestId, text: requestId,
        backendKind: "codex", backendSessionId: "native", turnId: "turn-" + requestId, mode: "start" });
    };
    const first = send("device:phone", "legacy:cron", "human");
    const automated = [["bot-wake:bot_1", "wake", "system"], ["legacy:cron", "cron", "cron"], ["legacy:task", "task", "task"],
      ["legacy:goal", "goal", "goal"], ["legacy:heartbeat", "beat", "heartbeat"]].map(args => send(args[0]!, args[1]!, args[2]!));
    const agent = send("bot:bot_1", "dispatch", "system");
    expect(automated.map(message => message.automated)).toEqual(["bot_wake", "automation", "task", "goal", "heartbeat"]);
    expect([first, agent].map(message => "automated" in message)).toEqual([false, false]);
    expect(repo.findInputMessageId(ws, "auto", agent.messageId)).toBe(first.messageId);
    expect(repo.findInputMessageId(ws, "auto", undefined, first.messageId)).toBe(agent.messageId);
    // Forks rewrite the item key and keep only the source message.
    store.migrate(`INSERT INTO conversations(workspace_id,conversation_id) VALUES('default','child');
      INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,direction,kind,phase,source_conversation_id,source_message_id)
      VALUES('default','child',0,'inherited:1:0','inbound','user','final','auto',${automated[0]!.messageId})`);
    expect(repo.listMessages(ws, "child", 5).map(message => message.automated)).toEqual(["bot_wake"]);
  });

  it("keeps directory order, cursor contracts and activity reads independent of command state", () => {
    const store = fresh();
    const repo = store.conversations;
    // Deliberate timestamp ties: the ID breaks ties, not insertion order.
    store.migrate(`INSERT INTO conversations(workspace_id,conversation_id,title,pinned,created_at,updated_at)
      VALUES ('default','b','Shared B',1,'2026-01-01','2026-01-01'),
             ('default','a','Shared A',0,'2026-01-01','2026-01-01'),
             ('default','c','Shared C',0,'2026-01-01','2026-01-01'),
             ('other','b','Hidden',0,'2026-01-01','2026-01-01')`);
    const query = { workspaceId: ws, limit: 2, q: "shared" };
    const before = ["a","b","c"].map(id => [repo.get(ws,id),repo.latestSeq(ws,id)]);
    const recent = repo.listFiltered(query);
    expect(recent.items.map(row => row.conversationId)).toEqual(["b","c"]);
    expect(repo.listFiltered({ ...query, cursor: recent.nextCursor! }).items.map(row => row.conversationId))
      .toEqual(["a"]);
    expect(repo.listFiltered({ ...query, cursor: "bad" })).toEqual(recent);
    expect(repo.summarizePage(ws, ["c","missing","a","b"]).map(row => row.title))
      .toEqual(["Shared C","Shared A","Shared B"]);

    const created = repo.listFiltered({ ...query, order: "created" });
    const navigation = repo.listNavigation(query);
    // Navigation lists newest first; "created" pages oldest first.
    expect(created.items.map(row => row.conversationId)).toEqual(["a","b"]);
    expect(navigation.conversations.map(row => row.conversationId)).toEqual(["c","b"]);
    expect(navigation.conversations.map(row => row.backend)).toEqual([null, null]);
    store.upsertBackendSession({ workspaceId: ws, conversationId: "a", backendKind: "claude", backendSessionId: "s-a" });
    store.upsertBackendSession({ workspaceId: ws, conversationId: "b", backendKind: "claude", backendSessionId: "s-b" });
    store.migrate("INSERT OR REPLACE INTO conversation_ai_settings(workspace_id,conversation_id,backend_kind,revision) VALUES ('default','b','opencode',1)");
    expect(repo.listNavigation(query).conversations.map(row => row.backend)).toEqual([null, "opencode"]);
    expect(repo.listNavigation({ ...query, cursor: navigation.nextCursor! }).conversations)
      .toMatchObject([{ conversationId: "a", backend: "claude" }]);
    expect(() => repo.listNavigation({ ...query, cursor: "bad" })).toThrow("invalid_navigation_cursor");
    expect(repo.listNavigation({ ...query, activity: true })).toMatchObject({ conversations: [], nextCursor: null });
    expect(["a","b","c"].map(id => [repo.get(ws,id),repo.latestSeq(ws,id)])).toEqual(before);
  });

  it("excludes detached generations from unsettled turn recovery", () => {
    const store = fresh();
    const repo = store.conversations;
    store.migrate("INSERT INTO conversations(workspace_id,conversation_id,generation) VALUES ('default','detached',1); INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status) VALUES ('default','detached',0,'codex','thread','turn','unknown')");
    expect(repo.findTurn(ws,"codex","thread","turn")?.status).toBe("unknown");
    expect(repo.listUnsettledTurns(ws)).toEqual([]);
  });

  it("rejects archive with a linked schedule even while paused", () => {
    const store = fresh();
    const repo = store.conversations;
    repo.ensure(ws,"guard");
    store.addCronJob({id:"job",name:"Scheduled",enabled:false,schedule:{kind:"every",everySec:900},workspaceId:ws,
      target:{kind:"conversation",conversationId:"guard"},message:"Work",deleteAfterRun:false});
    expect(() => repo.patchAttributes({workspaceId:ws,conversationId:"guard",expectedRevision:0,archived:true}))
      .toThrow("conversation_has_linked_schedule");
  });

  it("persists normalized work items, keeps drafts out of handoff and refuses late draft overwrites",()=>{
    const store=fresh();
    const repo=store.conversations;
    const identity={workspaceId:ws,conversationId:"worklog",actorId:"operator",requestId:"r"};
    repo.reserveSend({...identity,requestHash:"hash"});
    repo.acceptedSend({...identity,origin:"human",inputKey:"api:r",text:"Question",backendKind:"codex",
      backendSessionId:"session",turnId:"turn",mode:"start"});
    const projector=new ConversationEventProjector(store,ws,process.cwd());
    const event=(method:string,item:Record<string,unknown>)=>projector.onBackendEvent({
      backend:"codex",method,payloadJson:JSON.stringify({threadId:"session",turnId:"turn",item})
    });
    event("item/started",{id:"cmd",type:"commandExecution",command:"git status --short",privateField:"private-argument"});
    expect(repo.listMessages(ws,"worklog",10).at(-1)).toMatchObject({kind:"tool",phase:"streaming",committedSeq:null});
    event("item/completed",{id:"cmd",type:"commandExecution",status:"completed",command:"git status --short",aggregatedOutput:"M src/index.ts",exitCode:0,privateField:"private-output"});
    event("item/started",{id:"cmd",type:"commandExecution",command:"different"});
    event("item/completed",{id:"cmd",type:"commandExecution",status:"completed"});
    event("item/completed",{id:"answer",type:"agentMessage",text:"Answer"});
    const messages=repo.listMessages(ws,"worklog",10);
    expect(messages.map(m=>({kind:m.kind,text:m.text,phase:m.phase}))).toEqual([
      {kind:"user",text:"Question",phase:"final"},
      {kind:"tool",text:"Command execution · Completed\ngit status --short\nResult:\nExit code: 0\nM src/index.ts",phase:"final"},
      {kind:"assistant",text:"Answer",phase:"final"}
    ]);
    expect(buildContextHandoff({messages}).handoffText).not.toContain("Command execution");
    expect(JSON.stringify(messages)).not.toContain("private-");
    store.migrate("UPDATE conversation_messages SET created_at = datetime('now','-400 days')");
    store.deleteExpiredData({eventLogDays:1,backendEventDays:1});
    expect(repo.listMessages(ws,"worklog",10)).toHaveLength(3);
    const draftKey="draft";
    repo.upsertOutput({workspaceId:ws,conversationId:"worklog",generation:0,backendKind:"codex",backendSessionId:"session",turnId:"turn",itemKey:draftKey,
      phase:"streaming",text:"Draft",mediaUrls:[],sourceKey:"draft-1"});
    repo.upsertOutput({workspaceId:ws,conversationId:"worklog",generation:0,backendKind:"codex",backendSessionId:"session",turnId:"turn",itemKey:draftKey,
      phase:"final",text:"Committed",mediaUrls:[],sourceKey:"draft-final"});
    expect(repo.upsertOutput({workspaceId:ws,conversationId:"worklog",generation:0,backendKind:"codex",backendSessionId:"session",turnId:"turn",itemKey:draftKey,
      phase:"streaming",text:"Late draft",mediaUrls:[],sourceKey:"draft-late"})).toBeNull();
    expect(repo.listMessages(ws,"worklog",10).at(-1)?.text).toBe("Committed");
  });

  it("projects complete input blocks independently of tool count and native turn identity",()=>{
    const repo=fresh().conversations;
    const conversationId="timeline";
    const identity={workspaceId:ws,conversationId,actorId:"operator"};
    const send=(requestId:string,mode:"start"|"steer",turnId:string)=>{
      repo.reserveSend({...identity,requestId,requestHash:requestId});
      repo.acceptedSend({...identity,requestId,origin:"human",inputKey:requestId,text:requestId,
        backendKind:"antigravity",backendSessionId:"session",turnId,mode});
    };
    expect(repo.listTimeline(ws,conversationId,{limit:1})?.blocks).toEqual([]);
    send("first","start","turn");
    const output={workspaceId:ws,conversationId,generation:0,backendKind:"antigravity" as const,
      backendSessionId:"session",turnId:"turn",mediaUrls:[]};
    repo.upsertOutput({...output,itemKey:"report",phase:"final",text:"Report",sourceKey:"report"});
    for(let i=0;i<1000;i++)repo.upsertOutput({...output,itemKey:"tool:"+i,kind:"tool",phase:"final",
      text:"Tool body "+i,sourceKey:"tool:"+i});
    const before=repo.listTimeline(ws,conversationId,{limit:1})!;
    const first=before.blocks[0]!;
    expect(first.running).toBe(true);
    expect(first.parts.map(part=>part.kind)).toEqual(["message","message","work"]);
    const work=first.parts[2]!;
    if(work.kind!=="work")throw new Error("missing work group");
    expect(work.count).toBe(1000);
    expect(JSON.stringify(before)).not.toContain("Tool body");
    const detail=repo.listTimelineWork(ws,conversationId,{first:work.firstId,last:work.lastId,limit:50})!;
    expect(detail.messages).toHaveLength(50);
    expect(detail.messages[0]?.text).toBe("Tool body 0");
    expect(detail.nextAfter).toBe(detail.messages.at(-1)?.messageId);
    send("steer","steer","turn");
    repo.upsertOutput({...output,itemKey:"running-tool",kind:"tool",phase:"streaming",text:"running",sourceKey:"tool-live"});
    const after=repo.listTimeline(ws,conversationId,{from:first.id,limit:1})!;
    expect(after.blocks).toHaveLength(2);
    expect(after.blocks[0]).toMatchObject({id:first.id,running:false});
    expect(after.blocks[1]).toMatchObject({running:true,parts:[{kind:"message"},{kind:"work",count:1,activeCount:1}]});
    const second=after.blocks[1]!;
    expect(repo.listTimeline(ws,conversationId,{around:work.lastId,limit:1})?.blocks[0]?.id).toBe(first.id);
    expect(repo.listTimeline(ws,conversationId,{before:second.id,limit:5})?.blocks.map(b=>b.id)).toEqual([first.id]);
    expect(repo.listTimeline(ws,conversationId,{after:first.id,limit:5})?.blocks.map(b=>b.id)).toEqual([second.id]);
    expect(repo.listTimelineWork(ws,conversationId,{first:work.firstId,last:second.lastId,limit:50})).toBeNull();
    repo.upsertOutput({...output,itemKey:"running-tool",kind:"tool",phase:"final",text:"done",sourceKey:"tool-done"});
    repo.upsertOutput({...output,itemKey:"answer",phase:"final",text:"Answer",sourceKey:"answer"});
    repo.markTurn({workspaceId:ws,backendKind:"antigravity",backendSessionId:"session",turnId:"turn",status:"completed"});
    const completed=repo.listTimeline(ws,conversationId,{limit:1})!;
    expect(completed.blocks[0]).toMatchObject({id:second.id,running:false,
      parts:[{kind:"message"},{kind:"work",count:1,activeCount:0},{kind:"message",message:{text:"Answer"}}]});
  });

  it("bounds live checkpoints and commits interrupted drafts without presenting them as completed answers",()=>{
    const store=fresh();
    const repo=store.conversations;
    const identity={workspaceId:ws,conversationId:"checkpoint",actorId:"operator",requestId:"r"};
    repo.reserveSend({...identity,requestHash:"hash"});
    repo.acceptedSend({...identity,origin:"human",inputKey:"r",text:"Question",backendKind:"antigravity",backendSessionId:"session",turnId:"turn",mode:"start"});
    const firstCursor=repo.latestSeq(ws,identity.conversationId);
    const output={workspaceId:ws,conversationId:identity.conversationId,generation:0,backendKind:"antigravity" as const,backendSessionId:"session",turnId:"turn",itemKey:"answer",mediaUrls:[]};
    const count=MAX_TRANSIENT_SYNC_EVENTS+20;
    for(let i=1;i<=count;i++){
      const value="x".repeat(i);
      repo.upsertOutput({...output,phase:"streaming",text:value,sourceKey:"snapshot:"+i});
      const seq=repo.latestSeq(ws,identity.conversationId);
      expect(repo.upsertOutput({...output,phase:"streaming",text:value,sourceKey:"duplicate:"+i})).toBeNull();
      expect(repo.latestSeq(ws,identity.conversationId)).toBe(seq);
    }
    const retained=repo.listEvents(ws,identity.conversationId,0,count+10);
    expect(retained.filter(e=>e.payload.phase==="streaming")).toHaveLength(MAX_TRANSIENT_SYNC_EVENTS);
    expect(repo.isSyncCursorValid(ws,identity.conversationId,firstCursor)).toBe(false);
    expect(repo.isSyncCursorValid(ws,identity.conversationId,0)).toBe(false);
    const latest=repo.latestSeq(ws,identity.conversationId);
    expect(repo.isSyncCursorValid(ws,identity.conversationId,latest)).toBe(true);
    expect(repo.upsertOutput({...output,phase:"streaming",text:"x",sourceKey:"snapshot:1"})).toBeNull();
    expect(repo.latestSeq(ws,identity.conversationId)).toBe(latest);
    repo.markTurn({workspaceId:ws,backendKind:"antigravity",backendSessionId:"session",turnId:"turn",status:"interrupted"});
    const partial=repo.listMessages(ws,identity.conversationId,10).at(-1)!;
    expect(partial).toMatchObject({text:"x".repeat(count),phase:"partial",committedSeq:expect.any(Number)});
    expect(buildContextHandoff({messages:[partial]}).handoffText).toBe("");
    expect(repo.upsertOutput({...output,phase:"streaming",text:"Late",sourceKey:"late"})).toBeNull();
    expect(repo.upsertOutput({...output,phase:"streaming",itemKey:"late-item",text:"Late",sourceKey:"late-item"})).toBeNull();
    const prefix=repo.resolveForkPrefix({workspaceId:ws,conversationId:identity.conversationId,sourceGeneration:0,boundary:{kind:"latest",expectedSeq:repo.latestSeq(ws,identity.conversationId)}});
    expect(prefix.prefixMessages.at(-1)).toMatchObject({phase:"partial",text:partial.text});
    store.deleteExpiredData({eventLogDays:1,backendEventDays:1});
    expect(repo.listMessages(ws,identity.conversationId,10).at(-1)).toEqual(partial);
  });

  it("persists terminal Antigravity errors once without placing errors in the model handoff", () => {
    const store = fresh();
    const repo = store.conversations;
    const identity = { workspaceId: ws, conversationId: "conv_error", actorId: "operator", requestId: "r" };
    repo.reserveSend({...identity, requestHash: "hash"});
    repo.acceptedSend({...identity, origin: "human", inputKey: "api:r", text: "Question", backendKind: "antigravity",
      backendSessionId: "session", turnId: "turn", mode: "start"});
    const projector = new ConversationEventProjector(store, ws, process.cwd());
    const failed = {backend:"antigravity" as const, method:"turn/failed",
      payloadJson:JSON.stringify({threadId:"session",turnId:"turn",errorMessage:"Provider disconnected"})};
    projector.onBackendEvent(failed);
    projector.onBackendEvent(failed);
    const messages = repo.listMessages(ws, identity.conversationId, 10);
    expect(messages.map(m=>[m.kind,m.text])).toEqual([["user","Question"],["error","Provider disconnected"]]);
    expect(repo.listTurns(ws, identity.conversationId, 10)[0]?.status).toBe("failed");
    expect(buildContextHandoff({messages}).handoffText).not.toContain("Provider disconnected");
  });

  it("reads OpenCode context from matching backend telemetry without a transport binding", () => {
    const store = fresh();
    const repo = store.conversations;
    const identity = { workspaceId: ws, conversationId: "conv_usage", actorId: "operator", requestId: "r" };
    repo.reserveSend({...identity, requestHash: "hash"});
    repo.acceptedSend({...identity, origin: "human", inputKey: "api:r", text: "Question", backendKind: "opencode",
      backendSessionId: "session", turnId: "turn", mode: "start"});
    repo.markTurn({workspaceId:ws, backendKind:"opencode", backendSessionId:"session", turnId:"turn",status:"completed"});
    const key = {workspaceId:ws, threadId:"session", turnId:"turn"};
    const projector=new ConversationEventProjector(store,ws,process.cwd());
    const record = (suffix:string, payload:Record<string,unknown>) => {
      const method="backend.opencode."+suffix;
      const payloadJson=JSON.stringify({...key,...payload});
      store.addOpencodeBackendEvent({...key,eventType:method,payloadJson});
      projector.onBackendEvent({backend:"opencode",method,payloadJson});
    };
    const read = () => readConversationExecutionContext(repo.get(ws,identity.conversationId)!,repo.listTurns(ws,identity.conversationId,10));
    record("step_started",{assistantMessageID:"answer",model:{providerID:"provider",id:"model",variant:"high"}});
    record("step_ended",{assistantMessageID:"answer",tokens:{input:600,output:100,reasoning:100,cache:{read:150,write:50}}});
    record("model_window",{model:"provider/other",window:2000});
    expect(read()).toMatchObject({model:"provider/model", usedTokens:null, windowTokens:null});
    record("model_window",{model:"provider/model",window:2000});
    expect(read()).toEqual({backend:"opencode",model:"provider/model",reasoningEffort:"high",usedTokens:1000,windowTokens:2000});
    store.migrate("DELETE FROM opencode_backend_events; DELETE FROM monitoring_turn_dimensions");
    expect(read()).toEqual({backend:"opencode",model:"provider/model",reasoningEffort:"high",usedTokens:1000,windowTokens:2000});
    expect(repo.findTurn(ws,"opencode","session","turn")?.metadata?.usage).toMatchObject({scope:"latest_sample",inputTokens:600,outputTokens:100,reasoningTokens:100,cachedInputTokens:150,cacheCreationInputTokens:50});
    const seq=repo.latestSeq(ws,identity.conversationId);
    record("step_ended",{assistantMessageID:"unrelated",tokens:{input:1,output:1,reasoning:0,cache:{read:0,write:0}}});
    record("step_started",{assistantMessageID:"answer",model:{providerID:"provider",id:"model",variant:"high"}});
    expect(repo.latestSeq(ws,identity.conversationId)).toBe(seq);
    expect(read()?.usedTokens).toBe(1000);
  });

  it("keeps reported execution separate from requested settings and recovers pre-acceptance telemetry",()=>{
    const store=fresh();
    const repo=store.conversations;
    const projector=new ConversationEventProjector(store,ws,process.cwd());
    const identity={workspaceId:ws,conversationId:"early-metadata",actorId:"operator",requestId:"request"};
    repo.reserveSend({...identity,requestHash:"hash"});
    const key={workspaceId:ws,conversationId:identity.conversationId,threadId:"native",turnId:"turn"};
    const emit=(method:string,payload:Record<string,unknown>)=>{
      const payloadJson=JSON.stringify({...key,...payload});
      store.addAntigravityBackendEvent({...key,eventType:method,payloadJson});
      projector.onBackendEvent({backend:"antigravity",method,payloadJson});
    };
    emit("turn/started",{model:"reported-model",reasoningEffort:"high"});
    emit("backend.antigravity.usage_update",{used:400,size:2000});
    repo.acceptedSend({...identity,origin:"human",inputKey:"request",text:"Question",backendKind:"antigravity",
      backendSessionId:"native",turnId:"turn",mode:"start",requestedModel:"requested-model",requestedEffort:"low"});
    projector.onAccepted({backend:"antigravity",threadId:"native",turnId:"turn"});
    emit("backend.antigravity.usage_update",{used:700,size:2000});
    const before=repo.findTurn(ws,"antigravity","native","turn");
    expect(before).toMatchObject({requestedModel:"requested-model",requestedEffort:"low",
      metadata:{model:"reported-model",effort:"high",contextUsedTokens:700,contextWindowTokens:2000}});
    // A retained diagnostic suffix may be older than the durable state.
    store.migrate("DELETE FROM antigravity_backend_events WHERE json_extract(payload_json,'$.used')=700");
    new ConversationEventProjector(store,ws,process.cwd()).recoverPending();
    expect(repo.findTurn(ws,"antigravity","native","turn")).toEqual(before);
    store.migrate("DELETE FROM antigravity_backend_events");
    repo.markTurn({workspaceId:ws,backendKind:"antigravity",backendSessionId:"native",turnId:"turn",status:"completed"});
    expect(readConversationExecutionContext(repo.get(ws,identity.conversationId)!,repo.listTurns(ws,identity.conversationId,10)))
      .toEqual({backend:"antigravity",model:"reported-model",reasoningEffort:"high",usedTokens:700,windowTokens:2000});
    repo.markNativeSessionUnavailable(ws,identity.conversationId,0);
    repo.patchAttributes({workspaceId:ws,conversationId:identity.conversationId,expectedRevision:0,archived:true,abandonExecution:true});
    emit("backend.antigravity.usage_update",{used:100,size:2000});
    expect(readConversationExecutionContext(repo.get(ws,identity.conversationId)!,repo.listTurns(ws,identity.conversationId,10))).toBeNull();
    expect(repo.get(ws,identity.conversationId)?.generation).toBe(0);
  });

  it("serializes concurrent submissions and never forwards duplicate request identities",async()=>{
    const store=fresh();
    const forward=vi.fn(async()=>{
      await new Promise((resolve)=>setTimeout(resolve,10));
      return {threadId:"backend-one",turnId:"turn-one",mode:"start" as const,backend:"codex" as const};
    });
    const service=new ConversationService({store,workspaceId:ws,forward});
    const common={conversationId:"conv-test",message:"Hello",actorId:"operator",origin:"human" as const,
      inputKey:"api:message-1",clientRequestId:"message-1"};
    const [a,b]=await Promise.all([service.send(common),service.send(common)]);
    expect(a).toMatchObject({status:"accepted",turnId:"turn-one"});
    expect(b).toMatchObject({status:"reserved",conversationId:"conv-test"});
    expect(await service.send(common)).toEqual(a);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(store.conversations.listMessages(ws,"conv-test",10)).toHaveLength(1);
    expect(store.conversations.listTurns(ws,"conv-test",10)).toHaveLength(1);
    const conflicting={...common,message:"Different"};
    await expect(service.send(conflicting)).rejects.toThrow("client_request_id_conflict");
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it("publishes a backend session binding before accepting a second distinct first send",async()=>{
    const store=fresh();
    let sessionCount=0;
    let startCount=0;
    const forward=vi.fn(async()=>{
      const active=store.getPreferredBackendSession({
        workspaceId:ws,conversationId:"conv-concurrent"
      });
      if (!active) {
        startCount += 1;
        sessionCount += 1;
      }
      await new Promise((resolve)=>setTimeout(resolve,10));
      return {
        threadId:active?.backendSessionId ?? "backend-" + sessionCount,
        turnId:"turn-" + forward.mock.calls.length,
        backend:"codex" as const,
        mode:"start" as const
      };
    });
    const service=new ConversationService({
      store,workspaceId:ws,forward
    });
    const base={conversationId:"conv-concurrent",message:"Message",actorId:"operator",origin:"human" as const};
    const [first,second]=await Promise.all([
      service.send({...base,clientRequestId:"unique-1",inputKey:"api:unique-1"}),
      service.send({...base,clientRequestId:"unique-2",inputKey:"api:unique-2"})
    ]);
    expect(first.status).toBe("accepted");
    expect(second.status).toBe("accepted");
    expect(startCount).toBe(1);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(store.getPreferredBackendSession({workspaceId:ws,conversationId:"conv-concurrent"})?.backendSessionId)
      .toBe("backend-1");
    expect(store.conversations.listMessages(ws,"conv-concurrent",10)).toHaveLength(2);
    expect(store.conversations.listTurns(ws,"conv-concurrent",10)).toHaveLength(2);
  });

  it("refuses to attribute a shared backend session to an arbitrary conversation",()=>{
    const store=fresh();
    for (const id of ["conv-owner-a","conv-owner-b"]) {
      store.conversations.ensure(ws,id);
      store.upsertBackendSession({
        workspaceId:ws,conversationId:id,backendKind:"codex",backendSessionId:"shared-id"
      });
    }
    expect(store.conversations.resolveByBackendSession(ws,"codex","shared-id")).toBeNull();
    expect(store.conversations.findTurn(ws,"codex","shared-id")).toBeNull();
  });

  it("rejects a native turn already owned by another conversation without publishing a binding",()=>{
    const store=fresh();
    const repo=store.conversations;
    const accept=(conversationId:string)=>{
      const identity={workspaceId:ws,conversationId,actorId:"operator",requestId:"r"};
      repo.reserveSend({...identity,requestHash:"hash"});
      return repo.acceptedSend({...identity,origin:"human",inputKey:"api:r",text:"Message",backendKind:"codex",
        backendSessionId:"shared-session",turnId:"shared-turn",mode:"start"});
    };
    accept("first-owner");
    expect(()=>accept("other-owner")).toThrow("native_turn_ownership_conflict");
    expect(repo.findTurn(ws,"codex","shared-session","shared-turn")?.conversationId).toBe("first-owner");
    expect(store.getBackendSession({workspaceId:ws,conversationId:"other-owner",backendKind:"codex"})).toBeNull();
    expect(repo.listMessages(ws,"other-owner",10)).toEqual([]);
    expect(repo.getSendRequest({workspaceId:ws,conversationId:"other-owner",actorId:"operator",requestId:"r"})?.status).toBe("reserved");
  });

  it("does not fall back to a single live binding when historic turns have conflicting owners",()=>{
    const store=fresh();
    for (const id of ["conv-one","conv-two"]) {
      store.conversations.reserveSend({
        workspaceId:ws,conversationId:id,actorId:"operator",requestId:"r",requestHash:"hash"
      });
      store.conversations.acceptedSend({
        workspaceId:ws,conversationId:id,actorId:"operator",requestId:"r",
        origin:"human",inputKey:"api:r",text:"Message",backendKind:"codex",
        backendSessionId:"reused-backend-session",turnId:"turn-"+id,mode:"start"
      });
    }
    store.deleteBackendSession({workspaceId:ws,conversationId:"conv-two",backendKind:"codex"});
    expect(store.getBackendSession({
      workspaceId:ws,conversationId:"conv-one",backendKind:"codex"
    })).not.toBeNull();
    expect(store.conversations.resolveByBackendSession(ws,"codex","reused-backend-session"))
      .toBeNull();
  });

  it("does not attach an unscoped backend interaction to a different current binding",()=>{
    const store=fresh();
    store.conversations.reserveSend({
      workspaceId:ws,conversationId:"former-owner",actorId:"operator",
      requestId:"r",requestHash:"hash"
    });
    store.conversations.acceptedSend({
      workspaceId:ws,conversationId:"former-owner",actorId:"operator",requestId:"r",
      origin:"human",inputKey:"api:r",text:"A",backendKind:"codex",
      backendSessionId:"transferred-session",turnId:"old-turn",mode:"start"
    });
    store.conversations.ensure(ws,"new-owner");
    store.deleteBackendSession({workspaceId:ws,conversationId:"former-owner",backendKind:"codex"});
    store.upsertBackendSession({
      workspaceId:ws,conversationId:"new-owner",backendKind:"codex",backendSessionId:"transferred-session"
    });
    expect(store.conversations.resolveByBackendSession(ws,"codex","transferred-session")).toBeNull();
  });

  it("retries the same request after a definite pre-send rejection", async () => {
    const store = fresh();
    const forward = vi.fn().mockRejectedValueOnce(new BackendMessageNotSentError("backend unavailable"))
      .mockResolvedValueOnce({ threadId: "session", turnId: "turn", mode: "start", backend: "codex" });
    const service = new ConversationService({ store, workspaceId: ws, forward });
    const input = { conversationId: "retry", message: "Hello", actorId: "operator", clientRequestId: "same", inputKey: "same", origin: "human" as const };
    await expect(service.send(input)).rejects.toThrow("backend unavailable");
    expect(await service.send(input)).toMatchObject({ status: "accepted", turnId: "turn" });
    expect(forward).toHaveBeenCalledTimes(2);
  });

  it("marks ambiguous backend acceptance as uncertain and never blindly replays",async()=>{
    const store=fresh();
    const forward=vi.fn(async()=>{
      throw new Error("connection_lost_after_send");
    });
    const service=new ConversationService({store,workspaceId:ws,forward});
    const input={conversationId:"conv-ambiguous",message:"Hello",actorId:"operator",
      clientRequestId:"req1",inputKey:"api:req1",origin:"human" as const};
    await expect(service.send(input)).rejects.toThrow("connection_lost_after_send");
    expect(await service.send(input)).toEqual({status:"uncertain",conversationId:"conv-ambiguous"});
    expect(forward).toHaveBeenCalledTimes(1);
    const repo=store.conversations;
    expect(repo.listMessages(ws,input.conversationId,10)).toMatchObject([{text:"Hello",phase:"unconfirmed",turnId:null}]);
    expect(buildContextHandoff({messages:repo.listMessages(ws,input.conversationId,10)}).handoffText).toBe("");
    await expect(service.send({...input,actorId:"second-device",clientRequestId:"new",message:"Different input"}))
      .rejects.toThrow("conversation_recovery_required");
    expect(forward).toHaveBeenCalledTimes(1);
    store.conversations.reserveSend({
      workspaceId:ws,conversationId:"conv-ambiguous",actorId:"operator",
      requestId:"pending",requestHash:"different",input:{text:"Saved before restart",fileRefs:[],artifactIds:[]}
    });
    store.conversations.markStaleReservationsUncertain(ws);
    expect(repo.listMessages(ws,input.conversationId,10).map(m=>[m.text,m.phase])).toEqual([["Hello","unconfirmed"],["Saved before restart","unconfirmed"]]);
    expect(store.conversations.getSendRequest({
      workspaceId:ws,conversationId:"conv-ambiguous",actorId:"operator",requestId:"pending"
    })?.status).toBe("uncertain");
  });

  it("settles ambiguous acceptance before releasing the lock to a waiting caller",async()=>{
    const store=fresh();
    let fail!:(e:Error)=>void;
    const forward=vi.fn(()=>new Promise<never>((_resolve,reject)=>{fail=reject;}));
    const service=new ConversationService({store,workspaceId:ws,forward});
    const input={conversationId:"concurrent-uncertainty",actorId:"operator",clientRequestId:"first",inputKey:"first",origin:"human" as const,message:"First"};
    const first=service.send(input);
    await vi.waitFor(()=>expect(forward).toHaveBeenCalledOnce());
    const second=service.send({...input,actorId:"other",clientRequestId:"second",inputKey:"second",message:"Second"});
    const rejected=expect(first).rejects.toThrow("transport lost");
    const blocked=expect(second).rejects.toThrow("conversation_recovery_required");
    fail(new Error("transport lost"));
    await Promise.all([rejected,blocked]);
    expect(forward).toHaveBeenCalledOnce();
    expect(store.conversations.listMessages(ws,input.conversationId,10)).toMatchObject([{phase:"unconfirmed",text:"First"}]);
  });

  it("retains uncertainty after a native Codex turn start times out", async () => {
    const store = fresh();
    const client = new StdioAppServerClient({ command: "unused", args: [] });
    const internal = client as any;
    internal.ensureStarted = vi.fn(async () => {});
    internal.getOrCreateThread = vi.fn(async () => "thread");
    internal.request = vi.fn(async () => { throw new Error("request timed out: turn/start"); });
    const service = new ConversationService({ store, workspaceId: ws,
      forward: async (input) => ({ ...await client.sendUserMessage({ ...input, workspaceId: ws }),
        mode: "start", backend: "codex" }) });
    const input = { conversationId: "codex-uncertain", message: "Execute once", actorId: "operator",
      clientRequestId: "same", inputKey: "same", origin: "human" as const };
    try {
      await expect(service.send(input)).rejects.toThrow("request timed out: turn/start");
      expect(await service.send(input)).toEqual({ status: "uncertain", conversationId: input.conversationId });
      expect(internal.request).toHaveBeenCalledTimes(1);
    } finally { await client.close(); }
  });

  it("projects completed assistant output independent of Discord delivery and retains history and late output under the original owner",async()=>{
    const store=fresh();
    const projector=new ConversationEventProjector(store,ws,process.cwd());
    const forward=async()=>{
      const output={threadId:"backend-9",turnId:"turn-9",item:{
        id:"item-1",type:"agentMessage",text:"Answer"
      }};
      projector.onBackendEvent({backend:"codex",method:"item/completed",payloadJson:JSON.stringify(output)});
      return {threadId:"backend-9",turnId:"turn-9",mode:"start" as const,backend:"codex" as const};
    };
    const service=new ConversationService({store,workspaceId:ws,forward,
      onAccepted:(result)=>projector.onAccepted(result)});
    const result=await service.send({
      conversationId:"conv-project",message:"Question",actorId:"operator",origin:"human",
      clientRequestId:"r1",inputKey:"api:r1"
    });
    expect(result.status).toBe("accepted");
    expect(store.conversations.listMessages(ws,"conv-project",10).map((x)=>x.text)).toEqual(["Question","Answer"]);
    projector.onBackendEvent({backend:"codex",method:"item/completed",payloadJson:JSON.stringify({
      threadId:"backend-9",turnId:"turn-9",item:{id:"item-1",type:"agentMessage",text:"Answer"}
    })});
    expect(store.conversations.listMessages(ws,"conv-project",10)).toHaveLength(2);
    projector.onBackendEvent({backend:"codex",method:"turn/completed",payloadJson:JSON.stringify({
      threadId:"backend-9",turnId:"turn-9",turn:{id:"turn-9",status:"completed"}
    })});
    expect(store.conversations.listTurns(ws,"conv-project",1)[0]?.status).toBe("completed");
    store.conversations.markNativeSessionUnavailable(ws,"conv-project",0);
    store.conversations.patchAttributes({workspaceId:ws,conversationId:"conv-project",expectedRevision:0,archived:true,abandonExecution:true});
    expect(store.conversations.get(ws,"conv-project")?.generation).toBe(0);
    expect(store.conversations.listMessages(ws,"conv-project",10)).toHaveLength(2);
    projector.onBackendEvent({backend:"codex",method:"item/completed",payloadJson:JSON.stringify({
      threadId:"backend-9",turnId:"turn-9",item:{id:"late",type:"agentMessage",text:"Late"}
    })});
    expect(store.conversations.listMessages(ws,"conv-project",10).map(m=>m.text)).toEqual(["Question","Answer","Late"]);
    expect(store.conversations.get(ws,"conv-project")?.executionClosedAt).toBeTruthy();
  });

  it("replays retained backend output and terminal state after a process restart",()=>{
    const store=fresh();
    store.conversations.reserveSend({
      workspaceId:ws,conversationId:"conv-restart",actorId:"api",requestId:"r1",requestHash:"hash"
    });
    store.conversations.acceptedSend({
      workspaceId:ws,conversationId:"conv-restart",actorId:"api",requestId:"r1",
      origin:"human",inputKey:"api:r1",text:"Question",backendKind:"codex",
      backendSessionId:"backend-restart",turnId:"turn-restart",mode:"start"
    });
    const completedMessage={threadId:"backend-restart",turnId:"turn-restart",
      item:{id:"answer",type:"agentMessage",text:"Recovered answer"}};
    store.addCodexBackendEvent({
      workspaceId:ws,conversationId:"conv-restart",threadId:"backend-restart",
      turnId:"turn-restart",eventMethod:"item/completed",payloadJson:JSON.stringify(completedMessage)
    });
    store.addCodexBackendEvent({
      workspaceId:ws,conversationId:"conv-restart",threadId:"backend-restart",
      turnId:"turn-restart",eventMethod:"turn/completed",payloadJson:JSON.stringify({
        threadId:"backend-restart",turnId:"turn-restart",turn:{id:"turn-restart",status:"completed"}
      })
    });
    const restarted=new ConversationEventProjector(store,ws,process.cwd());
    restarted.recoverPending();
    expect(store.conversations.listMessages(ws,"conv-restart",20).map((message)=>message.text))
      .toEqual(["Question","Recovered answer"]);
    expect(store.conversations.listTurns(ws,"conv-restart",1)[0]?.status).toBe("completed");
    const eventCount=store.conversations.latestSeq(ws,"conv-restart");
    restarted.recoverPending();
    expect(store.conversations.latestSeq(ws,"conv-restart")).toBe(eventCount);
  });

  it("marks unresolved interactions uncertain when execution is abandoned",()=>{
    const store=fresh();
    store.conversations.ensure(ws,"conv-reset-question");
    store.conversations.ensureQuestion({
      workspaceId:ws,conversationId:"conv-reset-question",requestId:"q",
      backendKind:"opencode",backendSessionId:"old-session",
      prompts:[{header:"Q",question:"Q",options:[]}]
    });
    store.conversations.markNativeSessionUnavailable(ws,"conv-reset-question",0);
    store.conversations.patchAttributes({workspaceId:ws,conversationId:"conv-reset-question",expectedRevision:0,archived:true,abandonExecution:true});
    expect(store.conversations.getQuestionProgress(ws,"conv-reset-question","q"))
      .toMatchObject({status:"uncertain",revision:1});
    expect(store.conversations.listQuestions(ws,"conv-reset-question",0,20)).toMatchObject([{generation:0,status:"uncertain"}]);
    store.conversations.reopenUncertainQuestion({workspaceId:ws,conversationId:"conv-reset-question",requestId:"q",backendKind:"opencode",backendSessionId:"old-session",prompts:[{header:"Q",question:"Q",options:[]}]});
    expect(store.conversations.getQuestionProgress(ws,"conv-reset-question","q")).toMatchObject({status:"uncertain",revision:1});
    expect(()=>store.conversations.claimQuestionReply({workspaceId:ws,conversationId:"conv-reset-question",requestId:"q",expectedRevision:1,answers:[["A"]]})).toThrow("question_revision_conflict");
    expect(store.conversations.countPendingQuestions(ws,"conv-reset-question",0)).toBe(0);
  });

  it("marks a restarted unconfirmed turn unknown and accepts a later observed terminal event",async()=>{
    const store=fresh();
    store.conversations.reserveSend({
      workspaceId:ws,conversationId:"restarted",actorId:"api",requestId:"r",requestHash:"hash"
    });
    store.conversations.acceptedSend({
      workspaceId:ws,conversationId:"restarted",actorId:"api",requestId:"r",origin:"human",
      inputKey:"api:r",text:"A",backendKind:"codex",backendSessionId:"lost-session",
      turnId:"lost-turn",mode:"start"
    });
    const projector=new ConversationEventProjector(store,ws,process.cwd());
    await projector.reconcileRunningTurns({observeTurn:async()=>"unknown"});
    expect(store.conversations.listTurns(ws,"restarted",1)[0]?.status).toBe("unknown");
    projector.onBackendEvent({
      backend:"codex",method:"turn/completed",
      payloadJson:JSON.stringify({threadId:"lost-session",turnId:"lost-turn",
        turn:{id:"lost-turn",status:"completed"}})
    });
    expect(store.conversations.listTurns(ws,"restarted",1)[0]?.status).toBe("completed");
  });

  it("reconciles a previously unknown exact turn to its observed terminal result",async()=>{
    const store=fresh();
    const identity={workspaceId:ws,conversationId:"restored",actorId:"api",requestId:"r"};
    store.conversations.reserveSend({...identity,requestHash:"hash"});
    store.conversations.acceptedSend({...identity,origin:"human",inputKey:"r",text:"Work",backendKind:"codex",backendSessionId:"session",turnId:"target",mode:"start"});
    const projector=new ConversationEventProjector(store,ws,process.cwd());
    await projector.reconcileRunningTurns({observeTurn:async()=>"unknown"});
    expect(store.conversations.findTurn(ws,"codex","session","target")?.status).toBe("unknown");
    const observeTurn=vi.fn(async()=>"completed" as const);
    await projector.reconcileRunningTurns({observeTurn});
    expect(observeTurn).toHaveBeenCalledWith({workspaceId:ws,backend:"codex",threadId:"session",turnId:"target"});
    expect(store.conversations.findTurn(ws,"codex","session","target")?.status).toBe("completed");
  });

  it("does not overwrite a live terminal event with a delayed reconciliation result",async()=>{
    const store=fresh();
    const identity={workspaceId:ws,conversationId:"raced",actorId:"api",requestId:"r"};
    store.conversations.reserveSend({...identity,requestHash:"hash"});
    store.conversations.acceptedSend({...identity,origin:"human",inputKey:"r",text:"Work",backendKind:"codex",backendSessionId:"session",turnId:"target",mode:"start"});
    const projector=new ConversationEventProjector(store,ws,process.cwd());
    let finish!: (value:"unknown")=>void;
    const pending=projector.reconcileRunningTurns({observeTurn:()=>new Promise(resolve=>{finish=resolve;})});
    projector.onBackendEvent({backend:"codex",method:"turn/completed",payloadJson:JSON.stringify({threadId:"session",turn:{id:"target",status:"completed"}})});
    finish("unknown");
    await pending;
    expect(store.conversations.findTurn(ws,"codex","session","target")?.status).toBe("completed");
  });

  it("preserves a running turn when startup state probing temporarily fails", async () => {
    const store = fresh();
    const identity = {workspaceId:ws,conversationId:"offline",actorId:"api",requestId:"r"};
    store.conversations.reserveSend({...identity,requestHash:"hash"});
    store.conversations.acceptedSend({...identity,origin:"human",inputKey:"api:r",text:"Work",
      backendKind:"codex",backendSessionId:"session",turnId:"active",mode:"start"});
    const projector = new ConversationEventProjector(store,ws,process.cwd());
    await projector.reconcileRunningTurns({observeTurn:async()=>{throw new Error("temporary transport failure");}});
    expect(store.conversations.findTurn(ws,"codex","session","active")?.status).toBe("running");
  });

  it("restores a previously unconfirmed native turn without reviving completed turns", async () => {
    const store = fresh();
    const identity = {workspaceId:ws,conversationId:"thread",actorId:"api",requestId:"request"};
    store.conversations.reserveSend({...identity,requestHash:"hash"});
    store.conversations.acceptedSend({...identity,origin:"human",inputKey:"input",text:"Work",
      backendKind:"opencode",backendSessionId:"session",turnId:"turn",mode:"start"});
    const projector = new ConversationEventProjector(store,ws,process.cwd());
    await projector.reconcileRunningTurns({observeTurn:async()=>"unknown"});
    expect(store.conversations.findTurn(ws,"opencode","session","turn")?.status).toBe("unknown");
    const payloadJson = JSON.stringify({workspaceId:ws,threadId:"session",turnId:"turn"});
    const started = {backend:"opencode" as const,method:"backend.opencode.turn_started",payloadJson};
    projector.onBackendEvent(started);
    expect(store.conversations.findTurn(ws,"opencode","session","turn")?.status).toBe("running");
    projector.onBackendEvent({...started,method:"backend.opencode.turn_completed"});
    projector.onBackendEvent(started);
    expect(store.conversations.findTurn(ws,"opencode","session","turn")?.status).toBe("completed");
  });

  it("keeps conversation AI settings revisions and events consistent",()=>{
    const store=fresh();
    store.conversations.ensure(ws,"conv-settings");
    expect(store.conversations.getAiOverride(ws,"conv-settings")).toMatchObject({revision:0});
    const updated=store.conversations.setAiOverride({
      workspaceId:ws,conversationId:"conv-settings",expectedRevision:0,
      backendKind:"opencode",model:"my-model",reasoningEffort:"high"
    });
    expect(updated).toMatchObject({backendKind:"opencode",model:"my-model",reasoningEffort:"high",revision:1});
    expect(()=>store.conversations.setAiOverride({
      workspaceId:ws,conversationId:"conv-settings",expectedRevision:0,
      backendKind:"codex",model:null,reasoningEffort:null
    })).toThrow("ai_settings_revision_conflict");
    expect(store.conversations.latestSeq(ws,"conv-settings")).toBe(1);
  });
});

it("resolves action authority per turn, fails closed during steering, and revokes it on execution closure", () => {
  const store = openStore();
  const base = { workspaceId: ws, conversationId: "dm:ownership", backendKind: "codex" as const, backendSessionId: "native" };
  const accept = (actorId: string, requestId: string, turnId: string) => {
    const identity = { workspaceId: ws, conversationId: base.conversationId, actorId, requestId };
    store.conversations.reserveSend({ ...identity, requestHash: requestId });
    store.conversations.acceptedSend({ ...identity, origin: "human", inputKey: requestId, text: "hello", backendKind: "codex", backendSessionId: "native", turnId, mode: "start" });
  };
  try {
    accept("discord:admin", "one", "turn-admin");
    accept("discord:guest", "two", "turn-guest");
    expect(store.conversations.getTurnActor({ ...base, turnId: "turn-admin" })).toBe("discord:admin");
    expect(store.conversations.getTurnActor({ ...base, turnId: "turn-guest" })).toBe("discord:guest");
    const steering = { workspaceId: ws, conversationId: base.conversationId, actorId: "discord:guest", requestId: "steer" };
    store.conversations.reserveSend({ ...steering, requestHash: "steer" });
    expect(store.conversations.getTurnActor({ ...base, turnId: "turn-admin" })).toBeNull();
    store.conversations.acceptedSend({ ...steering, origin: "human", inputKey: "steer", text: "steer", backendKind: "codex", backendSessionId: "native", turnId: "turn-admin", mode: "steer" });
    expect(store.conversations.getTurnActor({ ...base, turnId: "turn-admin" })).toBe("discord:guest");
    store.conversations.markNativeSessionUnavailable(ws,base.conversationId,0);
    store.conversations.patchAttributes({workspaceId:ws,conversationId:base.conversationId,expectedRevision:0,archived:true,abandonExecution:true});
    expect(store.conversations.getTurnActor({ ...base, turnId: "turn-admin" })).toBeNull();
    expect(store.conversations.getTurnActor({ ...base, turnId: "turn-guest" })).toBeNull();
  } finally { store.close(); }
});
