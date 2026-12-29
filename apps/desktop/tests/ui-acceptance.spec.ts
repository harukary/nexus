import { _electron as electron, test, expect, type Page, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { NexusApiClient } from "@nexus/client/client";

type Host={name:string;origin:string;serverId:string;qrPayload:string;rootId:string};
type Counts={requests:number;navigation:number;mutations:number};
type Measurement={startupMs:number;startup:Counts;visible:{projects:number;threads:number;activity:number};creationMs:number;creation:Counts;actions:number;dialogs:number;reopenMs:number;draftPreserved:boolean};
const before=process.env.NEXUS_DESKTOP_BASELINE_EXECUTABLE;
const after=process.env.NEXUS_DESKTOP_CANDIDATE_EXECUTABLE;

test("measure installed workspace redesign and isolated Host outage",async()=>{
  test.skip(!before&&!after,"Requires an explicit baseline or candidate macOS executable");
  test.setTimeout(180000);
  const results:Record<string,Measurement>={};
  for(const [variant,executablePath] of [["before",before],["after",after]] as const){
    if(!executablePath)continue;
    const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-acceptance-"));
    const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{
      cwd:resolve("../.."),env:{...process.env,NEXUS_DESKTOP_FIXTURE_ACCEPTANCE:"1"},stdio:["pipe","pipe","pipe"]
    });
    const lines=createInterface({input:fixture.stdout!});
    let stderr="",app:ElectronApplication|undefined,requestId=0;
    fixture.stderr!.on("data",data=>{stderr=(stderr+String(data)).slice(-2000);});
    const control=(host:string,action:"counts"|"offline"|"online")=>new Promise<Counts>((res,rej)=>{
      const id=++requestId;
      const timer=setTimeout(()=>{lines.off("line",receive);rej(new Error("Fixture control timeout"));},5000);
      const receive=(line:string)=>{if(!line.startsWith("NEXUS_ACCEPTANCE "))return;const r=JSON.parse(line.slice(17));if(r.id!==id)return;clearTimeout(timer);lines.off("line",receive);res(r.counts);};
      lines.on("line",receive);fixture.stdin!.write(JSON.stringify({id,host,action})+"\n");
    });
    const counts=async()=>{const [a,b]=await Promise.all([control("Alpha","counts"),control("Beta","counts")]);return {requests:a.requests+b.requests,navigation:a.navigation+b.navigation,mutations:a.mutations+b.mutations};};
    const delta=(a:Counts,b:Counts)=>({requests:b.requests-a.requests,navigation:b.navigation-a.navigation,mutations:b.mutations-a.mutations});
    const launch=async()=>{
      app=await electron.launch({executablePath,args:["--user-data-dir="+profile]});
      const page=await app.firstWindow();
      await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(1280,760));
      await expect.poll(()=>page.evaluate(()=>innerWidth)).toBe(1280);
      return page;
    };
    const ready=async(page:Page)=>{
      await expect(page.getByRole("button",{name:"Add project on Alpha",exact:true})).toBeVisible({timeout:30000});
      await expect(page.getByRole("button",{name:"Add project on Beta",exact:true})).toBeVisible({timeout:30000});
      await expect(page.getByRole("button",{name:"Alpha project",exact:true})).toBeVisible();
      await expect(page.getByRole("button",{name:"Beta project",exact:true})).toBeVisible();
    };
    try{
      const [alpha,beta]=await new Promise<Host[]>((res,rej)=>{
        const timer=setTimeout(()=>rej(new Error("Fixture startup timed out: "+stderr)),30000);
        lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
        fixture.once("exit",code=>{clearTimeout(timer);rej(new Error("Fixture exited: "+code+" "+stderr));});
        fixture.once("error",error=>{clearTimeout(timer);rej(error);});
      });
      const client=new NexusApiClient({origin:alpha.origin,allowLoopbackHttp:true,token:"test-token"});
      let page=await launch();
      await page.getByRole("button",{name:"Connect a host",exact:true}).click();
      for(const host of [alpha,beta]){
        await page.getByLabel("Connection name").fill(host.name);
        await page.getByLabel("Pairing JSON").fill(host.qrPayload);
        await page.getByRole("button",{name:"Connect host",exact:true}).click();
        await expect(page.locator('.status-host[title="'+host.name+' · connected"]')).toBeVisible({timeout:15000});
      }
      await page.getByRole("button",{name:"Projects",exact:true}).click();
      await ready(page);
      await app!.close();app=undefined;

      // Same fixture and viewport; cold launch after pairing, no selected thread.
      const initial=await counts(),started=performance.now();
      page=await launch();await ready(page);
      if(variant==="after"){await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();await page.locator(".activity-view").getByRole("tab",{name:/^Unread/}).click();await expect(page.locator(".activity-row").first()).toBeVisible();}
      else await expect(page.locator(".thread-row").first()).toBeVisible();
      const startupMs=Math.round(performance.now()-started);
      // Fixed settling interval after ready; includes actual transport requests.
      await page.waitForTimeout(1000);
      const startup=delta(initial,await counts());
      const visible=await page.evaluate(()=>{
        const inside=(selector:string,area:string)=>{
          const bounds=document.querySelector(area)?.getBoundingClientRect();if(!bounds)return 0;
          return [...document.querySelectorAll(selector)].filter(node=>{
            const r=node.getBoundingClientRect();return r.width>0&&r.height>0&&r.top>=bounds.top&&r.bottom<=bounds.bottom;
          }).length;
        };
        return {projects:inside(".project-row",".sidebar-scroll"),threads:inside(".thread-row",".sidebar-scroll"),activity:inside(".activity-row",".activity-view")};
      });
      await page.screenshot({path:"test-results/acceptance-"+variant+"-initial.png"});

      if(variant==="after")await page.keyboard.press("Escape");
      // Global creation chooses the same Host, Project, feature worktree.
      const beforeCreation=await counts(),creationStart=performance.now();
      let actions=0,dialogs=1;
      await page.keyboard.press("Meta+N");actions++;
      await page.getByLabel("New thread host").selectOption(alpha.serverId);actions++;
      await page.getByLabel("New thread project").selectOption("fixture");actions++;
      if(variant==="before"){
        await page.getByRole("button",{name:"Continue",exact:true}).click();actions++;dialogs++;
      }
      await page.getByLabel("Worktree").selectOption(alpha.rootId);actions++;
      await page.getByRole("button",{name:"Create thread",exact:true}).click();actions++;
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const composer=page.getByLabel("Message",{exact:true});
      await expect(composer).toBeEnabled();
      const creationMs=Math.round(performance.now()-creationStart);
      await page.waitForTimeout(1000);
      const creation=delta(beforeCreation,await counts());
      const created=(await client.listNavigation({projectId:"fixture",limit:30})).conversations.find(c=>!c.title);
      expect(created).toBeDefined();
      expect((await client.getSnapshot(created!.conversationId)).workTarget?.rootId).toBe(alpha.rootId);

      // Switch away and return without modifying the source conversation.
      await composer.fill("Unsent acceptance draft");
      const newThread=page.locator(".sidebar .thread-row").filter({hasText:/^New thread$/});
      await expect(newThread).toBeVisible();
      if(variant==="after"){
        await page.locator(".sidebar").getByRole("button",{name:"Expand Beta project",exact:true}).click();
      }
      const reopenStart=performance.now();
      await page.locator(".sidebar").getByRole("button",{name:"Beta completed answer",exact:true}).click();
      await expect(page.locator(".message.assistant")).toContainText("Beta completed answer output");
      await newThread.click();
      await expect(composer).toHaveValue("Unsent acceptance draft");
      const reopenMs=Math.round(performance.now()-reopenStart);
      results[variant]={startupMs,startup,visible,creationMs,creation,actions,dialogs,reopenMs,draftPreserved:true};

      if(variant==="after"){
        const beforeOutage=await control("Alpha","counts");
        await control("Alpha","offline");
        // Drive a real failed connection check on the isolated relay; no
        // renderer stubs, no disabled Wi-Fi or real-daemon changes.
        await page.locator(".host-section").filter({hasText:"Alpha"}).getByTitle("Check host",{exact:true}).click();
        await expect(page.locator(".thread-scope-status")).toContainText("Offline",{timeout:30000});
        await expect(composer).toHaveValue("Unsent acceptance draft");
        await expect(composer).toBeDisabled();
        await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
        await expect(page.locator(".activity-status")).toContainText("Alpha");
        await page.locator(".activity-view").getByRole("tab",{name:/^Unread/}).click();
        await expect(page.locator(".activity-row").filter({hasText:"Beta steered answer"})).toBeVisible();
        await control("Alpha","online");
        await page.keyboard.press("Escape");
        await page.locator(".host-section").filter({hasText:"Alpha"}).getByTitle("Check host",{exact:true}).click();
        await expect(page.getByRole("button",{name:"Add project on Alpha",exact:true})).toBeEnabled({timeout:30000});
        await newThread.click();
        await expect(composer).toHaveValue("Unsent acceptance draft");
        const recovered=await control("Alpha","counts");
        expect(recovered.mutations).toBe(beforeOutage.mutations);
        await page.screenshot({path:"test-results/acceptance-recovered.png"});
        console.log("NEXUS_OUTAGE "+JSON.stringify({isolatedHost:"Alpha",otherHost:"Beta",draftPreserved:true,mutations:0}));
      }
      console.log("NEXUS_MEASUREMENT "+JSON.stringify({variant,...results[variant]}));
    }finally{
      if(app)await app.close();
      lines.close();fixture.stdin?.end();
      const finished=new Promise<void>(resolve=>{if(fixture.exitCode!==null||fixture.signalCode!==null)resolve();else fixture.once("exit",()=>resolve());});
      const terminate=setTimeout(()=>fixture.kill("SIGTERM"),5000);
      await finished;clearTimeout(terminate);await rm(profile,{recursive:true,force:true});
    }
  }
});
