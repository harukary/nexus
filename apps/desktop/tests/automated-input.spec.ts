import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("shows an input the Host wrote as one line, apart from the user's own",async()=>{
  const shots=process.env.NEXUS_SHOTS_DIR;
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-automated-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],
    {cwd:resolve("../.."),stdio:["pipe","pipe","pipe"],env:{...process.env,NEXUS_AUTOMATED_FIXTURE:"1"}});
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
    await page.getByRole("button",{name:"Projects",exact:true}).click();
    await page.getByText(hosts[0]!.name+" project",{exact:true}).click();
    await page.getByText(hosts[0]!.name+" watched service",{exact:true}).first().click();
    const feed=page.locator(".pane.active .timeline");
    const row=feed.getByRole("button",{name:"Update · health: DOWN"});
    await expect(row).toHaveAttribute("aria-expanded","false");
    await expect(feed.locator(".message.user")).toHaveCount(2);
    await expect(feed.locator(".message.automated + .message.assistant")).toContainText("The service is down.");
    await expect(feed.getByText("<bot_wake>")).toHaveCount(0);
    if(shots)await page.screenshot({path:join(shots,"automated-collapsed.png")});
    await row.click();
    await expect(feed.locator(".automated .markdown")).toHaveText("DOWN");
    await feed.getByRole("button",{name:"Raw",exact:true}).click();
    await expect(feed.getByText("<bot_wake>")).toBeVisible();
    await feed.getByRole("button",{name:"Formatted",exact:true}).click();
    await expect(feed.getByText("<bot_wake>")).toHaveCount(0);
    if(shots)await page.screenshot({path:join(shots,"automated-open.png")});
    await row.click();
    await expect(feed.getByText("<bot_wake>")).toHaveCount(0);
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
