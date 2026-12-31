import { expect, it, vi } from "vitest";
import type { AgentBackendPort } from "../../src/backends/port.js";
import type { AccountRateLimitsResponse } from "../../src/backends/contract.js";
import { ConversationService } from "../../src/conversations/service.js";
import { createGoalContinuation } from "../../src/goals/continuation.js";
import { createTaskNotifier } from "../../src/runtime/task-reconciler.js";
import { createTestStore } from "../helpers/createTestStore.js";

const ws="default";
function fixture() {
  const store=createTestStore(), repo=store.conversations;
  const quota=():AccountRateLimitsResponse=>({rateLimits:{limitId:"codex",primary:{
    usedPercent:20,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+18000
  },secondary:null},rateLimitsByLimitId:null});
  const readUsage=vi.fn(async()=>quota());
  const agent:AgentBackendPort={
    sendUserMessage:async()=>{throw Error("unexpected native call");},
    resumeConversation:async()=>{throw Error("unexpected native resume");},
    waitUntilThreadIdle:async()=>{},submitApproval:async()=>{},
    listModels:async()=>({data:[],hasMore:false,nextCursor:null}),close:async()=>{},
    readAccountRateLimits:readUsage
  };
  let seq=0;
  const forward=vi.fn(async()=>({threadId:"native-"+ ++seq,turnId:"turn-"+seq,mode:"start" as const,backend:"codex" as const}));
  const service=new ConversationService({store,workspaceId:ws,forward});
  const logs=vi.fn();
  const g=createGoalContinuation({store,agent,nexusHome: "", antigravityCommand:"unused",resolveBackendForConversation:()=>"codex",
    getExistingBackendSessionForConversation:()=>null,hasCompleteBackendSessionBinding:()=>true,
    isRecoverableBackendSessionError:()=>false,resolveSessionSendOverrides:()=>undefined,
    resolveEffectiveTurnExecution:async()=>({model:null}),sendRuntimeInput:service.sendRuntimeInput.bind(service),logSystemEvent:logs});
  function goal(id:string,request=true){
    repo.ensure(ws,id);
    const item=store.createNexusGoal({id,workspaceId:ws,conversationId:id,objective:"fixture",createdBy:"user"});
    return request?store.markNexusGoalContinuationRequested({id,reason:"goal_resumed"})!:item;
  }
  function unknown(id:string) {
    const input={workspaceId:ws,conversationId:id,actorId:"user",requestId:"previous"};
    repo.reserveSend({...input,requestHash:"hash"});
    repo.acceptedSend({...input,origin:"human",inputKey:"previous",text:"previous",backendKind:"codex",backendSessionId:"old-"+id,turnId:"old-turn",mode:"start"});
    const turn={workspaceId:ws,backendKind:"codex" as const,backendSessionId:"old-"+id,turnId:"old-turn"};
    repo.markTurn({...turn,status:"unknown"});
    return ()=>repo.markTurn({...turn,status:"completed"});
  }
  function task(id:string,conversationId:string){
    store.createTask({id,workspaceId:ws,conversationId,command:["true"],commandDisplay:"true",cwd:process.cwd(),logPath:"unused",resultPath:"unused"});
    store.attachTaskToCurrentNexusGoal({workspaceId:ws,conversationId,taskId:id});
    store.markTaskFinished({id,status:"succeeded",exitCode:0});
    return store.getTask(id)!;
  }
  function accepted(conversationId:string,requestId:string) {
    const identity={workspaceId:ws,conversationId,actorId:"legacy:goal",requestId};
    repo.reserveSend({...identity,requestHash:"hash"});
    repo.acceptedSend({...identity,origin:"goal",inputKey:requestId,text:"already accepted",backendKind:"codex",
      backendSessionId:"accepted-"+conversationId,turnId:"accepted-turn",mode:"start"});
  }
  return {store,repo,goal,task,unknown,accepted,g,readUsage,forward,logs,service,agent};
}

// A poll can hold a snapshot for this goal while another worker processes it.
// Its accepted receipt belongs to the captured request, not the next one.
it.each(["turn_completed", "goal_resumed"] as const)(
  "does not settle a newer %s request from a stale accepted snapshot", async (replacement) => {
    const f = fixture();
    try {
      const original = f.goal("replace");
      const captured = f.store.listNexusGoalsWithPendingContinuation()[0]!;
      expect(captured.continuationRequestId).toBe(original.continuationRequestId);
      await f.g.sendPendingGoalContinuation(original);
      expect(f.forward).toHaveBeenCalledTimes(1);
      completeCurrent(f, original.id);
      if (replacement === "goal_resumed") {
        f.store.markNexusGoalContinuationRequested({ id: original.id, reason: replacement });
      }
      const current = f.store.getNexusGoalById(original.id)!;
      expect(current.continuationRequestId).not.toBe(captured.continuationRequestId);
      expect(current.continuationReason).toBe(replacement);
      expect(current.continuationSentAt).toBeUndefined();

      const stale = await f.g.sendPendingGoalContinuation(captured);
      expect(stale).toBeNull();
      expect(f.forward).toHaveBeenCalledTimes(1);
      expect(f.store.getNexusGoalById(original.id)?.continuationSentAt).toBeUndefined();
      expect(f.store.listNexusGoalsWithPendingContinuation().map(x=>x.continuationRequestId))
        .toEqual([current.continuationRequestId]);
      await f.g.retryPendingGoalContinuations();
      await f.g.retryPendingGoalContinuations();
      expect(f.forward).toHaveBeenCalledTimes(2);
      expect(f.store.getNexusGoalById(original.id)?.continuationRequestId).toBe(current.continuationRequestId);
      expect(f.store.getNexusGoalById(original.id)?.continuationSentAt).toBeDefined();
      expect(f.store.listNexusGoalsWithPendingContinuation()).toEqual([]);
      expect(f.store.getNexusGoalById(original.id)?.idleContinuationCount)
        .toBe(replacement === "turn_completed" ? 1 : 0);
    } finally { f.store.close(); }
  }
);

function completeCurrent(f:ReturnType<typeof fixture>,id:string){
  const turn=f.repo.currentExecutionTurn(ws,id)!;
  const terminal={workspaceId:ws,backendKind:turn.backendKind,backendSessionId:turn.backendSessionId,turnId:turn.turnId,status:"completed" as const};
  f.repo.markTurn(terminal);
  const request=f.store.getNexusGoalById(id)?.continuationRequestId;
  f.repo.markTurn(terminal);
  expect(f.store.getNexusGoalById(id)?.continuationRequestId).toBe(request);
}

it.each(["native_controlled","unverified","direct"] as const)("applies the idle budget according to verified delegation mode %s",async(mode)=>{
  const f=fixture();
  try{
    f.agent.getTaskDelegationMode=()=>mode;
    const goal=f.goal("budget");
    expect((await f.g.sendPendingGoalContinuation(goal))?.started).toBe(true);
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(0);
    completeCurrent(f,goal.id);
    const count=mode==="direct"?5:3;
    for(let i=1;i<=count;i++){
      await f.g.retryPendingGoalContinuations();
      expect(f.forward).toHaveBeenCalledTimes(i+1);
      expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(i);
      completeCurrent(f,goal.id);
    }
    await f.g.retryPendingGoalContinuations();
    if(mode==="direct"){
      expect(f.forward).toHaveBeenCalledTimes(7);
      expect(f.store.getNexusGoalById(goal.id)?.status).toBe("active");
    }else{
      expect(f.forward).toHaveBeenCalledTimes(4);
      expect(f.store.getNexusGoalById(goal.id)).toMatchObject({status:"blocked",blockedReason:"restricted_goal_idle_limit_reached",idleContinuationCount:3});
      await f.g.retryPendingGoalContinuations();
      expect(f.forward).toHaveBeenCalledTimes(4);
      f.store.updateNexusGoalStatus({id:goal.id,status:"active",resetIdleBudget:true});
      const resumed=f.store.markNexusGoalContinuationRequested({id:goal.id,reason:"goal_resumed"})!;
      expect((await f.g.sendPendingGoalContinuation(resumed))?.started).toBe(true);
      expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(0);
    }
  }finally{f.store.close();}
});

it.each(["accepted","declined","expired"] as const)("waits for native approval and respects %s",async(status)=>{
  const f=fixture();
  try{
    const goal=f.goal("approval");
    await f.g.sendPendingGoalContinuation(goal);
    const turn=f.repo.currentExecutionTurn(ws,goal.id)!;
    f.store.addPendingApproval({requestKey:"approval",workspaceId:ws,backendKind:turn.backendKind,threadId:turn.backendSessionId,turnId:turn.turnId,method:"command",payloadJson:"{}"});
    completeCurrent(f,goal.id);
    expect(f.store.listNexusGoalsWithPendingContinuation({limit:1})).toEqual([]);
    await f.g.retryPendingGoalContinuations();
    expect(f.forward).toHaveBeenCalledTimes(1);
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(0);
    f.store.resolveApproval("approval",status);
    await f.g.retryPendingGoalContinuations();
    if(status==="accepted"){
      expect(f.forward).toHaveBeenCalledTimes(2);
      expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(1);
    }else{
      expect(f.forward).toHaveBeenCalledTimes(1);
      expect(f.store.getNexusGoalById(goal.id)).toMatchObject({status:"blocked",blockedReason:"native_approval_denied"});
    }
  }finally{f.store.close();}
});

it("settles an accepted receipt during approval forwarding but holds its replacement until native confirmation", async () => {
  const f = fixture();
  try {
    const original = f.goal("receipt");
    const acceptedKey = `goal:${original.id}:${original.generation}:request:${original.continuationRequestId}`;
    f.accepted(original.id, acceptedKey);
    const turn = f.repo.currentExecutionTurn(ws, original.id)!;
    const approval = {
      workspaceId: ws, backendKind: turn.backendKind, threadId: turn.backendSessionId, turnId: turn.turnId
    };
    const requestId = "fixture-approval";
    f.store.addPendingApproval({ ...approval, requestKey: requestId, method: "command", payloadJson: "{}" });
    expect(f.store.beginApprovalForwarding(requestId, "accept")).toBe(true);

    await f.g.retryPendingGoalContinuations();
    expect(f.store.getNexusGoalById(original.id)?.continuationSentAt).toBeDefined();
    completeCurrent(f, original.id);
    const replacement = f.store.getNexusGoalById(original.id)!;
    expect(replacement.continuationRequestId).not.toBe(original.continuationRequestId);
    expect(await f.g.sendPendingGoalContinuation(original)).toBeNull();
    expect(f.store.listNexusGoalsWithPendingContinuation()).toEqual([]);
    expect(f.store.finishApprovalForwarding(requestId, "uncertain")).toBe(true);
    await f.g.retryPendingGoalContinuations();
    expect(f.readUsage).not.toHaveBeenCalled();
    expect(f.forward).not.toHaveBeenCalled();
    expect(f.store.getNexusGoalById(original.id)?.idleContinuationCount).toBe(0);

    expect(f.store.confirmApprovalReceipt({ ...approval, requestId, decision: "accept" })).toBe(true);
    await f.g.retryPendingGoalContinuations();
    await f.g.retryPendingGoalContinuations();
    expect(f.forward).toHaveBeenCalledOnce();
    expect(f.store.getNexusGoalById(original.id)).toMatchObject({
      continuationRequestId: replacement.continuationRequestId, idleContinuationCount: 1
    });
  } finally { f.store.close(); }
});

it("honors an approval denial observed during a quota lookup, without consuming an idle turn", async () => {
  const f = fixture();
  try {
    const goal = f.goal("decision");
    await f.g.sendPendingGoalContinuation(goal);
    const turn = f.repo.currentExecutionTurn(ws, goal.id)!;
    completeCurrent(f, goal.id);
    f.agent.readAccountRateLimits = async () => {
      f.store.addPendingApproval({
        workspaceId: ws, backendKind: turn.backendKind, threadId: turn.backendSessionId, turnId: turn.turnId,
        requestKey: "denied", method: "command", payloadJson: "{}"
      });
      f.store.beginApprovalForwarding("denied", "decline");
      return f.readUsage();
    };
    await f.g.retryPendingGoalContinuations();
    expect(f.repo.getConversationApproval(ws, goal.id, "denied")?.status).toBe("forwarding");
    expect(f.forward).toHaveBeenCalledOnce();
    expect(f.store.listNexusGoalsWithPendingContinuation()).toEqual([]);
    expect(f.store.getNexusGoalById(goal.id)).toMatchObject({ status: "active", idleContinuationCount: 0 });
    expect(f.store.finishApprovalForwarding("denied", "declined")).toBe(true);
    await f.g.retryPendingGoalContinuations();
    expect(f.forward).toHaveBeenCalledOnce();
    expect(f.store.getNexusGoalById(goal.id)).toMatchObject({
      status: "blocked", blockedReason: "native_approval_denied", idleContinuationCount: 0
    });
  } finally { f.store.close(); }
});

it("lets an attached Task supersede an idle request during quota lookup and wake the Goal just once", async () => {
  const f = fixture();
  try {
    const goal = f.goal("handoff");
    await f.g.sendPendingGoalContinuation(goal);
    completeCurrent(f, goal.id);
    const idle = f.store.getNexusGoalById(goal.id)!;
    const taskId = "synthetic-checkpoint";
    f.agent.readAccountRateLimits = async () => {
      f.agent.readAccountRateLimits = f.readUsage;
      f.store.createTask({
        id: taskId, workspaceId: ws, conversationId: goal.id, command: ["fixture-only"],
        commandDisplay: "fixture", cwd: process.cwd(), logPath: "unused", resultPath: "unused"
      });
      f.store.attachTaskToCurrentNexusGoal({ workspaceId: ws, conversationId: goal.id, taskId });
      return f.readUsage();
    };
    await f.g.retryPendingGoalContinuations();
    expect(f.store.getNexusGoalById(goal.id)).toMatchObject({ status: "waiting", idleContinuationCount: 0 });
    expect(f.forward).toHaveBeenCalledOnce();

    f.store.markTaskFinished({ id: taskId, status: "succeeded", exitCode: 0 });
    await f.g.retryPendingGoalContinuations();
    expect(await f.g.sendPendingGoalContinuation(idle)).toBeNull();
    await f.g.retryPendingGoalContinuations();
    expect(f.store.getNexusGoalTaskAttachment(taskId)?.resumeSentAt).toBeDefined();
    expect(f.forward).toHaveBeenCalledTimes(2);
    expect(f.store.getNexusGoalById(goal.id)).toMatchObject({ status: "active", idleContinuationCount: 0 });
    completeCurrent(f, goal.id);
    await f.g.retryPendingGoalContinuations();
    expect(f.forward).toHaveBeenCalledTimes(3);
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(1);
  } finally { f.store.close(); }
});

it("keeps accepted idle work and ignores a duplicate attachment after Task completion", async () => {
  const f = fixture();
  try {
    const goal = f.goal("durable");
    await f.g.sendPendingGoalContinuation(goal);
    completeCurrent(f, goal.id);
    const idle = f.store.getNexusGoalById(goal.id)!;
    const requestId = `goal:${idle.id}:${idle.generation}:request:${idle.continuationRequestId}`;
    const receipt = { workspaceId: ws, conversationId: goal.id, actorId: "legacy:goal", requestId };
    f.accepted(goal.id, requestId);
    const accepted = f.repo.getSendRequest(receipt);
    expect(accepted?.status).toBe("accepted");
    const task = f.task("durable-task", goal.id);
    expect(f.store.getNexusGoalById(goal.id)).toMatchObject({
      status: "waiting", continuationRequestId: idle.continuationRequestId, idleContinuationCount: 1
    });
    await f.g.retryPendingGoalContinuations();
    expect(f.forward).toHaveBeenCalledTimes(2);
    expect(f.repo.getSendRequest(receipt)).toEqual(accepted);
    expect(f.store.getNexusGoalById(goal.id)?.continuationSentAt).toBeDefined();

    completeCurrent(f, goal.id);
    const next = f.store.getNexusGoalById(goal.id)!;
    expect(next.continuationRequestId).not.toBe(idle.continuationRequestId);
    f.store.attachTaskToCurrentNexusGoal({ workspaceId: ws, conversationId: goal.id, taskId: task.id });
    expect(f.store.getNexusGoalById(goal.id)).toMatchObject({
      status: "active", continuationRequestId: next.continuationRequestId
    });
    await f.g.retryPendingGoalContinuations();
    expect(f.forward).toHaveBeenCalledTimes(3);
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(1);
  } finally { f.store.close(); }
});

it("resets the idle budget only once for a terminal attached task",async()=>{
  const f=fixture();
  try{
    const goal=f.goal("checkpoint");
    await f.g.sendPendingGoalContinuation(goal);
    completeCurrent(f,goal.id);
    await f.g.retryPendingGoalContinuations();
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(1);
    const task=f.task("checkpoint-task",goal.id);
    f.store.markNexusGoalTaskTerminal(task.id);
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(0);
    await f.g.maybeSendGoalTaskContinuation(task);
    completeCurrent(f,goal.id);
    await f.g.retryPendingGoalContinuations();
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(1);
    f.store.markNexusGoalTaskTerminal(task.id);
    expect(f.store.getNexusGoalById(goal.id)?.idleContinuationCount).toBe(1);
  }finally{f.store.close();}
});

it("excludes recovery-blocked goal requests before LIMIT, settles accepted receipts, and resumes when the fence clears",async()=>{
  const f=fixture();
  try{
    const blocked=f.goal("blocked"), recover=f.unknown(blocked.id);
    const replay=f.goal("replay");
    f.accepted(replay.id,`goal:${replay.id}:${replay.generation}:request:${replay.continuationRequestId}`);
    f.repo.markNativeSessionUnavailable(ws,replay.id,0);
    const claim=vi.spyOn(f.store,"claimNexusGoalContinuation");
    expect(f.store.listNexusGoalsWithPendingContinuation({limit:1}).map(g=>g.id)).toEqual(["replay"]);
    expect(await f.g.sendPendingGoalContinuation(blocked)).toMatchObject({started:false,reason:"recovery_required"});
    await f.g.retryPendingGoalContinuations();
    await f.g.retryPendingGoalContinuations();
    expect(claim.mock.calls.map(([p])=>p.id)).toEqual(["replay"]);
    expect(f.readUsage).not.toHaveBeenCalled();
    expect(f.forward).not.toHaveBeenCalled();
    expect(f.logs).not.toHaveBeenCalled();
    expect(f.store.getNexusGoalById(blocked.id)?.status).toBe("active");
    expect(f.store.getNexusGoalById(replay.id)?.continuationSentAt).toBeTruthy();
    recover();
    await f.g.retryPendingGoalContinuations();
    await f.g.retryPendingGoalContinuations();
    expect(f.readUsage).toHaveBeenCalledTimes(1);
    expect(f.forward).toHaveBeenCalledTimes(1);
    expect(f.store.getNexusGoalById(blocked.id)?.continuationSentAt).toBeTruthy();
  }finally{f.store.close();}
});

it("records terminal goal tasks during recovery, filters them, and preserves receipt replay",async()=>{
  const f=fixture();
  try{
    const blocked=f.goal("blocked",false), recover=f.unknown(blocked.id);
    const task=f.task("blocked-task",blocked.id);
    const replay=f.goal("replay",false), replayTask=f.task("accepted-task",replay.id);
    f.accepted(replay.id,`goal:${replay.id}:${replay.generation}:task:${replayTask.id}`);
    f.repo.markNativeSessionUnavailable(ws,replay.id,0);
    const claim=vi.spyOn(f.store,"claimNexusGoalTaskResume");
    expect(await f.g.maybeSendGoalTaskContinuation(task)).toBe(true);
    expect(f.store.getNexusGoalById(blocked.id)?.status).toBe("active");
    expect(f.store.getNexusGoalTaskAttachment(task.id)?.terminalAt).toBeTruthy();
    expect(f.store.listNexusGoalTaskContinuationsReady()).toHaveLength(0);
    await f.g.retryPendingGoalContinuations();
    await f.g.retryPendingGoalContinuations();
    expect(claim.mock.calls.map(([p])=>p.taskId)).toEqual([replayTask.id]);
    expect(f.store.getNexusGoalTaskAttachment(replayTask.id)?.resumeSentAt).toBeTruthy();
    expect(f.readUsage).not.toHaveBeenCalled();
    expect(f.forward).not.toHaveBeenCalled();
    expect(f.logs).not.toHaveBeenCalled();
    recover();
    expect(f.store.listNexusGoalTaskContinuationsReady().map(a=>a.taskId)).toEqual([task.id]);
    await f.g.retryPendingGoalContinuations();
    await f.g.retryPendingGoalContinuations();
    expect(f.readUsage).toHaveBeenCalledTimes(1);
    expect(f.forward).toHaveBeenCalledTimes(1);
    expect(f.store.getNexusGoalTaskAttachment(task.id)?.resumeSentAt).toBeTruthy();
  }finally{f.store.close();}
});

it.each(["markNexusGoalTaskTerminal","claimNexusGoalTaskResume","completeNexusGoalTaskResume"] as const)("keeps a Goal-owned task on the same receipt route when %s is locked",async(method)=>{
  const f=fixture();
  try{
    const goal=f.goal("owned",false),task=f.task("task-owned",goal.id);
    const notify=createTaskNotifier({store:f.store,maybeSendGoalTaskContinuation:f.g.maybeSendGoalTaskContinuation,
      sendRuntimeInput:f.service.sendRuntimeInput.bind(f.service),resolveSessionSendOverrides:()=>undefined});
    vi.spyOn(f.store,method).mockImplementationOnce(()=>{throw Error("database is locked");});
    await expect(notify({task,phase:"finished"})).rejects.toThrow("database is locked");
    expect(f.forward).toHaveBeenCalledTimes(method==="completeNexusGoalTaskResume"?1:0);
    await notify({task,phase:"finished"});
    expect(f.forward).toHaveBeenCalledTimes(1);
    expect(f.store.getNexusGoalTaskAttachment(task.id)?.resumeSentAt).toBeTruthy();
    expect(f.repo.getSendRequest({workspaceId:ws,conversationId:goal.id,actorId:"legacy:task",requestId:"task:"+task.id+":finished"})).toBeNull();
  }finally{f.store.close();}
});

it.each(["reject","limited"])("does not classify recovery observed during quota %s as usage limited",async(outcome)=>{
  const f=fixture();
  try{
    const goal=f.goal("quota");
    let resolve!:(value:AccountRateLimitsResponse)=>void, reject!:(error:Error)=>void;
    f.readUsage.mockImplementationOnce(()=>new Promise((res,rej)=>{resolve=res;reject=rej;}));
    const pending=f.g.sendPendingGoalContinuation(goal);
    expect(f.readUsage).toHaveBeenCalledTimes(1);
    f.repo.markNativeSessionUnavailable(ws,goal.id,0);
    if(outcome==="reject") reject(Error("provider authentication failed"));
    else resolve({rateLimits:{limitId:"codex",primary:{usedPercent:99,windowDurationMins:300,
      resetsAt:Math.floor(Date.now()/1000)+18000},secondary:null},rateLimitsByLimitId:null});
    expect(await pending).toMatchObject({started:false,reason:"recovery_required"});
    expect(f.store.getNexusGoalById(goal.id)?.status).toBe("active");
    expect(f.store.listNexusGoalsWithPendingContinuation()).toHaveLength(0);
    await f.g.retryPendingGoalContinuations();
    expect(f.readUsage).toHaveBeenCalledTimes(1);
    expect(f.forward).not.toHaveBeenCalled();
  }finally{f.store.close();}
});
