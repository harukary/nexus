import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("thread commands: suggestions, side question card, compact and fork",async()=>{
  test.setTimeout(120000);
  const shots=process.env.NEXUS_SHOTS_DIR;
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-commands-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{cwd:resolve("../.."),stdio:["pipe","pipe","pipe"]});
  const lines=createInterface({input:fixture.stdout!});
  let app:ElectronApplication|undefined;
  try{
    const hosts=await new Promise<Host[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out")),30000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    const size=(width:number,height:number)=>app!.evaluate(({BrowserWindow},box)=>BrowserWindow.getAllWindows()[0]!.setContentSize(box[0]!,box[1]!),[width,height]);
    const shot=async(name:string)=>{if(shots)await page.screenshot({path:join(shots,name+".png")});};
    await size(1280,760);
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(hosts[0]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[0]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await page.getByRole("button",{name:"Projects",exact:true}).click();
    await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
    await page.locator(".activity-view").getByRole("tab",{name:/^Unread/}).click();
    await page.locator(".activity-view").getByRole("button",{name:/Alpha completed answer/}).click();

    const composer=page.getByLabel("Message",{exact:true});
    const card=page.getByRole("region",{name:"Side question"});
    // A thread longer than the window must scroll inside the timeline and keep the composer on screen.
    await page.evaluate(()=>{const filler=document.createElement("div");filler.id="filler";filler.style.height="3000px";document.querySelector(".timeline-inner")!.append(filler);});
    await expect(page.locator(".composer")).toBeInViewport({ratio:1});
    await page.evaluate(()=>document.getElementById("filler")!.remove());
    await composer.fill("/");
    await expect(page.getByRole("option",{name:/^\/compact/})).toBeVisible();
    await shot("1-suggestions");

    await composer.fill("/btw which files changed?");
    await composer.press("Meta+Enter");
    await expect(card.getByText("Answering…")).toBeVisible();
    await expect(composer).toHaveValue("");
    await expect(composer).toBeEnabled();
    await composer.fill("a draft typed while waiting");
    await shot("2-asking");
    await expect(card.getByText("fork-service.ts")).toBeVisible();
    await expect(composer).toHaveValue("a draft typed while waiting");
    await expect(page.locator("article").filter({hasText:"which files changed?"})).toHaveCount(0);
    await shot("3-answered");
    await size(720,600);
    await expect(card.getByRole("button",{name:"Continue in a branch"})).toBeInViewport({ratio:1});
    await expect(composer).toBeInViewport({ratio:1});
    await expect(page.locator(".composer")).toBeInViewport({ratio:1});
    await shot("4-narrow");
    await size(1280,760);
    await card.getByRole("button",{name:"Close side question"}).click();
    await expect(card).toHaveCount(0);

    await composer.fill("/compact");
    await composer.press("Escape");
    await composer.press("Meta+Enter");
    await expect(composer).toHaveValue("");
    await shot("5-compacted");

    await composer.fill("/fork");
    await composer.press("Escape");
    await composer.press("Meta+Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await shot("6-fork");
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
