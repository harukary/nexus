import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {describe,expect,it} from "vitest";
import {ChromeProfiles} from "../../scripts/cli/browser/chrome-profiles.mjs";
import {browserSessionIdentity,type BrowserScope} from "../../scripts/cli/browser/browser-scope.mjs";
import {BrowserSession,maintainBrowserSessions} from "../../scripts/cli/browser/browser-session.mjs";
import {parseBrowserInvocation,validatePageCommand} from "../../scripts/cli/browser/browser-command.mjs";
import {createBrowserOwnerPolicy} from "../../src/runtime/browser-maintenance.js";
import {ConversationService} from "../../src/conversations/service.js";
import {createTestStore} from "../helpers/createTestStore.js";

const enabled=process.platform==="darwin"&&process.env.NEXUS_REAL_BROWSER_MAINTENANCE_E2E==="1"&&fs.existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
const ws="default";
type Tab={targetId:string;keep:string};

describe.skipIf(!enabled)("Browser maintenance live with durable owners",()=>{
  it("keeps running work live, throttles an idle Thread and closes only terminal execution targets",async()=>{
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-browser-maintenance-live-")));
    const store=createTestStore();
    const manager=new ChromeProfiles(home);
    const service=new ConversationService({store,workspaceId:ws,forward:async()=>{throw Error("unexpected send");}});
    const withOwner=createBrowserOwnerPolicy({store,workspaceId:ws,service,agent:{getThreadRunState:async()=>({running:false})}});
    const thread:BrowserScope={kind:"thread",workspaceId:ws,conversationId:"thread"};
    const task:BrowserScope={kind:"execution",workspaceId:ws,conversationId:"parent",executionId:"task"};
    const manual:BrowserScope={kind:"manual",name:"manual"};
    const scopes=[thread,task,manual];
    const receipt={workspaceId:ws,conversationId:"thread",actorId:"operator",requestId:"r"};
    store.conversations.reserveSend({...receipt,requestHash:"r"});
    store.conversations.acceptedSend({...receipt,origin:"human",inputKey:"r",text:"fixture",backendKind:"codex",
      backendSessionId:"native",turnId:"turn",mode:"start"});
    store.conversations.ensure(ws,"parent");
    store.createTask({id:"task",workspaceId:ws,conversationId:"parent",command:["true"],commandDisplay:"true",cwd:home,
      logPath:path.join(home,"task.log"),resultPath:path.join(home,"task.result")});
    store.markTaskStarted({id:"task",pid:process.pid});
    const mark=(status:"completed"|"interrupted")=>store.conversations.markTurn({
      workspaceId:ws,backendKind:"codex",backendSessionId:"native",turnId:"turn",status
    });
    async function run(scope:BrowserScope,...argv:string[]){
      const parsed=parseBrowserInvocation(argv);
      return new BrowserSession(browserSessionIdentity(home,scope,"nexus"),parsed.options,scope)
        .execute(validatePageCommand(parsed.argv,parsed.options));
    }
    const tabs=async(scope:BrowserScope)=>(await run(scope,"tab","list")).data as {tabs:Tab[]};
    const sweep=()=>maintainBrowserSessions(home,{idleMs:0,withOwner});
    try{
      await manager.login("nexus");await manager.stop("nexus");
      await run(thread,"open","about:blank");
      await run(thread,"tab","new","about:blank");
      await run(task,"open","about:blank");
      await run(manual,"open","about:blank");
      expect((await manager.status("nexus")).activeSessions).toBe(3);
      expect(await sweep()).toMatchObject({throttled:0,closed:0,failures:0});
      expect((await tabs(thread)).tabs.map(t=>t.keep)).toEqual(["live","live"]);
      mark("completed");
      expect(await sweep()).toMatchObject({throttled:1,closed:0,failures:0});
      expect((await tabs(thread)).tabs.map(t=>t.keep)).toEqual(["throttled","throttled"]);
      expect((await tabs(task)).tabs.map(t=>t.keep)).toEqual(["live"]);
      expect((await tabs(manual)).tabs.map(t=>t.keep)).toEqual(["live"]);
      expect(await sweep()).toMatchObject({throttled:0,closed:0,failures:0});
      await run(thread,"get","title");
      expect((await tabs(thread)).tabs.map(t=>t.keep).sort()).toEqual(["live","throttled"]);
      const image=(await run(task,"screenshot","fixture.png")).data as {path:string};
      store.markTaskFinished({id:"task",status:"succeeded",exitCode:0});
      expect(await sweep()).toMatchObject({throttled:1,closed:1,failures:0});
      expect((await run(task,"status")).status).toBe("absent");
      expect(fs.readFileSync(image.path).subarray(0,8).toString("hex")).toBe("89504e470d0a1a0a");
      expect((await manager.status("nexus")).activeSessions).toBe(2);
      store.conversations.delete(ws,"thread",0);
      expect(await sweep()).toMatchObject({throttled:0,closed:1,failures:0});
      expect((await run(thread,"status")).status).toBe("absent");
      expect((await tabs(manual)).tabs.map(t=>t.keep)).toEqual(["live"]);
      // Simulate the one-hour boundary using the isolated fixture's private
      // metadata; do not wait an hour or modify any real account/session.
      const firstManual=(await tabs(manual)).tabs[0]!.targetId;
      const secondManual=((await run(manual,"tab","new","about:blank")).data as {targetId:string}).targetId;
      const manualFile=path.join(home,"browser","sessions",browserSessionIdentity(home,manual,"nexus").session,"state.json");
      const age=(id:string)=>{
        const state=JSON.parse(fs.readFileSync(manualFile,"utf8"));
        state.targetLastUsedAt[id]=Date.now()-60*60_000-1000;
        fs.writeFileSync(manualFile,JSON.stringify(state));
      };
      age(firstManual);
      // Inventory and status do not extend the expired tab's clock.
      await run(manual,"status");await tabs(manual);
      expect(await sweep()).toMatchObject({closed:0,failures:0});
      expect((await tabs(manual)).tabs.map(t=>t.targetId)).toEqual([secondManual]);
      expect((await manager.status("nexus")).activeSessions).toBe(1);
      age(secondManual);
      expect(await sweep()).toMatchObject({closed:1,failures:0});
      expect((await run(manual,"status")).status).toBe("absent");
      expect(await manager.status("nexus")).toMatchObject({status:"stopped",activeSessions:0});
      await manager.stop("nexus");await manager.remove("nexus",true);
    }finally{
      let safe=true;
      for(const scope of scopes){try{await run(scope,"close");}catch{safe=false;}}
      try{
        const status=await manager.status("nexus");
        if(status.status!=="absent"){
          if(status.activeSessions||status.status==="error")safe=false;
          else{await manager.stop("nexus");await manager.remove("nexus",true);}
        }
      }catch{safe=false;}
      store.close();
      if(safe)fs.rmSync(home,{recursive:true,force:true});
      else console.warn("Isolated browser maintenance fixture retained: cleanup not confirmed.");
    }
  },180_000);
});
