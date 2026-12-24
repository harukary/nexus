import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {afterEach,describe,expect,it,vi} from "vitest";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import {TaskExecutionService} from "../../../src/runtime/task-execution.js";

describe("owned background task execution control",()=>{
  const contexts:TestAppContext[]=[];
  const admin={authorization:"Bearer test-token"};
  afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});
  function setup(){
    const ctx=createTestApp();contexts.push(ctx);
    const request=(method:"GET"|"POST",url:string,payload?:object,headers:Record<string,string>=admin)=>
      ctx.app.inject({method,url,headers,...(payload?{payload}:{})});
    const detail=(id:string)=>"/api/system/activity/tasks/"+id;
    async function launch(source:string){
      const conversation=await request("POST","/api/conversations",{});
      expect(conversation.statusCode,conversation.body).toBe(201);
      const conversationId=conversation.json().conversationId;
      const result=await request("POST","/api/tasks",{conversationId,noGoal:true,command:[process.execPath,"-e",source]});
      expect(result.statusCode,result.body).toBe(202);
      const id=result.json().taskId as string;
      const row=ctx.store.getTask(id)!;
      await vi.waitFor(()=>expect(fs.readFileSync(row.logPath,"utf8")).toContain("fixture-ready"),{timeout:8000,interval:40});
      await vi.waitFor(async()=>expect((await request("GET",detail(id))).json().cancelAvailable).toBe(true),{timeout:8000,interval:40});
      return {id,conversationId,row};
    }
    const terminal=async(id:string,status:"succeeded"|"failed")=>{
      let data:Record<string,unknown>|undefined;
      await vi.waitFor(async()=>{
        const raw=await request("GET","/api/tasks/"+id);
        expect(raw.statusCode,raw.body).toBe(200);
        expect(raw.json().task.status).toBe(status);
        const observed=await request("GET",detail(id));
        expect(observed.statusCode,observed.body).toBe(200);
        data=observed.json();
      },{timeout:10000,interval:50});
      return data;
    };
    return {ctx,request,detail,launch,terminal};
  }

  it("cancels only the runner-owned process group, keeps acceptance distinct from observed termination, and shares the CLI/API receipt",async()=>{
    const {ctx,request,detail,launch,terminal}=setup();
    const launched=await launch('console.log("fixture-ready"); setTimeout(()=>process.exit(0),12000);');
    const id=launched.id;
    try{
      const pairing=await request("POST","/api/devices/pairing",{origin:"https://fixture.test"});
      const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{
        serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Fixture",platform:"android"
      }});
      expect(paired.statusCode,paired.body).toBe(201);
      const device={authorization:"Bearer "+paired.json().token};
      const before=await request("GET",detail(id),undefined,device);
      expect(before.statusCode,before.body).toBe(200);
      expect(before.json()).toMatchObject({kind:"background",status:"running",conversationId:launched.conversationId,cancelAvailable:true,cancelRequestedAt:null});
      expect(before.body).not.toContain(ctx.env.NEXUS_HOME);
      expect(before.body).not.toContain("fixture-ready");
      expect((await request("GET","/api/tasks/"+id,undefined,device)).statusCode).toBe(403);
      expect((await request("POST",detail(id)+"/cancel",{},{})).statusCode).toBe(401);
      expect((await request("POST",detail(id)+"/cancel",{signal:"SIGKILL"},device)).statusCode).toBe(400);
      const accepted=await request("POST",detail(id)+"/cancel",{},device);
      expect(accepted.statusCode,accepted.body).toBe(202);
      expect(accepted.json()).toMatchObject({status:"requested",task:{status:"running",cancelAvailable:false,cancelRequestedAt:expect.any(String)}});
      const requestedAt=accepted.json().task.cancelRequestedAt;
      const duplicate=await request("POST",detail(id)+"/cancel",{},device);
      expect(duplicate.json().task.cancelRequestedAt).toBe(requestedAt);
      const reopened=new TaskExecutionService({store:ctx.store,workspaceId:"default",
        logsRoot:path.join(ctx.env.NEXUS_HOME,"tasks/logs"),runsRoot:path.join(ctx.env.NEXUS_HOME,"tasks/runs")});
      expect(reopened.project(reopened.get(id)).cancelRequestedAt).toBe(requestedAt);
      const finished=await terminal(id,"failed");
      expect(finished).toMatchObject({status:"failed",failureCode:"task_cancelled",cancelAvailable:false,cancelRequestedAt:requestedAt,durationMs:expect.any(Number)});
      expect(ctx.store.getTask(id)?.lastError).toBe("task_cancelled");
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const cli=async(action:string)=>JSON.parse((await promisify(execFile)(path.resolve("bin/nexus"),["task",action,id],{
        env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"}
      })).stdout);
      expect(await cli("inspect")).toMatchObject({id,status:"failed",failureCode:"task_cancelled"});
      expect(await cli("cancel")).toMatchObject({status:"requested",task:{id,status:"failed",cancelRequestedAt:requestedAt}});
      const log=await request("GET",detail(id)+"/logs?tail=120",undefined,device);
      expect(log.statusCode,log.body).toBe(200);
      expect(log.json().content).toContain("fixture-ready");
      expect(log.headers["cache-control"]).toBe("no-store");
    }finally{
      const row=ctx.store.getTask(id);
      if(row?.status==="running"){await request("POST",detail(id)+"/cancel",{});await terminal(id,"failed").catch(()=>undefined);}
    }
  },30000);

  it("leaves an ignored cancellation requested and does not mislabel a later natural success",async()=>{
    const {ctx,request,detail,launch,terminal}=setup();
    const {id,row}=await launch('process.on("SIGTERM",()=>{console.log("signal-observed");setTimeout(()=>process.exit(0),900);}); console.log("fixture-ready"); setTimeout(()=>process.exit(0),12000);');
    try{
      const accepted=await request("POST",detail(id)+"/cancel",{});
      expect(accepted.statusCode,accepted.body).toBe(202);
      await vi.waitFor(()=>expect(fs.readFileSync(row.logPath,"utf8")).toContain("signal-observed"),{timeout:5000,interval:30});
      const active=await request("GET",detail(id));
      expect(active.json()).toMatchObject({status:"running",cancelRequestedAt:expect.any(String),cancelAvailable:false});
      const finished=await terminal(id,"succeeded");
      expect(finished).toMatchObject({status:"succeeded",failureCode:null,cancelRequestedAt:expect.any(String),exitCode:0});
      expect(fs.readFileSync(row.logPath,"utf8").match(/signal-observed/g)).toHaveLength(1);
      expect(ctx.store.getTask(id)?.lastError).toBeUndefined();
    }finally{
      if(ctx.store.getTask(id)?.status==="running"){await request("POST",detail(id)+"/cancel",{});await terminal(id,"succeeded").catch(()=>undefined);}
    }
  },30000);

  it("passes the actual Thread and independent execution identity to runner-owned children",async()=>{
    const {launch,terminal}=setup();
    const result=await launch('console.log("fixture-ready",JSON.stringify([process.env.NEXUS_CONVERSATION_ID,process.env.NEXUS_WORKSPACE_ID,process.env.NEXUS_EXECUTION_ID]));setTimeout(()=>process.exit(0),1200);');
    const log=fs.readFileSync(result.row.logPath,"utf8");
    expect(log).toContain(JSON.stringify([result.conversationId,"default",result.id]));
    await terminal(result.id,"succeeded");
  },15000);

  it("resolves the owning Thread through the actual CLI inside a runner-owned child",async()=>{
    const {ctx,request,terminal}=setup();
    const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
    fs.writeFileSync(path.join(ctx.env.NEXUS_HOME,".env.secret"),"GATEWAY_AUTH_TOKEN=test-token\n",{mode:0o600});
    const created=await request("POST","/api/conversations",{title:"Child host fixture"});
    expect(created.statusCode).toBe(201);
    const conversationId=created.json().conversationId;
    const code=`const {execFileSync}=require("node:child_process");
      const thread=execFileSync(${JSON.stringify(path.resolve("bin/nexus"))},["thread","current"],{encoding:"utf8",timeout:10000}).trim();
      console.log(JSON.stringify({thread,home:process.env.NEXUS_HOME,context:process.env.NEXUS_CONTEXT_HOME,
        repo:process.env.NEXUS_REPO_ROOT,workspace:process.env.NEXUS_WORKSPACE_DIR,origin:process.env.NEXUS_BASE_URL,
        execution:process.env.NEXUS_EXECUTION_ID,secretPresent:Boolean(process.env.GATEWAY_AUTH_TOKEN)}));`;
    const launched=await request("POST","/api/tasks",{conversationId,noGoal:true,
      cwd:ctx.env.CODEX_WORKSPACE_PATH,command:[process.execPath,"-e",code]});
    expect(launched.statusCode,launched.body).toBe(202);
    const id=launched.json().taskId as string;
    await terminal(id,"succeeded");
    expect(JSON.parse(fs.readFileSync(ctx.store.getTask(id)!.logPath,"utf8").trim())).toEqual({
      thread:conversationId,home:ctx.env.NEXUS_HOME,context:ctx.env.NEXUS_CONTEXT_HOME,
      repo:ctx.env.NEXUS_HOME,workspace:ctx.env.CODEX_WORKSPACE_PATH,origin,
      execution:id,secretPresent:false
    });
  },20000);

  it("never signals a legacy stored PID and rejects a forged run directory",async()=>{
    const {ctx,request,detail}=setup();
    const root=path.join(ctx.env.NEXUS_HOME,"tasks/runs");
    const make=(id:string,resultPath:string,workspaceId="default")=>{
      ctx.store.createTask({id,workspaceId,conversationId:"missing",command:["fixture"],commandDisplay:"fixture",
        cwd:ctx.env.NEXUS_HOME,status:"running",pid:process.pid,logPath:path.join(ctx.env.NEXUS_HOME,"tasks/logs",id+".log"),resultPath});
    };
    const legacy=randomUUID(),legacyDir=path.join(root,legacy);
    fs.mkdirSync(legacyDir,{mode:0o700});make(legacy,path.join(legacyDir,"result.json"));
    expect((await request("POST",detail(legacy)+"/cancel",{})).statusCode).toBe(409);
    expect(fs.existsSync(path.join(legacyDir,"cancel.request"))).toBe(false);
    const external=path.join(ctx.env.NEXUS_HOME,"external-fixture");
    fs.mkdirSync(external,{mode:0o700});fs.writeFileSync(path.join(external,"cancel.ready"),"");
    const linked=randomUUID();fs.symlinkSync(external,path.join(root,linked));make(linked,path.join(root,linked,"result.json"));
    expect((await request("POST",detail(linked)+"/cancel",{})).statusCode).toBe(409);
    expect(fs.existsSync(path.join(external,"cancel.request"))).toBe(false);
    const foreign=randomUUID();make(foreign,path.join(root,foreign,"result.json"),"foreign");
    expect((await request("POST",detail(foreign)+"/cancel",{})).statusCode).toBe(404);
  });
});
