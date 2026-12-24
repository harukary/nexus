import { afterEach, describe, expect, it, vi } from "vitest";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

describe("task routes", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function authed(method: "GET" | "POST" | "PUT" | "DELETE", ctx: TestAppContext, url: string, payload?: unknown) {
    return ctx.app.inject({
      method,
      url,
      headers: { authorization: "Bearer test-token" },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {})
    });
  }

  describe("POST /api/tasks (safe failure paths only)", () => {

    it("returns 400 when body is invalid (missing command)", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const response = await authed("POST", ctx, "/api/tasks", {
        conversationId: "dm:1"
      });
      expect(response.statusCode).toBe(400);
    });

    it("returns 400 task_cwd_not_found when cwd does not exist", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const response = await authed("POST", ctx, "/api/tasks", {
        command: ["echo", "hi"],
        conversationId: "dm:1",
        cwd: "/nonexistent/path/xyz/does-not-exist"
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: "task_cwd_not_found" });
    });

    it("reserves a caller-owned task before spawn, replays the retained ID, and uses the Thread target",async()=>{
      const ctx=createTestApp();contexts.push(ctx);
      const cwd=fs.realpathSync.native(ctx.env.CODEX_WORKSPACE_PATH);
      ctx.store.createProject({workspaceId:"default",id:"task-project",name:"Task project",primaryRoot:cwd});
      const thread=await authed("POST",ctx,"/api/conversations",{projectId:"task-project"});
      expect(thread.statusCode,thread.body).toBe(201);
      const conversationId=thread.json().conversationId,clientRequestId=randomUUID();
      const marker=path.join(cwd,"task-once.txt");
      const input={conversationId,clientRequestId,noGoal:true,command:[process.execPath,"-e","require('node:fs').appendFileSync('task-once.txt','x')"]};
      const [first,second]=await Promise.all([authed("POST",ctx,"/api/tasks",input),authed("POST",ctx,"/api/tasks",input)]);
      expect(first.statusCode,first.body).toBe(202);
      expect(second.statusCode,second.body).toBe(202);
      expect(first.json().taskId).toBe(clientRequestId);
      expect(second.json().taskId).toBe(clientRequestId);
      expect(ctx.store.getTask(clientRequestId)?.cwd).toBe(cwd);
      await vi.waitFor(async()=>expect((await authed("GET",ctx,"/api/tasks/"+clientRequestId)).json().task.status).toBe("succeeded"),{timeout:10000});
      expect(fs.readFileSync(marker,"utf8")).toBe("x");
      expect((await authed("POST",ctx,"/api/tasks",input)).json().taskId).toBe(clientRequestId);
      expect((await authed("POST",ctx,"/api/tasks",{...input,command:["false"]})).statusCode).toBe(409);
      expect((await authed("GET",ctx,"/api/system/activity/tasks?status=succeeded")).json().tasks).toMatchObject([{id:clientRequestId}]);
      expect((await authed("GET",ctx,"/api/system/activity/tasks?status=running")).json().tasks).toEqual([]);
      expect((await authed("POST",ctx,"/api/tasks",{...input,clientRequestId:randomUUID(),conversationId:"dm:1"})).json().error).toBe("task_cwd_required");
    },15000);

    it("publishes an atomic result and reaches a terminal state", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const created = await authed("POST", ctx, "/api/tasks", {
        command: [process.execPath, "-e", "process.exit(0)"],
        conversationId: "dm:1",
        noGoal: true
      });
      expect(created.statusCode).toBe(202);
      const taskId = created.json().taskId as string;

      await vi.waitFor(async () => {
        const response = await authed("GET", ctx, `/api/tasks/${taskId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          task: {
            status: "succeeded",
            exitCode: 0,
            commandDisplay: `${process.execPath} -e 'process.exit(0)'`
          }
        });
      }, { timeout: 5_000, interval: 50 });
    }, 7_000);
  });

  it("admits a new agent Task only for an observed direct native turn and preserves exact receipts",async()=>{
    const ctx=createTestApp();contexts.push(ctx);
    const ws="default",conversationId="dm:1",cwd=fs.realpathSync.native(ctx.env.CODEX_WORKSPACE_PATH);
    let mode:"direct"|"native_controlled"|"unverified"="unverified";
    ctx.appServerClient.getTaskDelegationMode=({threadId,turnId})=>threadId==="native"&&turnId==="current"?mode:"unverified";
    const repo=ctx.store.conversations;
    repo.ensure(ws,conversationId);
    const identity={workspaceId:ws,conversationId,actorId:"user",requestId:"input"};
    repo.reserveSend({...identity,requestHash:"fixture"});
    repo.acceptedSend({...identity,origin:"human",inputKey:"input",text:"fixture",backendKind:"codex",backendSessionId:"native",turnId:"current",mode:"start"});
    const input={conversationId,clientRequestId:randomUUID(),noGoal:true,cwd,command:[process.execPath,"-e","console.log('fixture')"]};
    const create=(body:typeof input)=>authed("POST",ctx,"/api/tasks/agent",body);
    for(const restricted of ["unverified","native_controlled"] as const){
      mode=restricted;
      const response=await create(input);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({error:"task_delegation_unavailable",mode:restricted});
      expect(ctx.store.getTask(input.clientRequestId)).toBeNull();
    }
    mode="direct";
    const response=await create(input);
    expect(response.statusCode,response.body).toBe(202);
    mode="native_controlled";
    expect((await create(input)).json().taskId).toBe(input.clientRequestId);
    expect((await create({...input,command:["false"]})).statusCode).toBe(409);
    mode="direct";
    ctx.store.addPendingApproval({requestKey:"native-approval",workspaceId:ws,backendKind:"codex",threadId:"native",turnId:"current",method:"command",payloadJson:"{}"});
    const next={...input,clientRequestId:randomUUID()};
    expect((await create(next)).statusCode).toBe(403);
    ctx.store.resolveApproval("native-approval","declined");
    expect((await create(next)).statusCode).toBe(403);
    expect(ctx.store.getTask(next.clientRequestId)).toBeNull();
    await vi.waitFor(async()=>expect((await authed("GET",ctx,"/api/tasks/"+input.clientRequestId)).json().task.status).toBe("succeeded"),{timeout:10000});
  },15000);

  describe("GET /api/tasks/:taskId", () => {
    it("returns 404 task_not_found for unknown taskId", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const response = await authed(
        "GET",
        ctx,
        "/api/tasks/00000000-0000-0000-0000-000000000000"
      );
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "task_not_found" });
    });
  });

  describe("GET /api/tasks/:taskId/logs", () => {
    it("returns 404 for unknown taskId", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const response = await authed(
        "GET",
        ctx,
        "/api/tasks/00000000-0000-0000-0000-000000000000/logs"
      );
      expect(response.statusCode).toBe(404);
    });
  });
});
