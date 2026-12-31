import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFile,execFileSync} from "node:child_process";
import {promisify} from "node:util";
import {randomUUID} from "node:crypto";
import {afterEach,describe,expect,it,vi} from "vitest";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import {serializeSubagentDefinition,type WorkerSettings,type SubagentSelection} from "../../../src/context/subagent-definitions.js";
import type {BackendKind,BackendMessageInput,ModelInfo} from "../../../src/backends/contract.js";
import type {SubagentInvocationRef} from "../../../src/context/invocation-catalog.js";

describe("managed Subagent Task execution",()=>{
  const contexts:Array<{ctx:TestAppContext;root:string}>=[];
  const modelIds:Record<BackendKind,string>={codex:"fixture-model",claude:"claude-fixture",opencode:"opencode/fixture",antigravity:"fixture-agy"};
  const headers={authorization:"Bearer test-token"};
  afterEach(async()=>{while(contexts.length){const {ctx,root}=contexts.pop()!;await ctx.close();fs.rmSync(root,{recursive:true,force:true});}});
  function setup(backend:BackendKind="codex",sandbox="danger-full-access",approval="never"){
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-managed-worker-")));
    const worker=path.join(root,"fixture-worker");
    fs.writeFileSync(worker,`#!/usr/bin/env node
console.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),gateway:Boolean(process.env.GATEWAY_AUTH_TOKEN),permissions:process.env.OPENCODE_CONFIG_CONTENT?JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).permissions:null}));
`,{mode:0o700});
    fs.mkdirSync(path.join(root,"scripts/lib"),{recursive:true});
    fs.copyFileSync(path.resolve("scripts/lib/subagent-worker.sh"),path.join(root,"scripts/lib/subagent-worker.sh"));
    const models=(kind:BackendKind):ModelInfo[]=>[{id:modelIds[kind],model:modelIds[kind],displayName:"Fixture",description:"",isDefault:true,
      supportedReasoningEfforts:[{reasoningEffort:"high",description:"High"}]}];
    const list=vi.fn(async({backend}: {backend?:BackendKind})=>({data:models(backend??"codex"),nextCursor:null}));
    let serial=0;
    const send=vi.fn(async(_input:BackendMessageInput)=>({threadId:"parent-native-"+(++serial),turnId:"parent-turn-"+serial}));
    const ctx=createTestApp({repoRoot:root,env:{CODEX_COMMAND:worker,CLAUDE_COMMAND:worker,OPENCODE_COMMAND:worker,ANTIGRAVITY_COMMAND:worker,
      ANTIGRAVITY_ENABLED:"true",CODEX_SANDBOX_MODE:sandbox,CODEX_APPROVAL_POLICY:approval},backend:{
        sendUserMessage:send,resumeConversation:async()=>({threadId:"parent-native-"+serial}),listModels:list,listConfiguredBackends:()=>["codex","claude","opencode","antigravity"],getThreadRunState:async()=>({running:false})
      }});
    contexts.push({ctx,root});
    const project=path.join(root,"checkout");
    fs.mkdirSync(project);execFileSync("git",["init","-b","main",project],{stdio:"ignore"});
    ctx.store.createProject({workspaceId:"default",id:"repo",name:"Fixture",primaryRoot:project});
    const request=(method:"GET"|"POST"|"PUT"|"PATCH"|"DELETE",url:string,payload?:unknown,auth=headers)=>
      ctx.app.inject({method,url,headers:auth,...(payload!==undefined?{payload:payload as object}:{})});
    const settings:WorkerSettings={backend,model:modelIds[backend],reasoningEffort:backend==="opencode"?null:"high",sandbox:"read-only"};
    const roleFile=path.join(root,"global","subagents","reviewer.md");
    fs.mkdirSync(path.dirname(roleFile),{recursive:true});
    fs.writeFileSync(roleFile,serializeSubagentDefinition({...settings,description:"Review",instructions:"Selected role snapshot.\n"}));
    const create=async(projectId:string|undefined="repo")=>{
      const res=await request("POST","/api/conversations",projectId?{projectId}:{});
      expect(res.statusCode,res.body).toBe(201);return res.json().conversationId as string;
    };
    const selection=async():Promise<SubagentSelection>=>{
      const res=await request("GET","/api/context/subagents/entry?scope=common&name=reviewer");
      expect(res.statusCode,res.body).toBe(200);
      return {kind:"named",scope:"common",name:"reviewer",revision:res.json().revision};
    };
    const body=(selected:SubagentSelection)=>({clientRequestId:randomUUID(),selection:selected,objective:"Inspect fixture.\n",noGoal:true});
    const endpoint=(id:string)=>"/api/conversations/"+id+"/subagents";
    async function terminal(id:string,taskId:string,auth=headers){
      let result:unknown;
      await vi.waitFor(async()=>{
        const receipt=await request("GET",endpoint(id)+"/"+taskId,undefined,auth);
        expect(receipt.statusCode,receipt.body).toBe(200);
        expect(receipt.json().status).toBe("succeeded");
        result=receipt.json();
      },{timeout:10000,interval:60});
      return result;
    }
    return {ctx,root,project,request,settings,models,list,send,roleFile,create,selection,body,endpoint,terminal};
  }

  it.each(["codex","claude","antigravity","opencode"] as const)("executes the same existing native launcher for %s and retains only Task provenance",async backend=>{
    const {ctx,root,project,request,settings,create,selection,body,endpoint,terminal,roleFile}=setup(backend);
    const id=await create(),selected=await selection();
    const input=body(selected);
    const accepted=await request("POST",endpoint(id),input);
    expect(accepted.statusCode,accepted.body).toBe(202);
    expect(accepted.json()).toMatchObject({taskId:input.clientRequestId,conversationId:id,
      subagent:{selection:selected,settings,projectId:"repo"}});
    expect(accepted.body).not.toContain(root);
    expect(accepted.body).not.toContain("requestHash");
    const finished=await terminal(id,input.clientRequestId);
    expect(finished).toMatchObject({status:"succeeded",exitCode:0});
    const task=ctx.store.getTask(input.clientRequestId)!;
    expect(task.subagent).toMatchObject({selection:selected,settings,parentGeneration:0,checkoutRoot:project});
    const execution=await request("GET","/api/system/activity/tasks/"+task.id);
    expect(execution.statusCode,execution.body).toBe(200);
    expect(execution.json()).toMatchObject({kind:"subagent",status:"succeeded",projectId:"repo",conversationId:id,
      subagent:{selection:selected,settings,projectId:"repo"},cancelAvailable:false,logsAvailable:true});
    expect(execution.body).not.toContain(root);
    expect(execution.body).not.toContain("requestHash");
    expect(execution.body).not.toContain("Inspect fixture.");
    expect(ctx.store.listTasksByStatus({limit:5}).find(row=>row.id===task.id)?.subagent).toEqual(task.subagent);
    expect(JSON.stringify(task)).not.toContain("Selected role snapshot.");
    expect(JSON.stringify(task)).not.toContain("Inspect fixture.");
    expect(fs.existsSync(path.join(path.dirname(task.resultPath),"worker-prompt.md"))).toBe(false);
    const output=JSON.parse(fs.readFileSync(task.logPath,"utf8"));
    expect(output.cwd).toBe(project);expect(output.gateway).toBe(false);
    expect(output.args).toContain(settings.model);
    const prompt=output.args.find((arg:string)=>arg.includes("Selected role snapshot."));
    expect(prompt).toContain("Inspect fixture.");
    if(backend==="codex"){expect(output.args).toContain("-s");expect(output.args).toContain("read-only");expect(output.args).toContain('model_reasoning_effort="high"');}
    if(backend==="claude"){expect(output.args).toContain("Read,Glob,Grep");expect(output.args).toContain("--strict-mcp-config");expect(output.args).toContain("high");}
    if(backend==="antigravity"){
      expect(output.args.slice(0,2)).toEqual(["--gemini_dir",path.join(ctx.env.NEXUS_HOME,".gemini")]);
      expect(output.args).toContain("plan");
      expect(output.args).toContain("--sandbox");
      expect(output.args).toContain("high");
    }
    if(backend==="opencode"){expect(output.permissions).toContainEqual({action:"*",resource:"*",effect:"deny"});expect(output.permissions).not.toContainEqual({action:"edit",resource:"*",effect:"allow"});}
    fs.rmSync(roleFile);
    const replay=await request("POST",endpoint(id),input);
    expect(replay.statusCode,replay.body).toBe(202);
    expect(replay.json().status).toBe("succeeded");
    expect((await request("POST",endpoint(id),{...input,objective:"Changed"})).statusCode).toBe(409);
    expect(ctx.store.listTasksByStatus({limit:10})).toHaveLength(1);
  },20000);

  it("runs named and direct selection via the paired-mobile API while arbitrary commands remain admin-only",async()=>{
    const {ctx,request,settings,create,body,endpoint,terminal}=setup();
    const id=await create();
    const pairing=await request("POST","/api/devices/pairing",{origin:"https://fixture.test"});
    const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Fixture",platform:"android"}});
    expect(paired.statusCode,paired.body).toBe(201);
    const mobile={authorization:"Bearer "+paired.json().token};
    const input=body({kind:"model",settings});
    expect((await ctx.app.inject({method:"POST",url:endpoint(id),payload:input})).statusCode).toBe(401);
    expect((await request("POST","/api/tasks",{conversationId:id,command:["echo","forbidden"]},mobile)).statusCode).toBe(403);
    expect((await request("POST",endpoint(id),{...input,command:["echo","forbidden"]},mobile)).statusCode).toBe(400);
    const accepted=await request("POST",endpoint(id),input,mobile);
    expect(accepted.statusCode,accepted.body).toBe(202);
    expect((await request("POST",endpoint(id),input)).statusCode).toBe(409);
    await terminal(id,input.clientRequestId,mobile);
    const other=await create();
    expect((await request("GET",endpoint(other)+"/"+input.clientRequestId,undefined,mobile)).statusCode).toBe(404);
    expect(ctx.store.getTask(input.clientRequestId)?.subagent?.selection).toEqual(input.selection);
  },20000);

  it("rejects missing, stale, disabled, unsupported and escalated selections before creating Tasks",async()=>{
    const {ctx,request,settings,create,selection,body,endpoint,roleFile,list,models}=setup("codex","read-only");
    const id=await create(),selected=await selection();
    const original=fs.readFileSync(roleFile,"utf8");
    fs.appendFileSync(roleFile,"Changed.\n");
    expect((await request("POST",endpoint(id),body(selected))).json().error).toBe("subagent_revision_conflict");
    fs.writeFileSync(roleFile,original);
    const fresh=await selection();
    const cases:Array<[SubagentSelection,string]>=[
      [{kind:"model",settings:{...settings,model:"missing"}},"subagent_model_unavailable"],
      [{kind:"model",settings:{...settings,reasoningEffort:"low"}},"subagent_effort_unavailable"],
      [{kind:"model",settings:{...settings,sandbox:"danger-full-access"}},"subagent_permission_unavailable"],
      [{kind:"model",settings:{...settings,sandbox:"workspace-write"}},"subagent_permission_unavailable"],
      [{kind:"model",settings:{...settings,model:"provider/model"}},"subagent_launcher_model_unsupported"],
      [{kind:"named",scope:"repository",name:"reviewer",revision:"a".repeat(64)},"subagent_not_found"]
    ];
    for(const [target,error] of cases){
      const rejected=await request("POST",endpoint(id),body(target));
      expect(rejected.statusCode,rejected.body).toBeGreaterThanOrEqual(400);
      expect(rejected.json().error).toBe(error);
    }
    expect((await request("POST",endpoint(id),{...body(fresh),expectedGeneration:1})).statusCode).toBe(400);
    const unassigned=await request("POST","/api/conversations",{});
    expect((await request("POST",endpoint(unassigned.json().conversationId),body(fresh))).json().error).toBe("subagent_work_target_required");
    list.mockImplementationOnce(async()=>{fs.appendFileSync(roleFile,"Changed during probe.");return {data:models("codex"),nextCursor:null};});
    expect((await request("POST",endpoint(id),body(fresh))).json().error).toBe("subagent_revision_conflict");
    expect(ctx.store.listTasksByStatus({limit:10})).toEqual([]);
  },20000);

  it("accepts a verified writable Codex checkout and handles concurrent identical requests as one Task",async()=>{
    const {ctx,project,request,settings,create,body,endpoint,terminal}=setup("codex","workspace-write");
    const id=await create();
    const input=body({kind:"model",settings:{...settings,sandbox:"workspace-write"}});
    const results=await Promise.all([request("POST",endpoint(id),input),request("POST",endpoint(id),input)]);
    for(const result of results)expect(result.statusCode,result.body).toBe(202);
    await terminal(id,input.clientRequestId);
    const task=ctx.store.getTask(input.clientRequestId)!;
    expect(JSON.parse(fs.readFileSync(task.logPath,"utf8")).args).toContain("workspace-write");
    expect(ctx.store.listTasksByStatus({limit:10})).toHaveLength(1);
    fs.mkdirSync(path.join(project,".worktree"));
    const blocked=await request("POST",endpoint(id),body(input.selection));
    expect(blocked.json().error).toBe("subagent_permission_unavailable");
    expect(ctx.store.listTasksByStatus({limit:10})).toHaveLength(1);
  },20000);

  it("revalidates parent execution authority after an asynchronous worker catalog observation",async()=>{
    const {ctx,request,settings,create,body,endpoint,list,models,send}=setup("codex","workspace-write");
    const id=await create();
    ctx.store.createNexusGoal({id:"fixture-goal",workspaceId:"default",conversationId:id,objective:"Review",createdBy:"user"});
    const input={...body({kind:"model",settings:{...settings,sandbox:"workspace-write"}}),noGoal:false};
    let entered!:()=>void,release!:()=>void;
    const observed=new Promise<void>(resolve=>{entered=resolve;});
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    list.mockImplementationOnce(async()=>{entered();await barrier;return {data:models("codex"),nextCursor:null};});
    const pending=request("POST",endpoint(id),input);
    try{
      await observed;
      ctx.store.conversations.markNativeSessionUnavailable("default",id,0);
      release();
      const rejected=await pending;
      expect(rejected.statusCode,rejected.body).toBe(409);
      expect(rejected.json().error).toBe("subagent_parent_changed");
      expect(ctx.store.getTask(input.clientRequestId)).toBeNull();
      expect(ctx.store.listNexusGoalTaskAttachments({goalId:"fixture-goal"})).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
    }finally{release();await pending;}
  },20000);

  it("forks without transferring a managed worker or ordinary sibling out of their Goal",async()=>{
    const {ctx,root,request,settings,create,body,endpoint,terminal,send}=setup();
    const id=await create(),scope={workspaceId:"default",conversationId:id};
    const goalId="fixture-goal",ordinary=randomUUID();
    ctx.store.createNexusGoal({id:goalId,...scope,objective:"Review",createdBy:"user"});
    ctx.store.createTask({id:ordinary,...scope,command:["true"],commandDisplay:"ordinary fixture",cwd:root,
      logPath:path.join(root,"ordinary.log"),resultPath:path.join(root,"ordinary.result")});
    ctx.store.attachTaskToCurrentNexusGoal({...scope,taskId:ordinary});
    ctx.store.markTaskStarted({id:ordinary,pid:process.pid});
    ctx.store.markTaskStartNotified(ordinary);
    const gate=path.join(root,"worker-release");
    fs.writeFileSync(path.join(root,"fixture-worker"),[
      "#!/usr/bin/env node",
      "const fs=require('node:fs');",
      "const timer=setInterval(()=>{if(fs.existsSync("+JSON.stringify(gate)+")){clearInterval(timer);process.exit(0);}},20);",
      "setTimeout(()=>process.exit(1),10000).unref();"
    ].join("\n"),{mode:0o700});
    const input={...body({kind:"model",settings}),noGoal:false};
    try{
      const accepted=await request("POST",endpoint(id),input);
      expect(accepted.statusCode,accepted.body).toBe(202);
      expect(ctx.store.getNexusGoalTaskAttachment(input.clientRequestId)?.goalId).toBe(goalId);
      expect(ctx.store.getNexusGoalById(goalId)?.status).toBe("waiting");
      const fork=await request("POST","/api/conversations/"+id+"/forks",{boundary:{kind:"latest",expectedSeq:ctx.store.conversations.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:"worker-branch"});
      expect(fork.statusCode,fork.body).toBe(201);
      const child=fork.json().conversation.conversationId;
      expect(child).not.toBe(id);
      expect(ctx.store.getNexusGoalTaskAttachment(input.clientRequestId)?.detachedAt).toBeUndefined();
      expect(ctx.store.getNexusGoalTaskAttachment(ordinary)?.detachedAt).toBeUndefined();
      fs.writeFileSync(gate,"release");
      await terminal(id,input.clientRequestId);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]![0].conversationId).toBe(id);
      expect(send.mock.calls[0]![0].message).toContain(input.clientRequestId);
      expect(ctx.store.getNexusGoalById(goalId)?.status).toBe("waiting");
      const goal=ctx.store.getNexusGoalById(goalId)!;
      expect(ctx.store.countUnfinishedNexusGoalTasks({goalId,goalGeneration:goal.generation})).toBe(1);
      // Confirm the first native continuation has ended before the sibling continues.
      ctx.store.conversations.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"parent-native-1",turnId:"parent-turn-1",status:"completed"});
      ctx.store.markTaskFinished({id:ordinary,status:"succeeded",exitCode:0});
      await vi.waitFor(async()=>{
        const completed=await request("GET","/api/tasks/"+ordinary);
        expect(completed.statusCode,completed.body).toBe(200);
        expect(send).toHaveBeenCalledTimes(2);
        expect(ctx.store.getNexusGoalTaskAttachment(ordinary)?.resumeSentAt).toBeDefined();
      },{timeout:7000});
      expect(ctx.store.getNexusGoalById(goalId)?.status).toBe("active");
      expect(send.mock.calls[1]![0].message).toContain(ordinary);
      expect(send.mock.calls.every(call=>call[0].conversationId===id)).toBe(true);
      expect(ctx.store.getTask(input.clientRequestId)?.conversationId).toBe(id);
      const replay=await request("POST",endpoint(id),input);
      expect(replay.statusCode,replay.body).toBe(202);
      expect(replay.json().status).toBe("succeeded");
      expect(send).toHaveBeenCalledTimes(2);
      expect(ctx.store.listTasksByStatus({limit:10})).toHaveLength(2);
    }finally{fs.writeFileSync(gate,"release");}
  },30000);

  it("refuses abandonment while a managed worker is executing",async()=>{
    const {ctx,request,settings,create,body,endpoint,terminal,send}=setup();
    const id=await create();
    ctx.store.createNexusGoal({id:"fixture-goal",workspaceId:"default",conversationId:id,objective:"Review",createdBy:"user"});
    const input={...body({kind:"model",settings}),noGoal:false};
    const accepted=await request("POST",endpoint(id),input);
    expect(accepted.statusCode,accepted.body).toBe(202);
    expect(ctx.store.getNexusGoalTaskAttachment(input.clientRequestId)?.goalId).toBe("fixture-goal");
    ctx.store.conversations.markNativeSessionUnavailable("default",id,0);
    expect(()=>ctx.store.conversations.patchAttributes({workspaceId:"default",conversationId:id,expectedRevision:0,archived:true,abandonExecution:true})).toThrow("conversation_has_pending_work");
    expect(ctx.store.getNexusGoalTaskAttachment(input.clientRequestId)?.detachedAt).toBeUndefined();
    await terminal(id,input.clientRequestId);
    expect(ctx.store.getTask(input.clientRequestId)?.subagent?.parentGeneration).toBe(0);
    expect(send).not.toHaveBeenCalled();
  },20000);

  it("offers exact named and native-model completions, preserves selection history and dispatches only after the parent assigns work",async()=>{
    const {ctx,project,request,settings,create,body,endpoint,terminal,send,roleFile}=setup();
    const id=await create();
    const thread="/api/conversations/"+id;
    const repoRole=path.join(project,".agents","subagents","reviewer.md");
    fs.mkdirSync(path.dirname(repoRole),{recursive:true});
    fs.writeFileSync(repoRole,serializeSubagentDefinition({...settings,description:"Repo review",instructions:"Repository role snapshot.\n"}));
    const prompt=path.join(ctx.env.NEXUS_HOME,"global","prompts","outline.md");
    fs.mkdirSync(path.dirname(prompt),{recursive:true});fs.writeFileSync(prompt,"Create a short outline.");
    const complete=await request("GET",thread+"/completions?kind=subagent");
    expect(complete.statusCode,complete.body).toBe(200);
    expect(complete.body).not.toContain(ctx.env.NEXUS_HOME);
    expect(complete.body).not.toContain("role snapshot.");
    const items=complete.json().items as Array<{label:string;reference:SubagentInvocationRef;unavailable?:string}>;
    const named=items.find(item=>item.reference.selection.kind==="named"&&item.reference.selection.scope==="repository")!;
    const shared=items.find(item=>item.reference.selection.kind==="named"&&item.reference.selection.scope==="common")!;
    const direct=items.find(item=>item.label==="opencode:opencode/fixture")!;
    expect(named.reference.selection).toMatchObject({kind:"named",scope:"repository",name:"reviewer",revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(shared.reference).not.toEqual(named.reference);
    expect(direct.reference.selection).toEqual({kind:"model",settings:{backend:"opencode",model:"opencode/fixture",reasoningEffort:null,sandbox:"read-only"}});
    expect([named.unavailable,shared.unavailable,direct.unavailable]).toEqual([undefined,undefined,undefined]);
    const context=await request("GET",thread+"/completions?kind=context&query=outline");
    const outline=context.json().items[0].reference;
    const invocations=[named.reference,outline,direct.reference];
    const input={clientRequestId:"worker-selection",text:"Review the fixture",invocations};
    const accepted=await request("POST",thread+"/messages",input);
    expect(accepted.statusCode,accepted.body).toBe(202);
    expect(send).toHaveBeenCalledOnce();
    const message=send.mock.calls[0]![0].message;
    expect(message).toContain("nexus subagent dispatch");
    expect(message).toContain(JSON.stringify({conversationId:id}));
    expect(message).toContain("Create a short outline.");
    expect(message).not.toContain("Repository role snapshot.");
    expect(message).not.toContain("Selected role snapshot.");
    const rendered=JSON.parse(message.split("\n").find(line=>line.startsWith("[{"))!);
    expect(rendered.map((row:{kind:string})=>row.kind)).toEqual(["subagent","prompt","subagent"]);
    expect(rendered[0]).toEqual({...named.reference,settings});
    expect(rendered[2]).toEqual({...direct.reference,settings:direct.reference.selection.kind==="model"?direct.reference.selection.settings:null});
    expect(ctx.store.listTasksByStatus({limit:10})).toEqual([]);
    const repo=ctx.store.conversations;
    expect(repo.listMessages("default",id,10)[0]).toMatchObject({text:input.text,invocations});
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:accepted.json().threadId,turnId:accepted.json().turnId,status:"completed"});
    const parentInput=repo.listMessages("default",id,10)[0]!;
    const boundary={kind:"beforeInput",messageId:parentInput.messageId,revision:parentInput.revision};
    const fork=await request("POST",thread+"/forks",{boundary,intent:{kind:"retry"},clientRequestId:"retry-workers"});
    expect(fork.statusCode,fork.body).toBe(201);
    expect(fork.json().sendStatus).toBe("accepted");
    expect(repo.listMessages("default",fork.json().conversation.conversationId,10)[0]?.invocations).toEqual(invocations);
    // Retry archived the source Thread; restore it before dispatching from it.
    expect((await request("PATCH",thread,{expectedRevision:repo.get("default",id)!.attrRevision,archived:false})).statusCode).toBe(200);
    const dispatch=body(named.reference.selection);
    const launched=await request("POST",endpoint(id),dispatch);
    expect(launched.statusCode,launched.body).toBe(202);
    await terminal(id,dispatch.clientRequestId);
    const worker=ctx.store.getTask(dispatch.clientRequestId)!;
    expect(worker.subagent).toMatchObject({selection:named.reference.selection,settings,parentGeneration:0});
    expect(fs.readFileSync(worker.logPath,"utf8")).toContain("Repository role snapshot.");
    expect(fs.readFileSync(worker.logPath,"utf8")).not.toContain("Selected role snapshot.");
    fs.appendFileSync(repoRole,"Changed.");
    fs.appendFileSync(roleFile,"Changed.");
    const replay=await request("POST",thread+"/messages",input);
    expect(replay.statusCode,replay.body).toBe(202);
    expect(replay.json().turnId).toBe(accepted.json().turnId);
    const stale=await request("POST",thread+"/forks",{boundary,intent:{kind:"edit",text:"Edited"},clientRequestId:"stale-workers"});
    expect(stale.json()).toMatchObject({sendStatus:"failed",sendError:"subagent_revision_conflict",sendInput:{invocations}});
  },30000);

  it("does not send stale, unavailable or out-of-scope worker selections and reports discovery failures explicitly",async()=>{
    const {ctx,request,settings,create,send,roleFile,list,models,project}=setup("codex","read-only");
    const id=await create(),thread="/api/conversations/"+id;
    const named=async()=>{
      const res=await request("GET",thread+"/completions?kind=subagent&query=reviewer");
      expect(res.statusCode,res.body).toBe(200);
      return res.json().items[0].reference as SubagentInvocationRef;
    };
    const post=(reference:SubagentInvocationRef)=>request("POST",thread+"/messages",{clientRequestId:randomUUID(),text:"Review",invocations:[reference]});
    const stale=await named();
    fs.appendFileSync(roleFile,"Changed.");
    expect((await post(stale)).json().error).toBe("subagent_revision_conflict");
    const fresh=await named();
    list.mockImplementationOnce(async()=>{fs.appendFileSync(roleFile,"Changed during probe.");return {data:models("codex"),nextCursor:null};});
    expect((await post(fresh)).json().error).toBe("subagent_revision_conflict");
    expect((await post({kind:"subagent",selection:{kind:"model",settings:{...settings,model:"unavailable"}}})).json().error).toBe("subagent_model_unavailable");
    expect((await post({kind:"subagent",selection:{kind:"model",settings:{...settings,sandbox:"workspace-write"}}})).json().error).toBe("subagent_permission_unavailable");
    fs.writeFileSync(roleFile,serializeSubagentDefinition({...settings,description:"Writable reviewer",sandbox:"workspace-write",instructions:"Review."}));
    const disabled=await request("GET",thread+"/completions?kind=subagent&query=reviewer");
    expect(disabled.json().items[0]).toMatchObject({unavailable:"subagent_permission_unavailable"});
    const other=path.join(project,".agents","subagents","repo-only.md");
    fs.mkdirSync(path.dirname(other),{recursive:true});fs.writeFileSync(other,serializeSubagentDefinition({...settings,description:"Local",instructions:"Review."}));
    const local=await request("GET",thread+"/completions?kind=subagent&query=repo-only");
    const unassigned=await request("POST","/api/conversations",{});
    const noTarget="/api/conversations/"+unassigned.json().conversationId;
    expect((await request("GET",noTarget+"/completions?kind=subagent")).json().error).toBe("subagent_work_target_required");
    expect((await request("POST",noTarget+"/messages",{clientRequestId:"wrong-target",text:"Review",invocations:[local.json().items[0].reference]})).json().error).toBe("subagent_work_target_required");
    list.mockImplementation(async({backend})=>{
      if(backend==="claude")throw new Error("Fixture provider unavailable");
      return {data:models(backend??"codex"),nextCursor:null};
    });
    const partial=await request("GET",thread+"/completions?kind=subagent");
    expect(partial.json().unavailableBackends).toEqual(["claude"]);
    expect(send).not.toHaveBeenCalled();
    expect(ctx.store.listTasksByStatus({limit:10})).toEqual([]);
    expect(ctx.store.conversations.listMessages("default",id,10)).toEqual([]);
  },30000);

  it("dispatches through the real CLI gateway command and resolves its receipt",async()=>{
    const {ctx,create,body,settings}=setup();
    const id=await create();
    const base=await ctx.app.listen({host:"127.0.0.1",port:0});
    const cli=async(args:string[])=>{
      const result=await promisify(execFile)(path.resolve(args[0]==="subagents"?"bin/nexusctl":"bin/nexus"),args,{
        env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:base,GATEWAY_AUTH_TOKEN:"test-token"}
      });
      return JSON.parse(result.stdout);
    };
    const completions=await promisify(execFile)(path.resolve("bin/nexus"),["thread","completions",id,"--kind","subagent","--query","reviewer"],{
      env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:base,GATEWAY_AUTH_TOKEN:"test-token"}
    });
    expect(JSON.parse(completions.stdout).items[0]).toMatchObject({kind:"subagent",label:"reviewer"});
    const definitions=await cli(["subagents","definitions","--scope","shared"]);
    expect(definitions.items).toMatchObject([{name:"reviewer",scope:"common"}]);
    const detail=await cli(["subagents","definition","reviewer","--scope","common"]);
    const input=body({kind:"named",scope:"common",name:"reviewer",revision:detail.revision});
    const accepted=await cli(["subagent","dispatch",id,"--agent","reviewer","--scope","common","--prompt",input.objective,"--request-id",input.clientRequestId,"--no-goal"]);
    expect(accepted).toMatchObject({taskId:input.clientRequestId,subagent:{settings}});
    await vi.waitFor(async()=>{
      expect(await cli(["subagent","receipt",id,input.clientRequestId])).toMatchObject({status:"succeeded",exitCode:0});
    },{timeout:10000,interval:100});

    const promptDir=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-subagent-prompt-"));
    const promptFile=path.join(promptDir,"prompt.md");
    fs.writeFileSync(promptFile,"Review via file with $(not_expanded) and ?\n");
    try{
      const fileRequestId=randomUUID();
      const viaFile=await cli(["subagent","dispatch",id,"--agent","reviewer","--scope","common","--prompt-file",promptFile,"--request-id",fileRequestId,"--no-goal"]);
      expect(viaFile).toMatchObject({taskId:fileRequestId,subagent:{settings}});
      await vi.waitFor(async()=>{
        expect(await cli(["subagent","receipt",id,fileRequestId])).toMatchObject({status:"succeeded",exitCode:0});
      },{timeout:10000,interval:100});
      const task=ctx.store.getTask(fileRequestId)!;
      expect(fs.readFileSync(task.logPath,"utf8")).toContain("Review via file with $(not_expanded) and ?");
    }finally{fs.rmSync(promptDir,{recursive:true,force:true});}
  },20000);
});
