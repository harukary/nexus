import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { BackendKind, BackendInteractionReceipt } from "../../../src/backends/port.js";
import { ConversationEventProjector } from "../../../src/conversations/events.js";
import { SqliteStore } from "../../../src/storage/sqlite.js";
import { createTestApp } from "../../helpers/createTestApp.js";
import { applyTestMigrations } from "../../helpers/migrations.js";

const headers = { authorization: "Bearer test-token" };
const prompts = [{header: "Choice", question: "Pick one", options: [{label: "A", description: "First"}]}];
const identity = {workspaceId: "default", conversationId: "conv_question", requestId: "question"};

function bind(store: SqliteStore, backend: BackendKind) {
  store.conversations.ensure(identity.workspaceId, identity.conversationId);
  store.upsertBackendSession({workspaceId: identity.workspaceId, conversationId: identity.conversationId,
    backendKind: backend, backendSessionId: "session", backendSessionDirectory: "/tmp"});
}

it("recovers an interrupted question claim after reopening SQLite and preserves its answers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "question-recovery-"));
  const dbPath = path.join(root, "state.sqlite");
  let store = new SqliteStore(dbPath);
  try {
    applyTestMigrations(store);
    bind(store, "opencode");
    const question = {...identity, backendKind: "opencode" as const, backendSessionId: "session", prompts};
    store.conversations.ensureQuestion(question);
    store.conversations.claimQuestionReply({...identity, expectedRevision: 0, answers: [["A"]]});
    store.close();
    store = new SqliteStore(dbPath);
    store.conversations.markStaleQuestionRepliesUncertain(identity.workspaceId);
    expect(store.conversations.getQuestionProgress(identity.workspaceId, identity.conversationId, identity.requestId))
      .toMatchObject({status: "uncertain", revision: 2, answers: [["A"]]});
    store.conversations.reopenUncertainQuestion(question);
    expect(store.conversations.getQuestionProgress(identity.workspaceId, identity.conversationId, identity.requestId))
      .toMatchObject({status: "open", revision: 3, answers: [["A"]]});
    store.conversations.claimQuestionReply({...identity, expectedRevision: 3, answers: [["A"]]});
    store.conversations.reopenUncertainQuestion(question);
    expect(store.conversations.getQuestionProgress(identity.workspaceId, identity.conversationId, identity.requestId))
      .toMatchObject({status: "forwarding", revision: 4});
  } finally { store.close(); fs.rmSync(root, {recursive: true, force: true}); }
});

it.each(["forwarding","uncertain"] as const)("settles only exact native receipts for %s current-generation interactions",status=>{
  const store=new SqliteStore(":memory:");
  try{
    applyTestMigrations(store);
    bind(store,"opencode");
    const repo=store.conversations;
    const turn={workspaceId:identity.workspaceId,backendKind:"opencode" as const,backendSessionId:"session",turnId:"turn"};
    const input={workspaceId:identity.workspaceId,conversationId:identity.conversationId,actorId:"operator",requestId:"input"};
    repo.reserveSend({...input,requestHash:"fixture"});
    repo.acceptedSend({...input,...turn,origin:"human",inputKey:"input",text:"Question",mode:"start"});
    repo.markTurn({...turn,status:"completed"});
    const q={...identity,backendKind:turn.backendKind,backendSessionId:"session",prompts};
    const approval={workspaceId:identity.workspaceId,backendKind:turn.backendKind,threadId:"session",turnId:"turn",
      method:"command" as const,payloadJson:"{}"};
    const notify=vi.fn();
    const projector=new ConversationEventProjector(store,"default","/tmp",notify);
    const prepare=(suffix:string)=>{
      const requestId=q.requestId+suffix,requestKey="approval"+suffix;
      repo.ensureQuestion({...q,requestId});
      store.addPendingApproval({...approval,requestKey});
      repo.claimQuestionReply({...identity,requestId,expectedRevision:0,answers:[["A"]]});
      store.beginApprovalForwarding(requestKey,"accept");
      if(status==="uncertain"||suffix==="old"){
        repo.finishQuestionReply({...identity,requestId,status:"uncertain"});
        store.finishApprovalForwarding(requestKey,"uncertain");
      }
      return {
        question:{kind:"question",status:"resolved",backendKind:"opencode",workspaceId:"default",threadId:"session",requestId,answers:[["A"]]} as const,
        approval:{kind:"approval",backendKind:"opencode",workspaceId:"default",threadId:"session",requestId:requestKey,turnId:"turn",decision:"accept"} as const
      };
    };
    const current=prepare("current");
    const questionReceipt={...current.question,answers:[["A"]]} satisfies BackendInteractionReceipt;
    expect(projector.onInteractionReceipt({...questionReceipt,threadId:"other"})).toBe(false);
    expect(projector.onInteractionReceipt({...questionReceipt,answers:[["B"]]})).toBe(false);
    expect(projector.onInteractionReceipt({...current.approval,decision:"decline"})).toBe(false);
    expect(projector.onInteractionReceipt({...current.approval,turnId:"other"})).toBe(false);
    expect(projector.onInteractionReceipt({...current.approval,workspaceId:"other"})).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(projector.onInteractionReceipt(questionReceipt)).toBe(true);
    expect(projector.onInteractionReceipt(current.approval)).toBe(true);
    expect(projector.onInteractionReceipt(questionReceipt)).toBe(false);
    expect(projector.onInteractionReceipt(current.approval)).toBe(false);
    expect(repo.getQuestionProgress("default",identity.conversationId,questionReceipt.requestId)).toMatchObject({status:"resolved",answers:[["A"]]});
    expect(store.getApprovalByRequestKey(current.approval.requestId)).toMatchObject({status:"accepted",attemptedDecision:"accept"});
    expect(notify).toHaveBeenCalledTimes(2);
    // A pending-list read may reopen the question just before its late receipt arrives.
    const reopenedId="reopened";
    repo.ensureQuestion({...q,requestId:reopenedId});
    repo.claimQuestionReply({...identity,requestId:reopenedId,expectedRevision:0,answers:[["A"]]});
    repo.finishQuestionReply({...identity,requestId:reopenedId,status:"uncertain"});
    repo.reopenUncertainQuestion({...q,requestId:reopenedId});
    expect(repo.getQuestionProgress("default",identity.conversationId,reopenedId)?.status).toBe("open");
    expect(projector.onInteractionReceipt({...questionReceipt,requestId:reopenedId,answers:[["B"]]})).toBe(false);
    expect(projector.onInteractionReceipt({...questionReceipt,requestId:reopenedId})).toBe(true);
    const cancelId="cancel";
    repo.ensureQuestion({...q,requestId:cancelId});
    repo.claimQuestionReply({...identity,requestId:cancelId,expectedRevision:0,answers:[]});
    if(status==="uncertain")repo.finishQuestionReply({...identity,requestId:cancelId,status:"uncertain"});
    expect(projector.onInteractionReceipt({...questionReceipt,requestId:cancelId,status:"cancelled",answers:[["A"]]})).toBe(false);
    const cancelled={...questionReceipt,requestId:cancelId,status:"cancelled" as const,answers:[]};
    expect(projector.onInteractionReceipt(cancelled)).toBe(true);
    expect(projector.onInteractionReceipt(cancelled)).toBe(false);
    expect(repo.getQuestionProgress("default",identity.conversationId,cancelId)).toMatchObject({status:"cancelled",answers:[]});
    const old=prepare("old");
    repo.patchAttributes({workspaceId:"default",conversationId:identity.conversationId,expectedRevision:0,archived:true,abandonExecution:true});
    expect(projector.onInteractionReceipt({...old.question,answers:[["A"]]})).toBe(true);
    expect(projector.onInteractionReceipt(old.approval)).toBe(true);
    expect(projector.onInteractionReceipt(old.approval)).toBe(false);
    expect(repo.getQuestionProgress("default",identity.conversationId,old.question.requestId)?.status).toBe("resolved");
    expect(store.getApprovalByRequestKey(old.approval.requestId)?.status).toBe("accepted");
    expect(repo.get("default",identity.conversationId)?.executionClosedAt).toBeTruthy();
  }finally{store.close();}
});

it("keeps a question uncertain if recovering it cannot be committed", () => {
  const store = new SqliteStore(":memory:");
  try {
    applyTestMigrations(store);
    bind(store, "opencode");
    const question = {...identity, backendKind: "opencode" as const, backendSessionId: "session", prompts};
    store.conversations.ensureQuestion(question);
    store.conversations.claimQuestionReply({...identity, expectedRevision: 0, answers: [["A"]]});
    store.conversations.markStaleQuestionRepliesUncertain(identity.workspaceId);
    const before = store.conversations.getQuestionProgress(identity.workspaceId, identity.conversationId, identity.requestId);
    const event = vi.spyOn(store.conversations as any, "insertEvent").mockImplementationOnce(() => { throw new Error("database full"); });
    expect(() => store.conversations.reopenUncertainQuestion(question)).toThrow("database full");
    expect(store.conversations.getQuestionProgress(identity.workspaceId, identity.conversationId, identity.requestId)).toEqual(before);
    event.mockRestore();
    store.conversations.reopenUncertainQuestion({...question, backendSessionId: "other-session"});
    store.conversations.reopenUncertainQuestion({...question, prompts: []});
    expect(store.conversations.getQuestionProgress(identity.workspaceId, identity.conversationId, identity.requestId)).toEqual(before);
  } finally { store.close(); }
});

it.each(["codex", "opencode"] as const)("retries a confirmed pending %s question after a failed reply", async (backend) => {
  const replyQuestion = vi.fn().mockRejectedValueOnce(new Error("connection lost")).mockResolvedValueOnce(true);
  const ctx = createTestApp({backend: {listConfiguredBackends: () => [backend],
    listPendingQuestions: async () => [{id: identity.requestId, threadId: "session", prompts}], replyQuestion}});
  bind(ctx.store, backend);
  const url = "/api/conversations/" + encodeURIComponent(identity.conversationId) + "/interactions";
  const answer = (revision: number) => ctx.app.inject({method: "POST", url: url + "/question/resolve", headers,
    payload: {kind: "question", decision: "answer", expectedRevision: revision, answers: [["A"]]}});
  try {
    await ctx.app.inject({method: "GET", url, headers});
    expect((await answer(0)).statusCode).toBe(503);
    const recovered = (await ctx.app.inject({method: "GET", url, headers})).json().interactions[0];
    expect(recovered).toMatchObject({status: "open", answers: [["A"]], revision: 3});
    expect((await answer(recovered.revision)).statusCode).toBe(200);
    expect(replyQuestion).toHaveBeenLastCalledWith({backend, requestId: "question", answers: [["A"]]});
    expect(replyQuestion).toHaveBeenCalledTimes(2);
  } finally { await ctx.close(); }
});

it("does not reopen a reply that is still in flight", async () => {
  let release!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { release = resolve; });
  const replyQuestion = vi.fn(async () => pending);
  const ctx = createTestApp({backend: {listConfiguredBackends: () => ["opencode"],
    listPendingQuestions: async () => [{id: "question", threadId: "session", prompts}], replyQuestion}});
  bind(ctx.store, "opencode");
  const url = "/api/conversations/" + encodeURIComponent(identity.conversationId) + "/interactions";
  const answer = (revision: number) => ctx.app.inject({method: "POST", url: url + "/question/resolve", headers,
    payload: {kind: "question", decision: "answer", expectedRevision: revision, answers: [["A"]]}});
  try {
    const first = answer(0);
    first.then(() => {});
    await vi.waitFor(() => expect(replyQuestion).toHaveBeenCalledTimes(1));
    const question = (await ctx.app.inject({method: "GET", url, headers})).json().interactions[0];
    expect(question.status).toBe("forwarding");
    expect((await answer(question.revision)).statusCode).toBe(409);
    release(true);
    expect((await first).statusCode).toBe(200);
    expect(replyQuestion).toHaveBeenCalledTimes(1);
  } finally { release(true); await ctx.close(); }
});

it("leaves uncertain replies unchanged without native pending confirmation", async () => {
  const ctx = createTestApp({backend: {listConfiguredBackends: () => ["opencode"], listPendingQuestions: async () => []}});
  bind(ctx.store, "opencode");
  try {
    ctx.store.conversations.ensureQuestion({...identity, backendKind: "opencode", backendSessionId: "session", prompts});
    ctx.store.conversations.claimQuestionReply({...identity, expectedRevision: 0, answers: [["A"]]});
    ctx.store.conversations.markStaleQuestionRepliesUncertain(identity.workspaceId);
    const result = await ctx.app.inject({method: "GET", headers,
      url: "/api/conversations/" + encodeURIComponent(identity.conversationId) + "/interactions"});
    expect(result.json().interactions[0]).toMatchObject({status: "uncertain", revision: 2});
  } finally { await ctx.close(); }
});

it("reconciles only a missing open question after confirmed interruption and native idle", async () => {
  const pending={id:identity.requestId,threadId:"session",prompts};
  const list=vi.fn<() => Promise<typeof pending[]>>().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce([pending]).mockResolvedValue([]);
  const runState=vi.fn<() => Promise<{running:boolean}>>().mockResolvedValueOnce({running:true}).mockResolvedValue({running:false});
  const replyQuestion=vi.fn(async()=>true);
  const ctx=createTestApp({backend:{listConfiguredBackends:()=>["opencode"],listPendingQuestions:list,
    getThreadRunState:runState,replyQuestion}});
  bind(ctx.store,"opencode");
  const repo=ctx.store.conversations,turn={workspaceId:identity.workspaceId,backendKind:"opencode" as const,
    backendSessionId:"session",turnId:"turn"};
  const receipt={workspaceId:identity.workspaceId,conversationId:identity.conversationId,actorId:"operator",requestId:"input"};
  const question={...identity,backendKind:turn.backendKind,backendSessionId:turn.backendSessionId,prompts};
  const url="/api/conversations/"+identity.conversationId+"/interactions";
  const read=()=>ctx.app.inject({method:"GET",url,headers});
  const progress=(requestId:string)=>repo.getQuestionProgress(identity.workspaceId,identity.conversationId,requestId);
  try{
    repo.reserveSend({...receipt,requestHash:"hash"});
    repo.acceptedSend({...receipt,...turn,origin:"human",inputKey:"input",text:"Question",mode:"start"});
    repo.ensureQuestion(question);
    repo.ensureQuestion({...question,requestId:"uncertain"});
    repo.claimQuestionReply({...identity,requestId:"uncertain",expectedRevision:0,answers:[["A"]]});
    repo.markStaleQuestionRepliesUncertain(identity.workspaceId);
    repo.markTurn({...turn,status:"interrupted"});

    await read(); // native list unavailable
    expect(progress("question")).toMatchObject({status:"open",revision:0});
    await read(); // request still pending natively
    expect(progress("question")).toMatchObject({status:"open",revision:0});
    await read(); // native session still active
    expect(progress("question")).toMatchObject({status:"open",revision:0});
    await read(); // exact request absent, interrupted turn, native idle
    expect(progress("question")).toMatchObject({status:"cancelled",revision:1});
    expect(progress("uncertain")).toMatchObject({status:"uncertain",answers:[["A"]],revision:2});
    const before=repo.latestSeq(identity.workspaceId,identity.conversationId);
    await read();
    expect(repo.latestSeq(identity.workspaceId,identity.conversationId)).toBe(before);
    expect(replyQuestion).not.toHaveBeenCalled();
  }finally{await ctx.close();}
});

it("retries a saved final native multi-choice answer after recovery", async () => {
  const allPrompts = [...prompts, {header: "More", question: "Pick more", multiple: true,
    options: [{label: "B", description: "Second"}]}];
  const replyQuestion = vi.fn(async () => true);
  const ctx = createTestApp({backend: {listConfiguredBackends: () => ["opencode"],
    listPendingQuestions: async () => [{id: "question", threadId: "session", prompts: allPrompts}], replyQuestion}});
  bind(ctx.store, "opencode");
  try {
    ctx.store.conversations.ensureQuestion({...identity, backendKind: "opencode", backendSessionId: "session", prompts: allPrompts});
    ctx.store.conversations.claimQuestionReply({...identity, expectedRevision: 0, answers: [["A"], ["B"]]});
    ctx.store.conversations.markStaleQuestionRepliesUncertain(identity.workspaceId);
    const url = "/api/conversations/" + encodeURIComponent(identity.conversationId) + "/interactions";
    const recovered = (await ctx.app.inject({method:"GET",url,headers})).json().interactions[0];
    expect(recovered).toMatchObject({status:"open",answers:[["A"],["B"]]});
    const result = await ctx.app.inject({method:"POST",url:url+"/question/resolve",headers,
      payload:{kind:"question",decision:"answer",expectedRevision:recovered.revision,answers:recovered.answers}});
    expect(result.statusCode).toBe(200);
    expect(replyQuestion).toHaveBeenCalledExactlyOnceWith({backend: "opencode", requestId: "question", answers: [["A"], ["B"]]});
  } finally { await ctx.close(); }
});
