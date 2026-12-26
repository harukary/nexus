import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { createOpencodeBackendAdapter } from "../../src/backends/adapters/opencode.js";
import { OpencodeClient } from "../../src/backends/opencode/client.js";

const clients: OpencodeClient[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((client) => client.close())); });

it.each([
  [404, "LocationNotFoundError", true],
  [404, "SessionNotFoundError", false],
  [503, "ServiceUnavailableError", false]
] as const)("keeps current questions when a historical location returns %s %s", async (status, name, missingLocation) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    response.setHeader("content-type", "application/json");
    if (url.searchParams.get("location[directory]") === "/tmp/removed-worktree") {
      response.writeHead(status).end(JSON.stringify({ _tag: name,
        location: { directory: "/tmp/removed-worktree" }, message: "unavailable" }));
    } else {
      response.end(JSON.stringify({ data: [{ id: "current-form", sessionID: "current-session", title: "Choose",
        fields: [{ key: "choice", type: "string", options: [{ value: "a", label: "A" }] }] }] }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp/current-worktree", env: {},
    listSessionDirectories: () => ["/tmp/removed-worktree"], resolveSessionBinding: () => null,
    resolveSessionDirectory: () => null, rememberSessionBinding: () => {}, forgetSessionBinding: () => {} });
  (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
  (client as any).processReady = Promise.resolve();
  try {
    if (missingLocation) {
      await expect(client.listPendingQuestions()).resolves.toEqual([
        expect.objectContaining({ id: "current-form", threadId: "current-session" })
      ]);
    } else {
      await expect(client.listPendingQuestions()).rejects.toThrow(`status=${status}`);
    }
  } finally {
    await client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

function fixture() {
  let bound = true;
  const remember = vi.fn();
  const streams: Array<{ method: string; payloadJson: string }> = [];
  const questions: Array<{ threadId: string; prompts: unknown[] }> = [];
  const approvals: Array<{ threadId: string }> = [];
  const lifecycle: Array<{ eventType: string; payloadJson: string }> = [];
  const receipts=vi.fn();
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp", env: {},
    resolveSessionBinding: ({ conversationId }) => bound ? { threadId: conversationId === "parent-conv" ? "parent" : "session", directory: "/tmp" } : null,
    resolveSessionDirectory: () => "/tmp", rememberSessionBinding: remember,
    forgetSessionBinding: () => { bound = false; },
    onStreamEvent: (event) => streams.push(event),
    onQuestionRequest: (event) => questions.push(event),
    onApprovalRequest: (event) => approvals.push(event),
    onInteractionReceipt: receipts,
    onLifecycleEvent: (event) => lifecycle.push(event)
  });
  clients.push(client);
  const internal = client as any;
  internal.ensureStarted = vi.fn(async () => {});
  internal.ensureEventLoop = vi.fn();
  internal.scheduleTurnNoEventWatchdog = vi.fn();
  internal.isSessionIdle = vi.fn(async () => true);
  internal.getSession = vi.fn(async () => ({ id: "session", directory: "/tmp" }));
  internal.request = vi.fn(async () => ({}));
  const event = (type: string, data: unknown) => internal.handleSseFrame(`data: ${JSON.stringify({ type, data })}\n\n`);
  const send = () => client.sendUserMessage({ workspaceId: "default", conversationId: "own-conv", message: "hello" });
  const form = { id: "form", sessionID: "session", title: "Choose", fields: [
    { key: "hidden", type: "string", hidden: true, options: [{ value: "secret", label: "Hidden" }] },
    { key: "choice", type: "string", options: [{ value: "yes", label: "Yes" }] },
    { key: "many", type: "multiselect", options: [{ value: "one", label: "One" }] }
  ] };
  return { client, internal, remember, streams, questions, approvals, lifecycle, receipts, event, send, form };
}

it("unwraps native form.created and maps answers using only the presented fields", async () => {
  const { client, internal, event, form, questions, lifecycle } = fixture();
  event("form.created", { form });
  expect(questions).toEqual([expect.objectContaining({ threadId: "session", prompts: [
    expect.objectContaining({ header: "choice" }), expect.objectContaining({ header: "many", multiple: true })
  ] })]);
  internal.request.mockResolvedValueOnce(form).mockResolvedValueOnce({});
  await expect(client.replyQuestion({ requestId: "form", answers: [["Yes"], ["One", "Custom"]] })).resolves.toBe(true);
  expect(internal.request).toHaveBeenLastCalledWith("/session/session/form/form/reply", {
    method: "POST", json: { answer: { choice: "yes", many: ["one", "Custom"] } },beforeDispatch:expect.any(Function)
  });
  expect(lifecycle.some((entry) => entry.eventType === "backend.opencode.event_invalid")).toBe(false);
});

it("accepts a late form reply only for the submitted native identity and encoded answers",async()=>{
  const f=fixture();
  f.event("form.created",{form:f.form});
  f.internal.request.mockResolvedValueOnce(f.form).mockRejectedValueOnce(new Error("lost response"));
  await expect(f.client.replyQuestion({requestId:"form",answers:[["Yes"],["One","Custom"]]})).rejects.toThrow("lost response");
  // Another pending-list observation must not discard the earlier attempt.
  f.internal.request.mockResolvedValueOnce([f.form]);
  await f.client.listPendingQuestions();
  const native={id:"form",sessionID:"session",answer:{choice:"yes",many:["one","Custom"]}};
  f.event("form.replied",{...native,sessionID:"other"});
  f.event("form.replied",{...native,id:"other"});
  f.event("form.replied",{...native,answer:{choice:"Yes",many:["one","Custom"]}});
  f.event("form.replied",{...native,answer:{choice:"yes",many:["one"]}});
  expect(f.receipts).not.toHaveBeenCalled();
  f.event("form.replied",native);
  f.event("form.replied",native);
  expect(f.receipts).toHaveBeenCalledExactlyOnceWith({kind:"question",status:"resolved",backendKind:"opencode",workspaceId:"default",
    threadId:"session",requestId:"form",answers:[["Yes"],["One","Custom"]]});
});

it("settles only a native cancellation matching an attempted form cancellation",async()=>{
  const f=fixture();
  f.event("form.created",{form:f.form});
  const native={id:"form",sessionID:"session"};
  f.event("form.cancelled",native);
  expect(f.receipts).not.toHaveBeenCalled();
  f.internal.request.mockRejectedValueOnce(new Error("lost response"));
  await expect(f.client.rejectQuestion({requestId:"form"})).rejects.toThrow("lost response");
  f.event("form.cancelled",{...native,sessionID:"other"});
  f.event("form.cancelled",{...native,id:"other"});
  f.event("form.replied",{...native,answer:{choice:"yes"}});
  expect(f.receipts).not.toHaveBeenCalled();
  f.event("form.cancelled",native);
  f.event("form.cancelled",native);
  expect(f.receipts).toHaveBeenCalledExactlyOnceWith({kind:"question",status:"cancelled",backendKind:"opencode",
    workspaceId:"default",threadId:"session",requestId:"form",answers:[]});
});

it("scopes permission.asked to the active OpenCode owner even after a one-time answer", async () => {
  const f = fixture();
  const adapter = createOpencodeBackendAdapter(f.client);
  const owner = { ...await f.send(), workspaceId: "default", backend: "opencode" as const };
  expect(adapter.getTaskDelegationMode?.(owner)).toBe("unverified");
  f.event("session.created", { sessionID: "child", parentID: "session" });
  f.event("permission.asked", { id: "child-prompt", sessionID: "child", action: "bash" });
  expect(adapter.getTaskDelegationMode?.(owner)).toBe("unverified");
  f.event("permission.asked", { id: "root-prompt", sessionID: "session", action: "bash" });
  expect(adapter.getTaskDelegationMode?.(owner)).toBe("native_controlled");
  expect(adapter.getTaskDelegationMode?.({ ...owner, workspaceId: "foreign" })).toBe("unverified");
  expect(adapter.getTaskDelegationMode?.({ ...owner, turnId: "obsolete" })).toBe("unverified");
  await f.client.submitApproval({ requestKey: "opencode:permission:root-prompt", decision: "accept" });
  await f.client.resumeConversation({ workspaceId: "default", conversationId: "own-conv" });
  expect(adapter.getTaskDelegationMode?.(owner)).toBe("native_controlled");
  f.client.clearConversationBinding({ workspaceId: "default", conversationId: "own-conv" });
  expect(adapter.getTaskDelegationMode?.(owner)).toBe("unverified");
});

const allow=(action:string,resource="*",effect="allow")=>({action,resource,effect});
it.each([
  ["the native build defaults",[allow("*"),allow("external_directory","*","ask"),allow("external_directory"),allow("read","*.env","ask")],[],"direct"],
  ["an external directory prompt",[allow("*"),allow("external_directory","*","ask")],[],"unverified"],
  ["a later shell exception",[allow("*"),allow("shell","git push *","ask")],[],"unverified"],
  ["a read-only agent",[allow("*"),allow("edit","*","deny"),allow("edit",".opencode/plan/*")],[],"unverified"],
  ["a session restriction",[allow("*")],[allow("shell","*","deny")],"unverified"],
  ["no matching agent",null,[],"unverified"]
] as const)("takes delegation from the permissions OpenCode resolved for %s",async(_label,agent,session,expected)=>{
  const f=fixture();
  const request=f.internal.request.getMockImplementation();
  const native=vi.fn(async(pathname:string,input:unknown)=>{
    if(pathname==="/session/session"&&(input as {method:string}).method==="GET")return {id:"session",agent:"build",permissions:session};
    if(pathname==="/agent")return agent?[{id:"build",permissions:agent}]:[{id:"other",permissions:[allow("*")]}];
    return request?.(pathname,input)??{};
  });
  f.internal.request=native as never;
  const adapter=createOpencodeBackendAdapter(f.client);
  const owner={...await f.send(),workspaceId:"default",backend:"opencode" as const};
  await vi.waitFor(()=>expect(native).toHaveBeenCalledWith("/agent",expect.objectContaining({method:"GET",directory:expect.any(String)})));
  await new Promise(resolve=>setImmediate(resolve));
  expect(adapter.getTaskDelegationMode?.(owner)).toBe(expected);
  f.event("permission.asked",{id:"prompt",sessionID:"session",action:"shell"});
  expect(adapter.getTaskDelegationMode?.(owner)).toBe("native_controlled");
});

it.each(["accept","decline"] as const)("accepts an exact late permission receipt for %s, not a conflicting decision",async(decision)=>{
  const f=fixture();
  const first=await f.send();
  f.event("permission.asked",{id:"permission",sessionID:"session",action:"bash"});
  f.internal.request.mockRejectedValueOnce(new Error("lost response"));
  await expect(f.client.submitApproval({requestKey:"opencode:permission:permission",decision})).rejects.toThrow("lost response");
  const native={requestID:"permission",sessionID:"session",reply:decision==="accept"?"once":"reject"};
  f.event("permission.replied",{...native,sessionID:"other"});
  f.event("permission.replied",{...native,requestID:"other"});
  f.event("permission.replied",{...native,reply:decision==="accept"?"always":"once"});
  expect(f.receipts).not.toHaveBeenCalled();
  f.event("permission.replied",native);
  f.event("permission.replied",native);
  expect(f.receipts).toHaveBeenCalledExactlyOnceWith({kind:"approval",backendKind:"opencode",workspaceId:"default",
    threadId:"session",turnId:first.turnId,requestId:"opencode:permission:permission",decision});
});

it("does not acknowledge a native answer without a matching dispatched attempt",()=>{
  const f=fixture();
  f.event("form.created",{form:f.form});
  f.event("form.replied",{id:"form",sessionID:"session",answer:{choice:"yes"}});
  f.event("permission.asked",{id:"permission",sessionID:"session",action:"bash"});
  f.event("permission.replied",{requestID:"permission",sessionID:"session",reply:"once"});
  expect(f.receipts).not.toHaveBeenCalled();
});

it.each(["getSession", "isSessionIdle"])("cancels an existing-session send reset during %s", async (boundary) => {
  const { client, internal, remember, send } = fixture();
  let release!: (value: unknown) => void;
  const blocked = new Promise((resolve) => { release = resolve; });
  internal[boundary] = vi.fn(() => blocked);
  const sending = send();
  const rejected = expect(sending).rejects.toMatchObject({ name: "BackendMessageNotSentError" });
  await vi.waitFor(() => expect(internal[boundary]).toHaveBeenCalledOnce());
  client.clearConversationBinding({ workspaceId: "default", conversationId: "own-conv" });
  release(boundary === "getSession" ? { id: "session", directory: "/tmp/changed" } : false);
  await rejected;
  expect(remember).not.toHaveBeenCalled();
  expect(internal.request).not.toHaveBeenCalled();
  expect(internal.sessionState.size).toBe(0);
});

it("routes a human-bound fork to itself, including a late created event", async () => {
  const f = fixture();
  f.internal.sessionState.set("parent", { workspaceId: "default", conversationId: "parent-conv", activeTurnId: null, directory: "/tmp" });
  const created = { sessionID: "session", parentID: "parent", location: { directory: "/tmp" } };
  f.event("session.created", created);
  await f.send();
  for (const late of [false, true]) {
    if (late) f.event("session.created", created);
    f.event("form.created", { form: f.form });
    f.event("permission.asked", { id: `permission-${late}`, sessionID: "session", action: "bash", metadata: { command: "pwd" } });
    f.event("session.text.ended", { sessionID: "session", assistantMessageID: `answer-${late}`, text: "fork answer" });
    f.internal.dispatchPendingBuffers("session");
  }
  expect(f.questions.map((q) => q.threadId)).toEqual(["session", "session"]);
  expect(f.approvals.map((q) => q.threadId)).toEqual(["session", "session"]);
  expect(f.streams.map((entry) => JSON.parse(entry.payloadJson).thread_id)).toEqual(["session", "session"]);
});

it("keeps agent-created child text, questions and permissions routed to its parent", () => {
  const f = fixture();
  f.internal.sessionState.set("parent", { workspaceId: "default", conversationId: "parent-conv", activeTurnId: "parent-turn", directory: "/tmp" });
  f.event("session.created", { sessionID: "session", parentID: "parent" });
  f.event("form.created", { form: f.form });
  f.event("permission.asked", { id: "permission", sessionID: "session", action: "bash" });
  f.event("session.text.ended", { sessionID: "session", assistantMessageID: "answer", text: "child answer" });
  f.internal.dispatchPendingBuffers("session");
  expect(f.questions[0]?.threadId).toBe("parent");
  expect(f.approvals[0]?.threadId).toBe("parent");
  expect(JSON.parse(f.streams[0]!.payloadJson).thread_id).toBe("parent");
});

it("sends a human fork's first prompt while its parent is busy and preserves its own active turn", async () => {
  const f = fixture();
  f.internal.sessionState.set("parent", { workspaceId: "default", conversationId: "parent-conv", activeTurnId: "parent-turn", directory: "/tmp" });
  const created = { sessionID: "session", parentID: "parent", location: { directory: "/tmp" } };
  f.event("session.created", created);
  // Exercise the real idle check: only the parent is running natively.
  delete f.internal.isSessionIdle;
  f.internal.request.mockImplementation(async (url: string) => {
    if (url === "/session/active") {
      f.event("session.created", created);
      return { parent: { type: "running" } };
    }
    return {};
  });
  const first = await f.send();
  expect(f.internal.request).toHaveBeenCalledWith("/session/session/prompt", expect.objectContaining({ json: {
    id: `msg_${first.turnId.replace(/-/g, "")}`, text: "hello"
  } }));
  f.event("session.created", created);
  expect(f.internal.sessionState.get("session").activeTurnId).toBe(first.turnId);
  await expect(f.send()).rejects.toMatchObject({name:"BackendTurnConflictError",reason:"busy"});
  expect(f.internal.request.mock.calls.filter(([url]: [string]) => url === "/session/session/prompt")).toHaveLength(1);
  expect(f.internal.sessionState.get("parent").activeTurnId).toBe("parent-turn");
});

it("flushes fatal partial text under the old turn before the next admitted send", async () => {
  const f = fixture();
  const first = await f.send();
  await expect(f.send()).rejects.toMatchObject({reason:"busy"});
  f.event("session.text.delta", { sessionID: "session", assistantMessageID: "partial", delta: "partial answer" });
  f.event("session.tool.success", { sessionID: "session", assistantMessageID: "partial", id: "old-tool", content: [{ type: "file", uri: "file:///tmp/old.txt" }] });
  f.event("session.execution.failed", { sessionID: "session", error: { message: "free usage exceeded" } });
  const live = f.streams.find(event => event.method === "item/updated")!;
  expect(JSON.parse(live.payloadJson)).toMatchObject({turnId:first.turnId,item:{id:"partial",text:"partial answer"}});
  const partial = JSON.parse(f.streams.find(event => event.method === "item/completed")!.payloadJson);
  expect(partial).toMatchObject({ turnId: first.turnId, item: { text: "partial answer", phase:"partial",mediaUrls: ["file:///tmp/old.txt"] } });
  expect(f.internal.sessionState.get("session").activeTurnId).toBeNull();
  expect(f.internal.request.mock.calls.filter(([url]: [string]) => url.endsWith("/prompt"))).toHaveLength(1);
  const second = await f.send();
  f.internal.request.mockResolvedValue({ data: [], cursor: { previous: null, next: null } });
  f.event("session.tool.failed", { sessionID: "session", assistantMessageID: "partial", id: "late-old-tool" });
  expect(f.lifecycle.filter(event => event.eventType === "backend.opencode.work_item").map(event => JSON.parse(event.payloadJson).turnId)).toEqual([first.turnId]);
  f.event("session.text.ended", { sessionID: "session", assistantMessageID: "next", text: "next answer" });
  f.event("session.tool.success", { sessionID: "session", assistantMessageID: "next", id: "next-tool", content: [{ type: "file", uri: "file:///tmp/next.txt" }] });
  f.event("session.execution.succeeded", { sessionID: "session" });
  await vi.waitFor(() => expect(f.internal.completingIdleSessions.size).toBe(0));
  const output = f.streams.filter(entry=>entry.method==="item/completed").map((entry) => JSON.parse(entry.payloadJson));
  expect(output.filter((entry) => entry.item.id === "partial")).toEqual([partial]);
  expect(output.filter((entry) => entry.turnId === second.turnId)).toEqual([
    expect.objectContaining({ item: expect.objectContaining({ text: "next answer", mediaUrls: ["file:///tmp/next.txt"] }) })
  ]);
});

it.each(["success", "failed"])("delivers text and native tool.%s file together before HTTP recovery", async (result) => {
  const f = fixture();
  await f.send();
  let finishRecovery!: (value: unknown) => void;
  f.internal.request.mockImplementation(() => new Promise((resolve) => { finishRecovery = resolve; }));
  f.event("session.text.ended", { sessionID: "session", assistantMessageID: "answer", text: "attached" });
  f.event(`session.tool.${result}`, { sessionID: "session", assistantMessageID: "answer", id: "tool", content: [{ type: "file", uri: "file:///tmp/report.txt" }] });
  expect(f.lifecycle.filter(event => event.eventType === "backend.opencode.work_item").map(event => JSON.parse(event.payloadJson))).toEqual([
    expect.objectContaining({threadId:"session",turnId:expect.any(String),item:{id:JSON.stringify(["session","answer","tool"]),kind:"tool",status:result === "success" ? "completed" : "failed",preview:{}}})
  ]);
  expect(f.lifecycle.filter(event => event.eventType === "backend.opencode.work_item")[0]?.payloadJson).not.toContain("report.txt");
  f.event("session.execution.succeeded", { sessionID: "session" });
  expect(f.streams).toHaveLength(1);
  expect(JSON.parse(f.streams[0]!.payloadJson).item).toMatchObject({ text: "attached", mediaUrls: ["file:///tmp/report.txt"] });
  await vi.waitFor(() => expect(finishRecovery).toBeTypeOf("function"));
  finishRecovery({ data: [], cursor: { previous: null, next: null } });
  await vi.waitFor(() => expect(f.internal.completingIdleSessions.size).toBe(0));
  expect(f.streams).toHaveLength(1);
});

it("preserves the V2 tool name and parsed input across a terminal result without copying unknown arguments", async () => {
  const f = fixture();
  await f.send();
  const identity = {sessionID:"session",assistantMessageID:"answer",id:"call"};
  f.event("session.tool.input.started",{...identity,name:"shell"});
  f.event("session.tool.called",{...identity,input:{command:"git status --short",unknown:"PRIVATE_IGNORED"}});
  f.event("session.tool.success",{...identity,content:[{type:"text",text:"M src/index.ts"}],metadata:{exit:0}});
  f.event("session.tool.called",{...identity,input:{command:"different"}});
  const events = f.lifecycle.filter(event=>event.eventType==="backend.opencode.work_item").map(event=>JSON.parse(event.payloadJson).item);
  expect(events).toEqual([
    {id:JSON.stringify(["session","answer","call"]),kind:"tool",status:"in_progress",preview:{name:"shell",target:"git status --short"}},
    {id:JSON.stringify(["session","answer","call"]),kind:"tool",status:"completed",preview:{name:"shell",target:"git status --short",result:"Exit code: 0\nM src/index.ts"}}
  ]);
});
