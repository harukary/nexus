import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentBackendPort } from "../../../src/backends/port.js";
import type { TaskDelegationMode } from "../../../src/backends/contract.js";
import { taskDelegationMode } from "../../../src/runtime/task-delegation.js";
import type { TaskLauncher } from "../../../src/runtime/task-launcher.js";
import type { TaskExecutionService } from "../../../src/runtime/task-execution.js";
import { registerTaskRoutes } from "../../../src/server/http/routes/task-routes.js";
import { SqliteStore } from "../../../src/storage/sqlite.js";
import { applyTestMigrations } from "../../helpers/migrations.js";

vi.mock("../../../src/server/http/device-auth.js", () => ({actorIdFromRequest: () => "synthetic-authorized-actor"}));
const noIO = () => { throw new Error("Unexpected external operation in Task authority fixture"); };
beforeAll(() => vi.stubGlobal("fetch", noIO));
afterAll(() => vi.unstubAllGlobals());

const ws = "default", conversationId = "fixture-conversation";
const nativeThread = "fixture-native-thread", nativeTurn = "fixture-native-turn";
const requestId = "e116abf1-712d-436c-bcec-e7c3ddacdc2c";
const body = {clientRequestId:requestId,conversationId,command:["synthetic-non-executable"],noGoal:true};
type Reply = {code: (status: number) => Reply; send: (body: unknown) => unknown};
type Handler = (request: {body: typeof body}, reply: Reply) => Promise<unknown>;

function fixture(observed: TaskDelegationMode, stage:"running"|"approval-pending"|"terminal" = "running") {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),"nexus-task-admission-"));
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  store.conversations.ensure(ws,conversationId);
  const input={workspaceId:ws,conversationId,actorId:"fixture-native-actor",requestId:"fixture-native-request"};
  store.conversations.reserveSend({...input,requestHash:"fixture"});
  store.conversations.acceptedSend({...input,origin:"human",inputKey:input.requestId,text:"fixture",
    backendKind:"codex",backendSessionId:nativeThread,turnId:nativeTurn,mode:"start"});
  if(stage==="approval-pending"){
    store.addPendingApproval({requestKey:"fixture-approval",workspaceId:ws,backendKind:"codex",threadId:nativeThread,turnId:nativeTurn,method:"command",payloadJson:"{}"});
  }else if(stage==="terminal"){
    store.conversations.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:nativeThread,turnId:nativeTurn,status:"completed"});
  }

  const provider = vi.fn(() => observed);
  const agent = {getTaskDelegationMode:provider} as unknown as AgentBackendPort;
  const agentTaskMode = vi.fn((id:string) => taskDelegationMode(store,agent,id,true));
  const launch = vi.fn<TaskLauncher>(async (input) => {
    expect(input.request?.id).toBe(requestId);
    expect(input.request?.hash).toMatch(/^[\da-f]{64}$/);
    store.createTask({
      id:requestId,workspaceId:ws,conversationId,command:body.command,commandDisplay:"fixture",
      cwd,attachToGoal:false,requestHash:input.request!.hash,
      status:"queued",logPath:"synthetic-log",resultPath:"synthetic-result"
    });
    return {statusCode:202,body:{taskId:requestId,conversationId,status:"queued",logPath:"synthetic-log"}};
  });
  const resolveThreadCwd = vi.fn(() => cwd);
  const routes = new Map<string,Handler>();
  registerTaskRoutes({post:(name:string,handler:Handler)=>{routes.set(name,handler);},get:()=>{}} as unknown as FastifyInstance,{
    store,repoRoot:cwd,agentTaskMode,resolveThreadCwd,launchTask:launch,reconcileTask:async()=>noIO(),taskExecution:{} as TaskExecutionService
  });
  const submit = async () => {
    let status:number|undefined,payload:unknown;
    const reply:Reply={code(code){status=code;return reply;},send(value){payload=value;return value;}};
    await routes.get("/api/tasks/agent")!({body},reply);
    return {status,payload};
  };
  const close=()=>{store.close();fs.rmSync(cwd,{recursive:true,force:true});};
  return {store,provider,agentTaskMode,launch,resolveThreadCwd,submit,close};
}

describe("Task native authorization distinct from Goal admission",()=>{
  it("reads the exact canonical current turn, accepts ordinary authorized work once, and returns its retained receipt",async()=>{
    const f=fixture("direct");
    try {
      const receipt=await f.submit();
      expect(receipt).toMatchObject({status:202,payload:{taskId:requestId,status:"queued"}});
      expect(f.provider).toHaveBeenCalledExactlyOnceWith({workspaceId:ws,backend:"codex",threadId:nativeThread,turnId:nativeTurn});
      expect(await f.submit()).toEqual(receipt);
      expect(f.launch).toHaveBeenCalledOnce();
      expect(f.agentTaskMode).toHaveBeenCalledOnce();
      expect(f.store.listTasksByStatus({workspaceId:ws}).map(x=>x.id)).toEqual([requestId]);
    } finally {f.close();}
  });

  it.each([
    ["native-controlled owner","native_controlled","running","native_controlled",1],
    ["unverified effective policy","unverified","running","unverified",1],
    ["unresolved current approval","direct","approval-pending","native_controlled",0],
    ["completed native turn","direct","terminal","unverified",0]
  ] as const)("does not reserve a new Task for %s",async(_label,observed,stage,mode,providerCalls)=>{
    const f=fixture(observed,stage);
    try{
      expect(await f.submit()).toEqual({status:403,payload:{error:"task_delegation_unavailable",mode,message:expect.stringContaining("No Task was created")}});
      expect(f.provider).toHaveBeenCalledTimes(providerCalls);
      expect(f.resolveThreadCwd).not.toHaveBeenCalled();
      expect(f.launch).not.toHaveBeenCalled();
      expect(f.store.listTasksByStatus({workspaceId:ws})).toEqual([]);
    } finally{f.close();}
  });
});
