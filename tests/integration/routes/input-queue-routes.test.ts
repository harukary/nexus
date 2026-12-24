import {afterEach,describe,expect,it,vi} from "vitest";
import fs from "node:fs";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import type {BackendMessageInput} from "../../../src/backends/contract.js";
import {BackendTurnConflictError} from "../../../src/backends/send-error.js";

describe("host-owned Thread input queue",()=>{
  const contexts:TestAppContext[]=[];
  afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});
  const admin={authorization:"Bearer test-token"};
  function setup(){
    let serial=0;
    const send=vi.fn(async(input:BackendMessageInput)=>({threadId:"native-"+input.conversationId,turnId:"turn-"+(++serial)}));
    const steerTurn=vi.fn(async(input:{threadId:string;turnId:string;message:string})=>({turnId:input.turnId}));
    const activeTurn=vi.fn(async()=>null as {turnId:string}|null);
    const runState=vi.fn(async()=>({running:false}));
    let ctx:TestAppContext;
    const list=vi.fn(async()=>({nextCursor:null,data:[{
      id:"fixture",model:ctx.store.getSettings().model||"catalog-default",displayName:"Fixture",description:"",isDefault:true,
      supportedReasoningEfforts:[{reasoningEffort:"high" as const,description:"High"}]
    },{
      id:"other",model:"other-model",displayName:"Other",description:"",isDefault:false,supportedReasoningEfforts:[]
    }]}));
    ctx=createTestApp({backend:{sendUserMessage:send,steerTurn,getActiveTurn:activeTurn,listModels:list,listConfiguredBackends:()=>["codex"],
      getThreadRunState:runState,resumeConversation:async input=>({threadId:"native-"+input.conversationId})}});
    contexts.push(ctx);
    const request=(method:"GET"|"POST"|"PATCH"|"DELETE",url:string,payload?:unknown,headers=admin)=>
      ctx.app.inject({method,url,headers,...(payload!==undefined?{payload:payload as object}:{})});
    const create=async(projectId?:string)=>{
      const r=await request("POST","/api/conversations",projectId?{projectId}:{});
      expect(r.statusCode,r.body).toBe(201);return r.json().conversationId as string;
    };
    const base=(id:string)=>"/api/conversations/"+id;
    const queue=(id:string)=>base(id)+"/queue";
    const state=async(id:string)=>{const r=await request("GET",queue(id));expect(r.statusCode,r.body).toBe(200);return r.json();};
    const enqueue=(id:string,key:string,text:string,extras:object={},headers=admin)=>
      request("POST",queue(id),{clientRequestId:key,input:{text,...extras}},headers);
    const mutate=async(id:string,action:object,revision?:number,headers=admin)=>
      request("PATCH",queue(id),{expectedRevision:revision??(await state(id)).revision,...action},headers);
    const sendNow=async(id:string)=>{
      const r=await request("POST",base(id)+"/messages",{clientRequestId:"immediate",text:"Running now",intent:"send"});
      expect(r.statusCode,r.body).toBe(202);return r.json();
    };
    const mark=(sent:{threadId:string;turnId:string},status:"completed"|"failed"|"interrupted"="completed")=>
      ctx.store.conversations.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:sent.threadId,turnId:sent.turnId,status});
    const receipt=async(id:string,itemId:string)=>{const r=await request("GET",queue(id)+"/"+itemId);expect(r.statusCode,r.body).toBe(200);return r.json();};
    const accepted=async(id:string,itemId:string)=>{
      let result:any;
      await vi.waitFor(async()=>{result=await receipt(id,itemId);expect(result.status).toBe("accepted");},{timeout:10000,interval:50});
      return result.receipt;
    };
    return {ctx,send,steerTurn,activeTurn,list,runState,request,create,base,queue,state,enqueue,mutate,sendNow,mark,receipt,accepted};
  }

  it("pins the unique catalog default for an unconfigured host instead of storing an empty model",async()=>{
    const {ctx,create,base,request,enqueue,sendNow,mark}=setup();
    ctx.store.updateSettings({...ctx.store.getSettings(),model:""});
    const id=await create(),first=await sendNow(id);
    const settings=(await request("GET",base(id)+"/settings")).json();
    expect(settings.effective.model).toBeNull();
    const added=await enqueue(id,"automatic","Queued automatically");
    expect(added.statusCode,added.body).toBe(202);
    expect(added.json().item.settings.model).toBe("catalog-default");
    mark(first);
  });

  it("keeps inputs pending during a turn, orders and edits them by revision, and starts each only at native idle",async()=>{
    const {ctx,send,request,create,base,state,enqueue,mutate,sendNow,mark,receipt,accepted,runState}=setup();
    const id=await create(),first=await sendNow(id);
    const a=await enqueue(id,"a","First queued"),b=await enqueue(id,"b","Second queued");
    expect(a.statusCode,a.body).toBe(202);expect(b.statusCode,b.body).toBe(202);
    const one=a.json().item.id,two=b.json().item.id;
    const old=a.json().queue.revision;
    expect((await enqueue(id,"a","First queued")).json().item.id).toBe(one);
    expect((await enqueue(id,"a","Changed")).statusCode).toBe(409);
    expect((await mutate(id,{action:"reorder",itemIds:[two,one]},old)).json().error).toBe("queue_revision_conflict");
    const reordered=await mutate(id,{action:"reorder",itemIds:[two,one]});
    expect(reordered.statusCode,reordered.body).toBe(200);
    const edited=await mutate(id,{action:"edit",itemId:two,input:{text:"Edited second"}});
    expect(edited.statusCode,edited.body).toBe(200);
    const current=await state(id);
    expect(current.items.map((item:any)=>[item.id,item.input.text,item.status])).toEqual([[two,"Edited second","queued"],[one,"First queued","queued"]]);
    const snap=(await request("GET",base(id)+"/snapshot")).json();
    expect(snap.queue).toEqual(current);
    const initialCursor=snap.latestSeq;
    // Changing the Thread's selected model does not rewrite existing future inputs.
    const settings=(await request("GET",base(id)+"/settings")).json();
    const changed=await request("PATCH",base(id)+"/settings",{expectedRevision:settings.revision,model:"other-model"});
    expect(changed.statusCode,changed.body).toBe(200);
    const originalModel=ctx.store.getSettings().model;
    mark(first);
    runState.mockResolvedValue({running:true});
    await new Promise(resolve=>setTimeout(resolve,1200));
    expect(send).toHaveBeenCalledTimes(1);
    runState.mockResolvedValue({running:false});
    const second=await accepted(id,two);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toMatchObject({message:"Edited second",requireStart:true,backend:"codex",overrides:{model:originalModel}});
    expect((await receipt(id,two)).input).toBeNull();
    expect((await state(id)).items.map((item:any)=>item.id)).toEqual([one]);
    const sync=(await request("GET",base(id)+"/sync?after="+initialCursor)).json();
    expect(sync.queue.items.map((item:any)=>item.id)).toEqual([one]);
    mark(second);
    const third=await accepted(id,one);
    expect(send.mock.calls[2]![0].message).toBe("First queued");
    expect((await state(id)).items).toEqual([]);
    expect((await request("GET",base(id)+"/queue/requests/a")).json()).toMatchObject({item:{id:one,status:"accepted",input:null},queue:{items:[]}});
    expect((await enqueue(id,"a","First queued")).json().item.status).toBe("accepted");
    expect(send).toHaveBeenCalledTimes(3);
    mark(third);
    expect(ctx.store.conversations.listMessages("default",id,10).map(m=>m.text)).toEqual(["Running now","Edited second","First queued"]);
  },30000);

  it("blocks dispatch during unresolved questions and approvals and requires explicit resume after a failed turn",async()=>{
    const {ctx,send,create,state,enqueue,mutate,sendNow,mark,accepted}=setup();
    const id=await create(),first=await sendNow(id);
    const q=await enqueue(id,"q","After failure");
    expect(q.statusCode,q.body).toBe(202);
    ctx.store.conversations.ensureQuestion({workspaceId:"default",conversationId:id,requestId:"question",backendKind:"codex",
      backendSessionId:first.threadId,prompts:[{header:"Question",question:"Proceed?",options:[{label:"Yes",description:"Yes"}]}]});
    mark(first);
    await new Promise(resolve=>setTimeout(resolve,1400));
    expect(send).toHaveBeenCalledTimes(1);
    const stored=ctx.store.conversations.getQuestion("default",id,"question")!;
    ctx.store.conversations.claimQuestionReply({workspaceId:"default",conversationId:id,requestId:"question",expectedRevision:stored.revision,answers:[["Yes"]]});
    await new Promise(resolve=>setTimeout(resolve,1200));
    expect(send).toHaveBeenCalledTimes(1);
    expect(ctx.store.addPendingApproval({requestKey:"approval",workspaceId:"default",threadId:first.threadId,
      turnId:first.turnId,backendKind:"codex",method:"command",payloadJson:JSON.stringify({command:"echo fixture"})})).toBe(true);
    ctx.store.conversations.finishQuestionReply({workspaceId:"default",conversationId:id,requestId:"question",status:"resolved"});
    await new Promise(resolve=>setTimeout(resolve,1200));
    expect(send).toHaveBeenCalledTimes(1);
    expect(await state(id)).toMatchObject({paused:false,items:[{id:q.json().item.id,status:"queued"}]});
    expect(ctx.store.beginApprovalForwarding("approval","decline")).toBe(true);
    await new Promise(resolve=>setTimeout(resolve,1200));
    expect(send).toHaveBeenCalledTimes(1);
    expect(ctx.store.finishApprovalForwarding("approval","declined")).toBe(true);
    const dispatched=await accepted(id,q.json().item.id);
    const next=await enqueue(id,"next","Next");
    expect(next.statusCode,next.body).toBe(202);
    // Resume while a turn is still running does not acknowledge a future failure.
    expect((await mutate(id,{action:"pause"})).statusCode).toBe(200);
    expect((await mutate(id,{action:"resume"})).statusCode).toBe(200);
    mark(dispatched,"failed");
    await vi.waitFor(async()=>expect(await state(id)).toMatchObject({paused:true,pauseReason:"turn_failed"}),{timeout:6000,interval:100});
    expect(send).toHaveBeenCalledTimes(2);
    expect((await mutate(id,{action:"resume"})).statusCode).toBe(200);
    const final=await accepted(id,next.json().item.id);
    mark(final);
    expect(send).toHaveBeenCalledTimes(3);
  },30000);

  it.each(["reordered","legacy","different-cwd"] as const)(
    "checks a persisted %s target both when editing and before native dispatch",async variant=>{
      const {ctx,send,create,state,mutate,sendNow,mark,accepted}=setup();
      const root=ctx.env.CODEX_WORKSPACE_PATH;
      const projectId="fixture",workspaceId="default";
      ctx.store.createProject({workspaceId,id:projectId,name:"Fixture",primaryRoot:root});
      const id=await create(projectId),first=await sendNow(id);
      const scope={workspaceId,conversationId:id};
      const child=path.join(root,"nested");
      fs.mkdirSync(child);
      // Seed the actual SQLite queue, as if another host version wrote the snapshot.
      const item=ctx.store.conversationQueue.enqueue(scope,{
        actorId:"authenticated_operator",requestId:"saved",requestHash:"saved",
        generation:ctx.store.conversations.get(workspaceId,id)!.generation,
        input:{text:"Saved",fileRefs:[],artifactIds:[]},
        settings:{backend:"codex",model:"other-model",reasoningEffort:null},
        target:variant==="legacy"?{projectId,workingDir:root}:
          {checkoutRoot:root,workingDir:variant==="different-cwd"?child:root,projectId}
      });
      const edit=await mutate(id,{action:"edit",itemId:item.id,input:{text:"Edited"}});
      if(variant==="reordered"){
        expect(edit.statusCode,edit.body).toBe(200);
        mark(first);
        await accepted(id,item.id);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1]?.[0].message).toBe("Edited");
      }else{
        expect(edit.statusCode,edit.body).toBe(409);
        expect(edit.json().error).toBe("work_target_mismatch");
        mark(first);
        await vi.waitFor(async()=>expect(await state(id)).toMatchObject({
          paused:true,items:[{id:item.id,status:"failed",errorCode:"work_target_mismatch",input:{text:"Saved"}}]
        }),{timeout:10000,interval:80});
        expect(send).toHaveBeenCalledTimes(1);
      }
    },30000
  );

  it("pins attachments and file revisions, rejects stale references, and does not inherit the pending queue on Fork",async()=>{
    const {ctx,send,request,create,base,state,enqueue,mutate,sendNow,mark}=setup();
    const root=ctx.env.CODEX_WORKSPACE_PATH;
    fs.writeFileSync(path.join(root,"guide.md"),"Initial file");
    ctx.store.createProject({workspaceId:"default",id:"fixture",name:"Fixture",primaryRoot:root});
    const id=await create("fixture"),first=await sendNow(id);
    const upload=await request("POST",base(id)+"/artifacts",{fileName:"attachment.txt",contentBase64:Buffer.from("fixture").toString("base64")});
    expect(upload.statusCode,upload.body).toBe(201);
    const artifactId=upload.json().artifactId;
    const queued=await enqueue(id,"file","Review",{fileRefs:[{rootId:"primary",path:"guide.md"}],artifactIds:[artifactId]});
    expect(queued.statusCode,queued.body).toBe(202);
    const item=queued.json().item;
    expect(item.input.fileRefs[0].revision).toBeTruthy();
    expect(ctx.store.artifacts.deleteArtifact(artifactId)).toBe(false);
    expect(ctx.store.artifacts.listUnreferencedOlderThan("9999-01-01").map(a=>a.id)).not.toContain(artifactId);
    fs.writeFileSync(path.join(root,"guide.md"),"Changed");
    mark(first);
    await vi.waitFor(async()=>expect(await state(id)).toMatchObject({paused:true,items:[{id:item.id,status:"failed",errorCode:"file_ref_revision_mismatch"}]}),{timeout:6000,interval:80});
    expect(send).toHaveBeenCalledTimes(1);
    const fork=await request("POST",base(id)+"/forks",{boundary:{kind:"latest",expectedSeq:ctx.store.conversations.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:"fork"});
    expect(fork.statusCode,fork.body).toBe(201);
    expect(await state(fork.json().conversation.conversationId)).toMatchObject({items:[],revision:0});
    const archived=await request("PATCH",base(id),{expectedRevision:0,archived:true});
    expect(archived.json().error).toBe("conversation_has_pending_work");
    expect((await mutate(id,{action:"clear"})).statusCode).toBe(200);
    expect(ctx.store.artifacts.deleteArtifact(artifactId)).toBe(true);
    expect((await enqueue(id,"file","Review",{fileRefs:[{rootId:"primary",path:"guide.md"}],artifactIds:[artifactId]})).json().item.status).toBe("removed");
  },30000);

  it("rejects a Queue native admission when a Goal becomes active during backend preparation",async()=>{
    const {ctx,send,request,create,state,enqueue,sendNow,mark}=setup();
    const id=await create(),first=await sendNow(id);
    const added=await enqueue(id,"goal-race","Old queued input");
    expect(added.statusCode,added.body).toBe(202);
    const item=added.json().item;
    expect(item).not.toHaveProperty("actorId");
    const scope={workspaceId:"default",conversationId:id};
    const queued=ctx.store.conversationQueue.get(scope,item.id);
    if(!queued)throw new Error("fixture Queue row was not retained");
    expect(queued.actorId).toBe("authenticated_operator");
    let release!:()=>void;
    let entered=false;
    const pending=new Promise<void>(resolve=>{release=resolve;});
    const effects:string[]=[];
    send.mockImplementation(async input=>{
      input.beforeDispatch?.();
      effects.push(input.message);
      return {threadId:"native-"+id,turnId:"effect-"+effects.length};
    });
    send.mockImplementationOnce(async input=>{
      entered=true;
      await pending;
      input.beforeDispatch?.();
      effects.push(input.message);
      return {threadId:"native-"+id,turnId:"queued-race"};
    });
    mark(first);
    let start:PromiseLike<unknown>|undefined;
    try{
      await vi.waitFor(()=>expect(entered).toBe(true),{timeout:7000});
      start=request("POST","/api/goals/current",{action:"start",conversationId:id,objective:"New goal owns admission"}).then(response=>{
        expect(response.statusCode,response.body).toBe(200);
      });
      await vi.waitFor(()=>expect(ctx.store.getCurrentNexusGoal({workspaceId:"default",conversationId:id})?.status).toBe("active"));
      release();
      await start;
      await vi.waitFor(async()=>expect(await state(id)).toMatchObject({paused:true,items:[{id:item.id,status:"failed"}]}),{timeout:7000});
      expect(effects).toHaveLength(1);
      expect(effects[0]).toContain("New goal owns admission");
      expect(ctx.store.conversations.getSendRequest({...scope,actorId:queued.actorId,requestId:"queue:"+item.id})).toBeNull();
    }finally{
      release();
      await start;
    }
  },30000);

  it("keeps Queue and Goal admission blocked after ambiguous ordinary Task delivery, and never replays the abandoned Task notification",async()=>{
    const {ctx,send,runState,request,create,base,state,enqueue,sendNow,mark,mutate}=setup();
    const id=await create(),first=await sendNow(id);
    const added=await enqueue(id,"task-race","Queued after task");
    expect(added.statusCode,added.body).toBe(202);
    const item=added.json().item;
    // Keep Queue from taking native ownership until the Task fault is observed.
    runState.mockResolvedValue({running:true});
    mark(first);
    const taskId="746f4fdc-bd42-4dfa-8330-0971f6755e11";
    const taskIdentity={workspaceId:"default",conversationId:id,actorId:"legacy:task",requestId:"task:"+taskId+":finished"};
    ctx.store.createTask({id:taskId,workspaceId:"default",conversationId:id,command:["true"],
      commandDisplay:"true",cwd:ctx.env.CODEX_WORKSPACE_PATH,logPath:"unused",resultPath:"unused"});
    ctx.store.markTaskStarted({id:taskId,pid:process.pid});
    ctx.store.markTaskStartNotified(taskId);
    let nativeEffects=0;
    send.mockImplementationOnce(async input=>{
      expect(input.message).toContain(taskId);
      nativeEffects++;
      throw new Error("response lost after native acceptance");
    });
    ctx.store.markTaskFinished({id:taskId,status:"succeeded",exitCode:0});
    expect((await request("GET","/api/tasks/"+taskId)).statusCode).toBe(200);
    await vi.waitFor(()=>expect(ctx.store.conversations.getSendRequest(taskIdentity)).toMatchObject({status:"uncertain",generation:0}));
    runState.mockResolvedValue({running:false});
    await vi.waitFor(async()=>expect(await state(id)).toMatchObject({paused:true,items:[{id:item.id,status:"queued"}]}),{timeout:7000});
    const start=await request("POST","/api/goals/current",{action:"start",conversationId:id,objective:"Do not start during recovery"});
    expect(start.statusCode,start.body).toBe(409);
    expect(nativeEffects).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(ctx.store.conversations.requiresRecovery("default",id)).toBe(true);
    expect((await request("PATCH",base(id),{expectedRevision:0,archived:true,abandonExecution:true})).statusCode).toBe(200);
    expect(ctx.store.conversations.requiresRecovery("default",id)).toBe(true);
    expect(await state(id)).toMatchObject({paused:true,items:[]});
    expect(ctx.store.getTask(taskId)?.finishNotificationAbandonedAt).toBeTruthy();
    expect(ctx.store.getTask(taskId)?.notifiedFinishedAt).toBeUndefined();
    expect((await request("GET","/api/tasks/"+taskId)).statusCode).toBe(200);
    expect(ctx.store.conversations.getSendRequest(taskIdentity)).toMatchObject({status:"uncertain",generation:0});
    expect((await mutate(id,{action:"clear"})).statusCode).toBe(200);
    expect(nativeEffects).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await request("PATCH",base(id),{expectedRevision:1,archived:false})).statusCode).toBe(200);
    expect((await enqueue(id,"after-close","Never dispatch")).statusCode).toBe(409);
  },30000);

  it("does not retry an uncertain send and settles pending entries without replay when execution is abandoned",async()=>{
    const {ctx,send,request,create,base,state,enqueue,mutate,sendNow,mark,receipt}=setup();
    const id=await create(),first=await sendNow(id);
    const queued=await enqueue(id,"uncertain","Do not replay");
    expect(queued.statusCode,queued.body).toBe(202);
    const item=queued.json().item;
    const next=await enqueue(id,"next","Later");
    expect(next.statusCode,next.body).toBe(202);
    send.mockRejectedValueOnce(new Error("transport interrupted"));
    mark(first);
    await vi.waitFor(async()=>expect(await state(id)).toMatchObject({paused:true,items:[{id:item.id,status:"uncertain"},{id:next.json().item.id,status:"queued"}]}),{timeout:7000,interval:100});
    expect((await receipt(id,item.id)).receipt.status).toBe("uncertain");
    expect((await mutate(id,{action:"resume"})).json().error).toBe("queue_recovery_required");
    expect((await mutate(id,{action:"remove",itemId:item.id})).json().error).toBe("queue_recovery_required");
    expect((await request("PATCH",base(id),{expectedRevision:0,archived:true,abandonExecution:true})).statusCode).toBe(200);
    expect(await state(id)).toMatchObject({paused:true,items:[]});
    expect((await receipt(id,item.id)).receipt.status).toBe("uncertain");
    expect((await mutate(id,{action:"clear"})).statusCode).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect(ctx.store.conversations.listMessages("default",id,10).filter(m=>m.text==="Do not replay")).toHaveLength(1);
  },30000);

  it("uses paired-device identity, prevents concurrent duplicate enqueue and rejects execution from a revoked device",async()=>{
    const {ctx,send,request,create,queue,state,enqueue,mutate,sendNow,mark}=setup();
    const id=await create(),first=await sendNow(id);
    const pairing=await request("POST","/api/devices/pairing",{origin:"https://fixture.test"});
    const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{
      serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Fixture",platform:"android"
    }});
    expect(paired.statusCode,paired.body).toBe(201);
    const headers={authorization:"Bearer "+paired.json().token};
    const [a,b]=await Promise.all([enqueue(id,"duplicate","Review",{},headers),enqueue(id,"duplicate","Review",{},headers)]);
    expect(a.statusCode,a.body).toBe(202);expect(b.statusCode,b.body).toBe(202);
    expect(a.json().item.id).toBe(b.json().item.id);
    expect((await state(id)).items).toHaveLength(1);
    expect((await request("GET",queue(id),undefined,headers)).statusCode).toBe(200);
    expect((await request("GET",queue(id)+"/requests/duplicate",undefined,headers)).json()).toMatchObject({item:{id:a.json().item.id,status:"queued"}});
    expect((await request("GET",queue(id)+"/requests/duplicate")).json()).toEqual({error:"queue_request_not_found"});
    expect((await request("GET",queue(id)+"/requests/duplicate",undefined,{} as typeof admin)).statusCode).toBe(401);
    expect((await request("GET","/api/client/info",undefined,headers)).json().capabilities.queue).toBe(true);
    const deviceId=ctx.store.devices.listDevices()[0]!.id;
    ctx.store.devices.revokeDevice(deviceId);
    expect((await request("GET",queue(id),undefined,headers)).statusCode).toBe(401);
    mark(first);
    await vi.waitFor(async()=>expect(await state(id)).toMatchObject({paused:true,items:[{status:"failed",errorCode:"queue_actor_revoked"}]}),
      {timeout:6000,interval:80});
    expect(send).toHaveBeenCalledTimes(1);
    expect((await mutate(id,{action:"clear"})).statusCode).toBe(200);
  },30000);

  it("reconciles a lost registration response by actor and request identity without changing captured settings or re-enqueueing a removed item",async()=>{
    const {ctx,send,request,create,base,queue,state,mutate,sendNow,mark}=setup();
    const id=await create(),first=await sendNow(id);
    const settings=(await request("GET",base(id)+"/settings")).json();
    const registration={clientRequestId:"mobile-registration",input:{text:"Next"},
      expectedSettings:{...settings.effective,revision:settings.revision}};
    expect((await request("GET",queue(id)+"/requests/mobile-registration")).json()).toEqual({error:"queue_request_not_found"});
    const accepted=await request("POST",queue(id),registration);
    expect(accepted.statusCode,accepted.body).toBe(202);
    const item=accepted.json().item;
    expect(item.settings.model).toBe(ctx.store.getSettings().model);
    const changed=await request("PATCH",base(id)+"/settings",{expectedRevision:settings.revision,model:"other-model"});
    expect(changed.statusCode,changed.body).toBe(200);
    // Read-only lookup is independent of the current model and of active-list membership.
    expect((await request("GET",queue(id)+"/requests/mobile-registration")).json()).toMatchObject({item:{id:item.id,settings:item.settings}});
    expect((await request("POST",queue(id),registration)).json().item.id).toBe(item.id);
    expect((await request("POST",queue(id),{...registration,clientRequestId:"new-request"})).json())
      .toEqual({error:"queue_settings_revision_conflict"});
    expect((await request("POST",queue(id),{...registration,expectedSettings:{...registration.expectedSettings,revision:settings.revision+1}})).json())
      .toEqual({error:"client_request_id_conflict"});
    expect((await state(id)).items).toHaveLength(1);
    const removed=await mutate(id,{action:"remove",itemId:item.id});
    expect(removed.statusCode,removed.body).toBe(200);
    const receipt=(await request("GET",queue(id)+"/requests/mobile-registration")).json();
    expect(receipt).toMatchObject({item:{id:item.id,status:"removed",input:null},queue:{items:[]}});
    expect((await request("POST",queue(id),registration)).json().item.status).toBe("removed");
    expect((await state(id)).items).toEqual([]);
    mark(first);
    expect(send).toHaveBeenCalledTimes(1);
  },30000);

  it("uses the same authenticated API through the real CLI, and rejects unauthorized or duplicate mutation attempts",async()=>{
    const {ctx,send,request,create,queue,state,sendNow,mark}=setup();
    const id=await create(),first=await sendNow(id);
    const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
    const cli=async(args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,[path.resolve("scripts/cli/ops/thread-tool.mjs"),...args],{
      env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"}
    })).stdout);
    const body={clientRequestId:"cli-queue",input:{text:"Queued from CLI"}};
    const queued=await cli(["enqueue",id,"--input-json",JSON.stringify(body)]);
    expect(queued.item.status).toBe("queued");
    expect((await cli(["queue",id])).items).toMatchObject([{id:queued.item.id,input:body.input}]);
    expect((await cli(["queue-receipt",id,queued.item.id])).status).toBe("queued");
    expect((await cli(["queue-request",id,"cli-queue"])).item.id).toBe(queued.item.id);
    const paused=await cli(["edit-queue",id,"--input-json",JSON.stringify({expectedRevision:queued.queue.revision,action:"pause"})]);
    expect(paused.paused).toBe(true);
    await expect(cli(["edit-queue",id,"--input-json",JSON.stringify({expectedRevision:queued.queue.revision,action:"clear"})])).rejects.toMatchObject({code:1});
    expect((await request("GET",queue(id),undefined,{} as typeof admin)).statusCode).toBe(401);
    expect((await request("POST","/api/conversations/"+id+"/messages",{clientRequestId:"queue:"+queued.item.id,text:"Forbidden"})).statusCode).toBe(400);
    mark(first);
    expect((await state(id)).paused).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  },30000);

  it("steers a queued item atomically, rejects ineligible states, reverts on proven unsent conflict, and pauses on uncertain outcome",async()=>{
    const {ctx,send,steerTurn,activeTurn,request,create,base,state,enqueue,mutate,sendNow,mark,receipt}=setup();
    const id=await create(),first=await sendNow(id);
    activeTurn.mockResolvedValue({turnId:first.turnId});
    const one=(await enqueue(id,"s1","First queued")).json().item;
    const two=(await enqueue(id,"s2","Second queued")).json().item;
    const upload=await request("POST",base(id)+"/artifacts",{fileName:"note.txt",contentBase64:Buffer.from("hi").toString("base64")});
    expect(upload.statusCode,upload.body).toBe(201);
    const attached=(await enqueue(id,"s3","With file",{artifactIds:[upload.json().artifactId]})).json().item;

    // Attachments cannot steer
    const blockedAtt=await mutate(id,{action:"steer",itemId:attached.id});
    expect(blockedAtt.statusCode).toBe(409);
    expect(blockedAtt.json().error).toBe("steer_attachments_not_supported");

    // Non-head item can steer directly into the running turn
    const steered=await mutate(id,{action:"steer",itemId:two.id});
    expect(steered.statusCode,steered.body).toBe(200);
    expect(steerTurn).toHaveBeenCalledTimes(1);
    expect(steerTurn.mock.calls[0]![0]).toMatchObject({threadId:first.threadId,turnId:first.turnId,message:"Second queued"});
    expect(steered.json().items.map((item:any)=>item.id)).toEqual([one.id,attached.id]);
    expect((await receipt(id,two.id)).status).toBe("accepted");

    // Proven unsent race (turn finished before steer) reverts the item back to queued without pausing
    steerTurn.mockRejectedValueOnce(new BackendTurnConflictError("inactive"));
    const race=await mutate(id,{action:"steer",itemId:one.id});
    expect(race.statusCode).toBe(409);
    expect(await state(id)).toMatchObject({paused:false,items:[{id:one.id,status:"queued"},{id:attached.id,status:"queued"}]});

    // Pending approval blocks steer
    ctx.store.addPendingApproval({requestKey:"ap-steer",workspaceId:"default",threadId:first.threadId,
      turnId:first.turnId,backendKind:"codex",method:"command",payloadJson:JSON.stringify({command:"echo hi"})});
    const blockedAp=await mutate(id,{action:"steer",itemId:one.id});
    expect(blockedAp.statusCode).toBe(409);
    expect(blockedAp.json().error).toBe("steer_blocked_by_interaction");
    expect(ctx.store.beginApprovalForwarding("ap-steer","decline")).toBe(true);
    expect(ctx.store.finishApprovalForwarding("ap-steer","declined")).toBe(true);

    // Uncertain outcome after native dispatch marks the item uncertain and pauses the queue without replay
    steerTurn.mockRejectedValueOnce(new Error("response lost"));
    const uncertain=await mutate(id,{action:"steer",itemId:one.id});
    expect(uncertain.statusCode,uncertain.body).toBe(200);
    expect(uncertain.json()).toMatchObject({paused:true,pauseReason:"queue_dispatch_unconfirmed",items:[{id:one.id,status:"uncertain"},{id:attached.id,status:"queued"}]});
    expect((await receipt(id,one.id)).receipt.status).toBe("uncertain");

    mark(first);
    expect(send).toHaveBeenCalledTimes(1);
    expect(steerTurn).toHaveBeenCalledTimes(3);
  },30000);
});
