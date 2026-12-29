import { _electron as electron, test, expect, type ElectronApplication, type Locator } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;serverId:string;qrPayload:string};
type Counts={requests:number;navigation:number;mutations:number};
async function bounds(locator:Locator){
  const box=await locator.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}
async function unchanged(locator:Locator,before:Awaited<ReturnType<typeof bounds>>){
  const after=await bounds(locator);
  for(const key of ["x","y","width","height"] as const)expect(Math.abs(after[key]-before[key]),key).toBeLessThanOrEqual(1);
}

test("same-data refresh and isolated Host outage preserve the visible workspace",async()=>{
  test.setTimeout(120000);
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-stable-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{
    cwd:resolve("../.."),env:{...process.env,NEXUS_DESKTOP_FIXTURE_ACCEPTANCE:"1"},stdio:["pipe","pipe","pipe"]
  });
  const lines=createInterface({input:fixture.stdout!});
  let app:ElectronApplication|undefined,stderr="",requestId=0;
  fixture.stderr!.on("data",data=>{stderr=(stderr+String(data)).slice(-2000);});
  const control=(host:string,action:"counts"|"offline"|"online")=>new Promise<Counts>((res,rej)=>{
    const id=++requestId;
    const timer=setTimeout(()=>{lines.off("line",receive);rej(new Error("Fixture control timeout"));},5000);
    const receive=(line:string)=>{if(!line.startsWith("NEXUS_ACCEPTANCE "))return;const value=JSON.parse(line.slice(17));if(value.id!==id)return;clearTimeout(timer);lines.off("line",receive);res(value.counts);};
    lines.on("line",receive);fixture.stdin!.write(JSON.stringify({id,host,action})+"\n");
  });
  try{
    const hosts=await new Promise<Host[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out: "+stderr)),30000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
      fixture.once("exit",code=>{clearTimeout(timer);rej(new Error("Fixture exited: "+code+" "+stderr));});
      fixture.once("error",error=>{clearTimeout(timer);rej(error);});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(1280,760));
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    for(const host of hosts){
      await page.getByLabel("Connection name").fill(host.name);
      await page.getByLabel("Pairing JSON").fill(host.qrPayload);
      await page.getByRole("button",{name:"Connect host",exact:true}).click();
      await expect(page.locator('.status-host[title="'+host.name+' · connected"]')).toBeVisible({timeout:15000});
    }
    await page.getByRole("button",{name:"Projects",exact:true}).click();
    await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
    const activity=page.locator(".activity-view");
    await activity.getByRole("tab",{name:/^Unread/}).click();
    const alpha=activity.getByRole("button",{name:/Alpha completed answer/});
    const beta=activity.getByRole("button",{name:/Beta completed answer/});
    await expect(alpha).toBeVisible();
    await expect(beta).toBeVisible();
    const aBounds=await bounds(alpha),bBounds=await bounds(beta);
    await beta.focus();
    const navBefore=await control("Alpha","counts");
    // A click is dispatched without moving focus, as for a keyboard shortcut or polling.
    await activity.getByRole("button",{name:"Refresh activity",exact:true}).evaluate((node:HTMLButtonElement)=>node.click());
    await expect.poll(async()=> (await control("Alpha","counts")).navigation).toBeGreaterThan(navBefore.navigation);
    await expect(activity.locator(".activity-status")).toHaveText("");
    await unchanged(alpha,aBounds);
    await unchanged(beta,bBounds);
    await expect(beta).toBeFocused();

    const hostAlpha=page.locator(".host-section").filter({hasText:"Alpha"});
    const check=hostAlpha.getByTitle("Check host",{exact:true});
    const mutations=(await control("Alpha","counts")).mutations;
    // The panel covers the navigator, so it closes for the host check.
    await page.keyboard.press("Escape");
    await control("Alpha","offline");
    await check.click();
    await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
    await activity.getByRole("tab",{name:/^Unread/}).click();
    await expect(activity.locator(".activity-status")).toContainText("Alpha");
    await expect(alpha).toBeVisible();
    await unchanged(alpha,aBounds);
    await unchanged(beta,bBounds);
    await page.keyboard.press("Escape");
    await control("Alpha","online");
    await check.click();
    await expect(hostAlpha.getByRole("button",{name:"Add project on Alpha"})).toBeEnabled();
    await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
    await activity.getByRole("tab",{name:/^Unread/}).click();
    await expect(activity.locator(".activity-status")).not.toContainText("Alpha");
    await unchanged(beta,bBounds);

    await alpha.click();
    await expect(page.locator(".message.assistant")).toContainText("Alpha completed answer output");
    const composer=page.getByLabel("Message",{exact:true});
    await expect(composer).toBeEnabled();
    await composer.fill("Unsent stability draft");
    await page.getByRole("button",{name:"View checkout changes",exact:true}).click();
    const inspector=page.locator(".inspector");
    await expect(inspector).toContainText("Git for the entire checkout");
    const timeline=page.locator(".timeline");
    const threadBounds=await bounds(timeline),inspectorBounds=await bounds(inspector),composerBounds=await bounds(composer);
    const scroll=await timeline.evaluate(node=>node.scrollTop);
    await control("Alpha","offline");
    await check.click();
    await expect(page.locator(".thread-scope-status")).toContainText("Offline · synced ");
    await expect(page.locator(".message.assistant")).toContainText("Alpha completed answer output");
    await expect(inspector).toContainText("Git for the entire checkout");
    await expect(composer).toHaveValue("Unsent stability draft");
    // Drafting stays local while offline; only sending needs the Host.
    await expect(composer).toBeEditable();
    await expect(page.getByRole("button",{name:"Send",exact:true})).toBeDisabled();
    await unchanged(timeline,threadBounds);
    await unchanged(inspector,inspectorBounds);
    await unchanged(composer,composerBounds);
    expect(Math.abs(await timeline.evaluate(node=>node.scrollTop)-scroll)).toBeLessThanOrEqual(1);

    // Another section must leave the Projects panes, draft and scroll as they were.
    const sections=page.getByRole("navigation",{name:"Sections"});
    await sections.getByRole("button",{name:"Dashboard",exact:true}).click();
    await expect(composer).toBeHidden();
    await sections.getByRole("button",{name:"Projects",exact:true}).click();
    await expect(composer).toHaveValue("Unsent stability draft");
    await unchanged(composer,composerBounds);
    expect(Math.abs(await timeline.evaluate(node=>node.scrollTop)-scroll)).toBeLessThanOrEqual(1);

    await control("Alpha","online");
    await check.click();
    await expect(composer).toBeEnabled({timeout:30000});
    await expect(composer).toHaveValue("Unsent stability draft");
    await unchanged(timeline,threadBounds);
    await unchanged(inspector,inspectorBounds);
    await unchanged(composer,composerBounds);
    expect((await control("Alpha","counts")).mutations).toBe(mutations);
    console.log("Stable bounds within 1 CSS pixel: Activity rows, Thread timeline, composer, Inspector; scroll and draft preserved; zero host mutations.");
  }finally{
    if(app)await app.close();
    lines.close();fixture.stdin?.end();
    const finished=new Promise<void>(resolve=>{if(fixture.exitCode!==null||fixture.signalCode!==null)resolve();else fixture.once("exit",()=>resolve());});
    const terminate=setTimeout(()=>fixture.kill("SIGTERM"),5000);
    await finished;clearTimeout(terminate);await rm(profile,{recursive:true,force:true});
  }
});
