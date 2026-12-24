import { describe, expect, it } from "vitest";
import { decodeBackendEvent } from "../../src/backends/events.js";
import type { BackendKind } from "../../src/backends/contract.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

const native = {workspaceId:"default",threadId:"native",turnId:"turn"};
const decode = (backend:BackendKind,method:string,payload:unknown) =>
  decodeBackendEvent({backend,method,payloadJson:JSON.stringify(payload)},process.cwd());

describe("normalized backend events", () => {
  it.each([
    ["codex","item/completed",{item:{id:"x",type:"commandExecution",status:"completed",command:"export OPENAI_API_KEY=PRIVATE",parts:[{kind:"assistant",text:"PRIVATE"}]}},"Command execution · Completed\nSensitive details omitted"],
    ["claude","backend.claude.work_item",{item:{id:"x",kind:"tool",status:"completed",content:"PRIVATE"}},"Tool · Completed"],
    ["opencode","backend.opencode.work_item",{item:{id:"x",kind:"tool",status:"completed",content:"PRIVATE"}},"Tool · Completed"],
    ["antigravity","backend.antigravity.tool_call_update",{item:{id:"x",status:"completed",rawOutput:"PRIVATE"}},"Tool · Completed"]
  ] as const)("translates %s work into bounded facts without sensitive or unknown native fields", (backend,method,payload,text) => {
    const fact=decode(backend,method,{...native,...payload});
    expect(fact).toEqual({backend,workspaceId:"default",sessionId:"native",turnId:"turn",work:{id:"x",kind:"tool",text,phase:"final"}});
    expect(JSON.stringify(fact)).not.toContain("PRIVATE");
  });

  it("keeps only meaningful activity and assistant output", () => {
    expect(decode("antigravity","backend.antigravity.plan",{...native,entries:[{status:"completed",content:"PRIVATE"},{status:"pending",content:"PRIVATE"}]}))
      .toMatchObject({work:{kind:"plan",text:"Plan · 1/2 completed",phase:"streaming"}});
    expect(decode("antigravity","backend.antigravity.config_option_update",native)).toBeNull();
    expect(decode("codex","item/completed",{...native,item:{id:"r",type:"reasoning",text:"PRIVATE"}})).toBeNull();
    expect(decode("claude","assistant.output_completed",{...native,item:{id:"a",type:"agentMessage",parts:[
      {kind:"reasoning",text:"PRIVATE"},{kind:"assistant",text:"visible"}
    ]}})).toEqual({backend:"claude",workspaceId:"default",sessionId:"native",turnId:"turn",output:{itemId:"a",text:"visible",mediaUrls:[],phase:"final"}});
  });

  it("does not promote stored snapshots or hidden reasoning to completed messages", () => {
    const item = {id:"a",type:"agentMessage",text:"draft"};
    expect(decode("codex","item/updated",{...native,item})).toMatchObject({output:{phase:"streaming",text:"draft"}});
    expect(decode("codex","item/updated",{...native,item:{type:"agentMessage",text:"draft"}})).toBeNull();
    expect(decode("claude","stream_event",{...native,item})).toBeNull();
    expect(decode("antigravity","item/updated",{...native,item})).toMatchObject({output:{phase:"streaming",text:"draft"}});
    expect(decode("codex","item/completed",{...native,item})).toMatchObject({output:{phase:"final",text:"draft"}});
    expect(decode("opencode","backend.opencode.assistant_output_completed",{...native,item:{...item,phase:"partial"}}))
      .toMatchObject({output:{phase:"partial",text:"draft"}});
    for (const backend of ["claude","opencode"] as const) {
      expect(decode(backend,"item/updated",{...native,item})).toMatchObject({output:{phase:"streaming",text:"draft"}});
    }
  });

  it("requires a session and turn identity before any backend decoding", () => {
    const backend = "codex";
    expect(decode(backend,"item/completed",{threadId:"native",item:{id:"a",type:"agentMessage",text:"answer"}})).toBeNull();
    expect(decode(backend,"item/completed",{turnId:"turn",item:{id:"a",type:"agentMessage",text:"answer"}})).toBeNull();
    expect(decode(backend,"item/completed",{...native,turnId:" ",item:{id:"a",type:"agentMessage",text:"answer"}})).toBeNull();
  });

  it.each([
    ["codex","turn/completed",{turn:{status:"interrupted"}},"interrupted"],
    ["claude","backend.claude.turn_failed",{},"failed"],
    ["opencode","backend.opencode.turn_completed",{},"completed"],
    ["antigravity","turn/completed",{status:"unknown_native_state"},"unknown"]
  ] as const)("normalizes %s terminal status without inventing success",(backend,method,payload,lifecycle)=>{
    expect(decode(backend,method,{...native,...payload})).toMatchObject({lifecycle});
  });

  it("reads Codex terminal errors without projecting retry notifications or diagnostic details",()=>{
    const error={message:"Selected model is not supported",codexErrorInfo:"other",additionalDetails:"PRIVATE"};
    const terminal=decode("codex","turn/completed",{...native,turn:{id:"turn",status:"failed",error}});
    expect(terminal).toEqual({backend:"codex",workspaceId:"default",sessionId:"native",turnId:"turn",
      lifecycle:"failed",errorText:error.message});
    expect(decode("codex","error",{...native,error,willRetry:true})).toBeNull();
    expect(decode("codex","turn/completed",{...native,turn:{id:"turn",status:"completed",error}}))
      .toMatchObject({lifecycle:"completed"});
    expect(decode("codex","turn/completed",{...native,turn:{id:"turn",status:"completed",error}})?.errorText).toBeUndefined();
    expect(decode("antigravity","turn/failed",{...native,errorMessage:"Execution limit"}))
      .toMatchObject({lifecycle:"failed",errorText:"Execution limit"});
  });

  it.each(["live","recovery"] as const)("projects a Codex terminal error exactly once via %s",mode=>{
    const store=new SqliteStore(":memory:");
    try{
      applyTestMigrations(store);
      const repo=store.conversations;
      const identity={workspaceId:"default",conversationId:"failure",actorId:"operator",requestId:"input"};
      repo.reserveSend({...identity,requestHash:"hash"});
      repo.acceptedSend({...identity,origin:"human",inputKey:"input",text:"Question",
        backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start"});
      const payload={...native,turn:{id:"turn",status:"failed",error:{message:"Selected model is not supported",additionalDetails:"PRIVATE"}}};
      const raw={backend:"codex" as const,method:"turn/completed",payloadJson:JSON.stringify(payload)};
      const projector=new ConversationEventProjector(store,"default",process.cwd());
      if(mode==="recovery"){
        store.addCodexBackendEvent({workspaceId:"default",conversationId:"failure",threadId:"native",turnId:"turn",
          eventMethod:raw.method,payloadJson:raw.payloadJson});
        projector.recoverPending();
      }else projector.onBackendEvent(raw);
      const messages=repo.listMessages("default","failure",10);
      expect(messages.map(m=>({kind:m.kind,text:m.text,phase:m.phase}))).toEqual([
        {kind:"user",text:"Question",phase:"final"},
        {kind:"error",text:"Selected model is not supported",phase:"final"}
      ]);
      expect(repo.listTurns("default","failure",10)[0]?.status).toBe("failed");
      const seq=repo.latestSeq("default","failure");
      projector.onBackendEvent(raw);
      expect(repo.latestSeq("default","failure")).toBe(seq);
    }finally{store.close();}
  });

  it("applies early and recovered work facts once and rejects late draft regression", () => {
    const store = new SqliteStore(":memory:");
    try {
      applyTestMigrations(store);
      const repo=store.conversations;
      const id={workspaceId:"default",conversationId:"thread",actorId:"operator",requestId:"input"};
      const payload={...native,conversationId:id.conversationId};
      const projector=new ConversationEventProjector(store,"default",process.cwd());
      const work=(status:string)=>({backend:"claude" as const,method:"backend.claude.work_item",payloadJson:JSON.stringify({...payload,item:{id:"tool",kind:"tool",status}})});
      projector.onBackendEvent(work("in_progress"));
      repo.reserveSend({...id,requestHash:"hash"});
      repo.acceptedSend({...id,origin:"human",inputKey:"input",text:"Question",backendKind:"claude",backendSessionId:"native",turnId:"turn",mode:"start"});
      projector.onAccepted({backend:"claude",threadId:"native",turnId:"turn"});
      expect(repo.listMessages("default","thread",10).at(-1)).toMatchObject({kind:"tool",phase:"streaming"});
      const completed=work("completed");
      store.addClaudeBackendEvent({workspaceId:"default",conversationId:"thread",threadId:"native",turnId:"turn",eventType:completed.method,payloadJson:completed.payloadJson});
      new ConversationEventProjector(store,"default",process.cwd()).recoverPending();
      projector.onBackendEvent(completed);
      projector.onBackendEvent(work("in_progress"));
      projector.onBackendEvent(work("failed"));
      expect(repo.listMessages("default","thread",10).filter(message=>message.kind==="tool")).toMatchObject([{text:"Tool · Completed",phase:"final"}]);
      const seq=repo.latestSeq("default","thread");
      projector.onBackendEvent({...completed,payloadJson:JSON.stringify({threadId:"native",item:{id:"tool",kind:"tool",status:"failed"}})});
      expect(repo.latestSeq("default","thread")).toBe(seq);
    } finally {store.close();}
  });
});
