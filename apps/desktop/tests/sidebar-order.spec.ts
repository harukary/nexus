import { _electron as electron, test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("sidebar projects and threads keep the order set by drag and drop or Alt+arrows",async()=>{
  test.setTimeout(120000);
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-order-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{
    cwd:resolve("../.."),env:{...process.env,NEXUS_DESKTOP_FIXTURE_ACCEPTANCE:"1"},stdio:["pipe","pipe","pipe"]
  });
  const lines=createInterface({input:fixture.stdout!});
  let app:ElectronApplication|undefined,stderr="";
  fixture.stderr!.on("data",data=>{stderr=(stderr+String(data)).slice(-2000);});
  try{
    const hosts=await new Promise<Host[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out: "+stderr)),30000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
      fixture.once("exit",code=>{clearTimeout(timer);rej(new Error("Fixture exited: "+code+" "+stderr));});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page:Page=await app.firstWindow();
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(hosts[0]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[0]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await expect(page.locator('.status-host[title="Alpha · connected"]')).toBeVisible({timeout:15000});
    await page.getByRole("button",{name:"Projects",exact:true}).click();

    const projects=page.locator(".host-section .project-row .project-toggle");
    await expect(projects.filter({hasText:"Alpha project 3"})).toBeVisible();
    const names=()=>projects.allInnerTexts().then(list=>list.map(text=>text.trim()).filter(text=>text!=="No project"));
    const before=await names();
    const row=(name:string)=>page.locator(".project-row").filter({has:page.getByRole("button",{name,exact:true})});
    await row(before[2]!).dragTo(row(before[0]!));
    const dragged=[before[2]!,before[0]!,before[1]!,...before.slice(3)];
    await expect.poll(names).toEqual(dragged);
    await page.getByRole("button",{name:before[2]!,exact:true}).press("Alt+ArrowDown");
    const moved=[before[0]!,before[2]!,before[1]!,...before.slice(3)];
    await expect.poll(names).toEqual(moved);

    await page.getByRole("button",{name:"Expand Alpha project",exact:true}).click();
    const threads=page.locator(".thread-list .thread-row");
    await expect(threads).toHaveCount(2);
    const titles=()=>threads.allInnerTexts().then(list=>list.map(text=>text.split("\n")[0]!.trim()));
    const first=await titles();
    await threads.nth(1).dragTo(threads.nth(0));
    await expect.poll(titles).toEqual([first[1],first[0]]);

    await page.reload();
    await expect(projects.filter({hasText:"Alpha project 3"})).toBeVisible();
    await expect.poll(names).toEqual(moved);
    if(await page.getByRole("button",{name:"Expand Alpha project",exact:true}).count())await page.getByRole("button",{name:"Expand Alpha project",exact:true}).click();
    await expect.poll(titles).toEqual([first[1],first[0]]);

    // A Bot's work Thread is listed with its project and marked.
    await page.getByRole("button",{name:"Expand Alpha project 3",exact:true}).click();
    await expect(page.getByRole("button",{name:"Alpha extra 3 thread 0",exact:true})).toHaveAccessibleDescription(/^Bot/);
    await expect(page.getByRole("button",{name:"Alpha extra 3 thread 1",exact:true})).not.toHaveAccessibleDescription(/Bot/);
    if(process.env.NEXUS_SHOTS_DIR)await page.screenshot({path:join(process.env.NEXUS_SHOTS_DIR,"sidebar-bot.png")});
    await page.getByRole("button",{name:"Collapse Alpha project 3",exact:true}).click();

    // Filtered, empty projects and "No project" drop out and the button shows that it is on.
    const filter=page.getByRole("button",{name:"Show only projects with threads or pinned",exact:true});
    await filter.click();
    await expect(filter).toHaveAttribute("aria-pressed","true");
    await expect(projects.filter({hasText:"Alpha empty project"})).toHaveCount(0);
    await expect(projects.filter({hasText:"No project"})).toHaveCount(0);
    await expect(projects.filter({hasText:"Alpha project 3"})).toBeVisible();
    if(process.env.NEXUS_SHOTS_DIR)await page.screenshot({path:join(process.env.NEXUS_SHOTS_DIR,"sidebar-filtered.png")});

    // A pinned project stays in the filtered list without threads.
    await filter.click();
    await page.getByRole("button",{name:"Project settings for Alpha empty project",exact:true}).click();
    await page.getByRole("button",{name:"Pin",exact:true}).click();
    await expect(page.getByRole("button",{name:"Unpin",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Cancel",exact:true}).click();
    await filter.click();
    await expect(projects.filter({hasText:"Alpha empty project"})).toBeVisible();
    await expect(projects.filter({hasText:"No project"})).toHaveCount(0);
    if(process.env.NEXUS_SHOTS_DIR)await page.screenshot({path:join(process.env.NEXUS_SHOTS_DIR,"sidebar-pinned.png")});

    await page.getByRole("button",{name:"Show archived threads",exact:true}).click();
    await expect(filter).toHaveCount(0);
    await page.getByRole("button",{name:"Show active threads",exact:true}).click();
    await expect(filter).toHaveAttribute("aria-pressed","true");
    await filter.click();
    await expect(projects.filter({hasText:"Alpha empty project"})).toBeVisible();
  }finally{
    if(app)await app.close();
    fixture.kill("SIGTERM");lines.close();
    await rm(profile,{recursive:true,force:true});
  }
});
