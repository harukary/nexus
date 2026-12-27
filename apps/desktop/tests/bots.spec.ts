import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("closes a Bot question without answering and hides the memory notice",async()=>{
  const shots=process.env.NEXUS_SHOTS_DIR;
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-bots-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],
    {cwd:resolve("../.."),stdio:["pipe","pipe","pipe"],env:{...process.env,NEXUS_BOTS_FIXTURE:"1"}});
  const lines=createInterface({input:fixture.stdout!});
  let app:ElectronApplication|undefined;
  try{
    const hosts=await new Promise<Host[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out")),30000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(hosts[0]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[0]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await page.getByRole("button",{name:"Close dialog"}).click();
    await page.getByRole("button",{name:"Bots",exact:true}).click();
    const needs=page.getByRole("region",{name:"Needs you"}),view=page.locator(".bots-view");
    await needs.getByRole("button",{name:/Needs you · 1/}).click();
    await expect(needs.getByRole("button",{name:"Keep the old page"})).toBeVisible();
    await expect(view.getByText("Memory was updated")).toBeVisible();
    if(shots)await page.screenshot({path:join(shots,"bots-open.png")});

    await view.locator(".bots-undo").getByRole("button",{name:"Close",exact:true}).click();
    await expect(view.getByText("Memory was updated")).toHaveCount(0);
    await view.getByRole("tab",{name:"Setup"}).click();
    await expect(view.getByText("Memory was updated")).toBeVisible();
    await view.getByRole("tab",{name:"Chat"}).click();
    await expect(view.getByText("Memory was updated")).toHaveCount(0);

    await needs.getByRole("button",{name:"Close without answering"}).click();
    await expect(needs).toHaveCount(0);
    if(shots)await page.screenshot({path:join(shots,"bots-closed.png")});
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
