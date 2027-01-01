import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {createCodexBackendAdapter} from "../../src/backends/adapters/codex.js";
import {StdioAppServerClient} from "../../src/backends/appserver/client.js";
import {CompositeBackendClient} from "../../src/backends/composite.js";
import {ConversationEventProjector} from "../../src/conversations/events.js";
import {APP_WORKSPACE_ID as workspaceId} from "../../src/config/workspace.js";
import {createTestApp} from "../helpers/createTestApp.js";

it.each(["direct","controlled"] as const)(
  "#120: follows %s stdio policy for a Goal-owned Task without a live provider",
  async mode=>{
    const ctx=createTestApp();
    const cwd=fs.realpathSync.native(ctx.env.CODEX_WORKSPACE_PATH);
    const projector=new ConversationEventProjector(ctx.store,workspaceId,cwd);
    const client=new StdioAppServerClient({
      command:process.execPath,args:[path.resolve("tests/fixtures/goal-task-native-stdio.mjs"),mode],
      cwd,env:{HOME:ctx.env.NEXUS_HOME,PATH:"/usr/bin:/bin"},
      onStreamEvent:event=>projector.onBackendEvent({...event,backend:"codex"})
    });
    const native=createCodexBackendAdapter(client);
    const send=vi.spyOn(native,"sendUserMessage");
    const backend=new CompositeBackendClient({defaultBackend:"codex",backendSessionStore:ctx.store,backends:{codex:native}});
    // Route closures retain this existing stub reference; keep actual policy,
    // scope selection and transport methods on the installed composite.
    const boundMethods={
      sendUserMessage:backend.sendUserMessage.bind(backend),resumeConversation:backend.resumeConversation.bind(backend),
      getThreadRunState:backend.getThreadRunState.bind(backend),getTaskDelegationMode:backend.getTaskDelegationMode.bind(backend),
      getActiveTurn:backend.getActiveTurn.bind(backend),readAccountRateLimits:backend.readAccountRateLimits.bind(backend),
      listModels:async()=>({data:[],hasMore:false,nextCursor:null})
    };
    Object.assign(ctx.appServerClient,boundMethods);
    const post=(url:string,payload:Record<string,unknown>)=>ctx.app.inject({
      method:"POST",url,headers:{authorization:"Bearer test-token"},payload
    });
    const marker=path.join(cwd,"launch-count");
    const release=path.join(cwd,"release-task");
    try{
      ctx.store.createProject({workspaceId,id:"stdio-project",name:"stdio fixture",primaryRoot:cwd});
      const created=await post("/api/conversations",{projectId:"stdio-project"});
      expect(created.statusCode,created.body).toBe(201);
      const conversationId=created.json().conversationId as string;
      const goal=()=>ctx.store.getCurrentNexusGoal({workspaceId,conversationId})!;
      const start=await post("/api/goals/current",{action:"start",conversationId,objective:"Run the harmless local fixture."});
      expect(start.statusCode,start.body).toBe(200);
      expect(start.json().message).toContain("continuation: started");
      expect(send).toHaveBeenCalledTimes(1);
      const turn=ctx.store.conversations.currentExecutionTurn(workspaceId,conversationId)!;
      expect(turn).toMatchObject({backendKind:"codex",status:"running",turnId:"fixture-turn-1"});
      const currentPolicy=()=>client.getTaskDelegationMode({threadId:turn.backendSessionId,turnId:turn.turnId});
      expect(currentPolicy()).toBe(mode==="direct"?"direct":"native_controlled");
      expect(ctx.store.listNexusGoalTaskAttachments({goalId:goal().id,limit:10})).toEqual([]);

      const taskRequest={
        clientRequestId:randomUUID(),conversationId,command:[process.execPath,"-e",
          "const fs=require('node:fs'); const deadline=Date.now()+5000; const p=setInterval(()=>{if(fs.existsSync('release-task')){clearInterval(p);fs.appendFileSync('launch-count','x')}else if(Date.now()>deadline){clearInterval(p);process.exitCode=2}},20)"]
      };
      const submit=(body:Record<string,unknown>)=>post("/api/tasks/agent",body);
      if(mode==="controlled"){
        const denied=await submit({...taskRequest,taskDelegationMode:"direct",approved:true});
        expect(denied.statusCode,denied.body).toBe(403);
        expect(denied.json()).toMatchObject({error:"task_delegation_unavailable",mode:"native_controlled"});
        expect(ctx.store.getTask(taskRequest.clientRequestId)).toBeNull();
        expect(ctx.store.listNexusGoalTaskAttachments({goalId:goal().id,limit:10})).toEqual([]);
        expect(goal().status).toBe("active");
        expect(fs.existsSync(marker)).toBe(false);
        return;
      }

      const nested={...taskRequest,parentTaskId:randomUUID(),clientRequestId:randomUUID()};
      const nestedDenied=await submit(nested);
      expect(nestedDenied.statusCode,nestedDenied.body).toBe(403);
      expect(nestedDenied.json()).toMatchObject({error:"task_delegation_unavailable",mode:"unverified"});
      expect(ctx.store.getTask(nested.clientRequestId)).toBeNull();

      const accepted=await submit(taskRequest);
      expect(accepted.statusCode,accepted.body).toBe(202);
      const taskId=accepted.json().taskId as string;
      expect(taskId).toBe(taskRequest.clientRequestId);
      expect(goal().status).toBe("waiting");
      expect(ctx.store.listNexusGoalTaskAttachments({goalId:goal().id,limit:10})).toMatchObject([{taskId}]);
      const replay=await submit(taskRequest);
      expect(replay.statusCode,replay.body).toBe(202);
      expect(replay.json().taskId).toBe(taskId);

      // Only the local fixture emits a native terminal notification; both
      // the adapter's active-turn cache and SQLite project the same event.
      fs.writeFileSync(path.join(cwd,"native-complete"),"done");
      await vi.waitFor(()=>expect(ctx.store.conversations.currentExecutionTurn(workspaceId,conversationId)?.status).toBe("completed"));
      const closed={...taskRequest,clientRequestId:randomUUID()};
      const closedDenied=await submit(closed);
      expect(closedDenied.statusCode,closedDenied.body).toBe(403);
      expect(closedDenied.json()).toMatchObject({error:"task_delegation_unavailable",mode:"unverified"});
      expect(ctx.store.getTask(closed.clientRequestId)).toBeNull();
      const afterClose=await submit(taskRequest);
      expect(afterClose.statusCode,afterClose.body).toBe(202);
      expect(afterClose.json().taskId).toBe(taskId);

      fs.writeFileSync(release,"go");
      await vi.waitFor(()=>{
        expect(ctx.store.getTask(taskId)).toMatchObject({status:"succeeded",exitCode:0});
        const delivered=ctx.store.getNexusGoalTaskAttachment(taskId)?.resumeSentAt;
        expect(delivered).toEqual(expect.any(String));
        expect(delivered).not.toMatch(/^sending:/);
        expect(ctx.store.conversations.getSendRequest({
          workspaceId,conversationId,actorId:"legacy:goal",
          requestId:`goal:${goal().id}:${goal().generation}:task:${taskId}`
        })).toMatchObject({status:"accepted",turnId:"fixture-turn-2"});
        expect(send).toHaveBeenCalledTimes(2);
      },{timeout:9000});
      expect(send.mock.calls[1]?.[0].message).toContain("[nexus goal task finished]");
      expect(send.mock.calls[1]?.[0].message).toContain("references/goals.md of the nexus-ops Skill");
      expect(send.mock.calls[1]?.[0].message).toContain("task_id: "+taskId);
      expect(ctx.store.conversations.currentExecutionTurn(workspaceId,conversationId)?.turnId).toBe("fixture-turn-2");
      expect(goal()).toMatchObject({status:"active",idleContinuationCount:0});
      expect(fs.readFileSync(marker,"utf8")).toBe("x");
    }finally{
      fs.writeFileSync(release,"go");
      try{await ctx.close();}finally{await client.close();}
    }
  },15000
);
