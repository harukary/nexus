import fs from "node:fs";
import path from "node:path";
import {describe,expect,it,vi} from "vitest";
// Exercise the shared client over real HTTP without importing client code into
// the server's TypeScript build.
import {createTestApp} from "../../helpers/createTestApp.js";
import {CronRuntime} from "../../../src/runtime/cron-runtime.js";
import {NexusApiClient} from "../../../apps/packages/client/src/client.js";

describe("mobile clients connected to independent hosts",()=>{
  it("isolates credentials, overlapping project/Thread identities, sends, schedules and revocation over real HTTP",async()=>{
    const contexts=[];
    const thread="conv_fixture_shared",projectId="fixture-shared";
    async function setup(name){
      const send=vi.fn(async()=>({threadId:"same-native",turnId:"same-turn"}));
      const ctx=createTestApp({
        backend:{sendUserMessage:send,getThreadRunState:async()=>({running:false})},
        createCronRuntime:deps=>new CronRuntime({...deps,enabled:false,workspaceId:"default",sendConversationMessage:async()=>{throw new Error("Unexpected automatic dispatch");}})
      });
      contexts.push(ctx);
      const root=ctx.env.CODEX_WORKSPACE_PATH;
      fs.writeFileSync(path.join(root,"README.md"),name+" file\n");
      ctx.store.createProject({workspaceId:"default",id:projectId,name:name+" project",primaryRoot:root});
      ctx.store.conversations.ensure("default",thread);
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const req=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:{authorization:"Bearer test-token"},payload:{origin}});
      expect(req.statusCode).toBe(201);
      const {serverId,code}=req.json();
      const publicClient=new NexusApiClient({origin,allowLoopbackHttp:true});
      const pair=await publicClient.pairDevice({serverId,code,deviceName:"Fixture phone",platform:"android"});
      const unauthorized=vi.fn();
      const client=new NexusApiClient({origin,allowLoopbackHttp:true,token:pair.token,onUnauthorized:unauthorized});
      return {ctx,origin,serverId,pair,client,send,unauthorized};
    }
    try{
      const a=await setup("Alpha"),b=await setup("Beta");
      expect(a.serverId).not.toBe(b.serverId);
      expect(a.pair.deviceId).not.toBe(b.pair.deviceId);
      const foreign=new NexusApiClient({origin:b.origin,allowLoopbackHttp:true,token:a.pair.token});
      await expect(foreign.getClientInfo()).rejects.toMatchObject({kind:"unauthenticated"});
      const [ai,bi]=await Promise.all([a.client.getClientInfo(),b.client.getClientInfo()]);
      expect(ai).toMatchObject({serverId:a.serverId,actor:{kind:"device",deviceId:a.pair.deviceId}});
      expect(bi).toMatchObject({serverId:b.serverId,actor:{kind:"device",deviceId:b.pair.deviceId}});
      const source={kind:"project",projectId,rootId:"primary"};
      const [ap,bp,af,bf]=await Promise.all([a.client.listProjects(),b.client.listProjects(),a.client.readFileContent(source,"README.md"),b.client.readFileContent(source,"README.md")]);
      expect(ap.projects).toEqual([expect.objectContaining({id:projectId,name:"Alpha project"})]);
      expect(bp.projects).toEqual([expect.objectContaining({id:projectId,name:"Beta project"})]);
      expect(af.lines).toContain("Alpha file");
      expect(bf.lines).toContain("Beta file");
      const [at,bt]=await Promise.all([a.client.getConversation(thread),b.client.getConversation(thread)]);
      await Promise.all([a.client.patchConversation(thread,{expectedRevision:at.attrRevision,title:"Alpha Thread"}),b.client.patchConversation(thread,{expectedRevision:bt.attrRevision,title:"Beta Thread"})]);
      const payload={clientRequestId:"same-request"};
      const [as,bs]=await Promise.all([a.client.sendMessage(thread,{...payload,text:"Alpha input"}),b.client.sendMessage(thread,{...payload,text:"Beta input"})]);
      expect(as.status).toBe("accepted");
      expect(bs.status).toBe("accepted");
      expect(await a.client.sendMessage(thread,{...payload,text:"Alpha input"})).toMatchObject({turnId:as.turnId});
      expect(a.send).toHaveBeenCalledOnce();
      expect(b.send).toHaveBeenCalledOnce();
      const [am,bm]=await Promise.all([a.client.getSnapshot(thread),b.client.getSnapshot(thread)]);
      expect(am.conversation.title).toBe("Alpha Thread");
      expect(bm.conversation.title).toBe("Beta Thread");
      const [ahistory,bhistory]=await Promise.all([a.client.getTimeline(thread),b.client.getTimeline(thread)]);
      const inputs=page=>page.blocks.flatMap(block=>block.parts.filter(part=>part.kind==="message"&&part.message.direction==="inbound").map(part=>part.message.text));
      expect(inputs(ahistory)).toEqual(["Alpha input"]);
      expect(inputs(bhistory)).toEqual(["Beta input"]);
      const job=await a.client.createScheduledTask({name:"Alpha schedule",enabled:false,schedule:{kind:"every",everySec:60},message:"Fixture only",deleteAfterRun:false,conversationId:thread});
      expect(await a.client.getScheduledTask(job.id)).toMatchObject({id:job.id,enabled:false,message:"Fixture only"});
      const schedules=await a.client.listScheduledTasks(thread);
      expect(schedules).toMatchObject([{id:job.id,configVersion:job.configVersion,conditional:false}]);
      expect(schedules[0].message).toBeUndefined();
      expect(schedules[0].probe).toBeUndefined();
      const changed=await a.client.updateScheduledTask(job.id,{name:job.name,enabled:false,schedule:job.schedule,
        message:"Edited fixture",deleteAfterRun:false,expectedConfigVersion:job.configVersion});
      expect(changed.message).toBe("Edited fixture");
      await expect(a.client.updateScheduledTask(job.id,{name:job.name,enabled:false,schedule:job.schedule,
        message:"Stale fixture",deleteAfterRun:false,expectedConfigVersion:job.configVersion})).rejects.toMatchObject({statusCode:409});
      expect((await a.client.getAutomation(job.id)).revision).toBe(changed.configVersion);
      expect(await b.client.listScheduledTasks()).toEqual([]);
      await expect(b.client.getScheduledTask(job.id)).rejects.toMatchObject({kind:"not_found"});
      const [ah,bh]=await Promise.all([a.client.getSystemActivity(),b.client.getSystemActivity()]);
      expect(ah.jobs.map(j=>j.id)).toEqual([job.id]);
      expect(bh.jobs).toEqual([]);
      expect(ah.cronEnabled).toBe(false);
      expect(bh.cronEnabled).toBe(false);
      const [automationsA,automationsB]=await Promise.all([a.client.listAutomations(),b.client.listAutomations()]);
      expect(automationsA).toMatchObject([{id:job.id,trigger:{kind:"schedule"},permissions:{manage:true}}]);
      expect(automationsA[0].action.prompt).toBeUndefined();
      expect(automationsB).toEqual([]);
      await expect(b.client.getAutomation(job.id)).rejects.toMatchObject({kind:"not_found"});
      const detail=await a.client.getAutomation(job.id);
      expect(detail.action.prompt).toBe("Edited fixture");
      const enabled=await a.client.setAutomationEnabled(job.id,true,detail.revision);
      expect(enabled.enabled).toBe(true);
      await expect(a.client.setAutomationEnabled(job.id,false,detail.revision)).rejects.toMatchObject({statusCode:409});
      expect(await a.client.deleteAutomation(job.id,enabled.revision)).toEqual({status:"removed"});
      expect(await a.client.revokeSelf()).toMatchObject({status:"revoked",deviceId:a.pair.deviceId});
      await expect(a.client.getClientInfo()).rejects.toMatchObject({kind:"unauthenticated"});
      expect(a.unauthorized).toHaveBeenCalledOnce();
      expect(b.unauthorized).not.toHaveBeenCalled();
      expect(await b.client.getConversation(thread)).toMatchObject({title:"Beta Thread"});
      expect(await b.client.getHostDevices()).toMatchObject({currentDeviceId:b.pair.deviceId});
    }finally{
      for(const ctx of contexts.reverse())await ctx.close();
    }
  },30000);
});
