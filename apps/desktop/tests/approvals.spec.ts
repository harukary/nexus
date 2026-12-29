import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("approval cards offer only the request's answers and fit a narrow window",async()=>{
  test.setTimeout(120000);
  const shots=process.env.NEXUS_SHOTS_DIR;
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-approvals-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{cwd:resolve("../.."),env:{...process.env,NEXUS_APPROVAL_FIXTURE:"1"},stdio:["pipe","pipe","pipe"]});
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
    await size(1280,860);
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(hosts[0]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[0]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await page.getByRole("button",{name:"Projects",exact:true}).click();
    // A collapsed project still says how much is waiting, and a waiting thread cannot be archived.
    await expect(page.locator(".sidebar .project-attention").first()).toHaveText(/^Action [1-9]/);
    await shot("6-project-attention");
    await page.locator(".sidebar").getByRole("button",{name:"Alpha project",exact:true}).first().click();
    await page.locator(".sidebar").getByRole("button",{name:/Alpha steered answer/}).first().click({button:"right"});
    await expect(page.getByRole("button",{name:"Archive",exact:true})).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.locator(".sidebar").getByRole("button",{name:/Alpha steered answer/}).first().click();

    const cards=page.getByRole("group",{name:"Approval required"});
    await expect(cards).toHaveCount(2);
    const grouped=cards.filter({hasText:"Access outside the project (2)"}),command=cards.filter({hasText:"Run a command"});
    await expect(grouped.getByRole("button",{name:"Deny and stop (2)"})).toBeVisible();
    await expect(grouped.getByRole("button",{name:"Allow from now on"})).toHaveCount(0);
    await command.getByRole("button",{name:"Allow from now on"}).click();
    await expect(command.getByText("Bash(mkdir release-notes *)")).toBeVisible();
    await shot("7-approvals");
    await size(720,600);
    await expect(page.locator(".composer")).toBeInViewport({ratio:1});
    await shot("8-approvals-narrow");
    await command.getByRole("button",{name:"Allow this scope"}).click();
    await expect(cards).toHaveCount(1);
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
