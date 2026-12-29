import { _electron as electron, test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Fixture={name:string;serverId:string;qrPayload:string;origin:string};
async function connect(page:Page,host:Fixture) {
  await page.getByLabel("Connection name").fill(host.name);
  await page.getByLabel("Pairing JSON").fill(host.qrPayload);
  await page.getByRole("button",{name:"Connect host",exact:true}).click();
  await expect(page.locator('.status-host[title="'+host.name+' · connected"]')).toBeVisible({timeout:15000});
}
test("Hooks in Context distinguish selected Host and publication state without granting operator authority",async()=>{
  test.setTimeout(90000);
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-hooks-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{
    cwd:resolve("../.."),stdio:["pipe","pipe","pipe"],env:{...process.env,NEXUS_HOOK_FIXTURE:"1"}
  });
  const lines=createInterface({input:fixture.stdout!});
  let stderr="",app:ElectronApplication|undefined;
  fixture.stderr!.on("data",data=>stderr=(stderr+String(data)).slice(-3000));
  try{
    const [alpha,beta]=await new Promise<Fixture[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out: "+stderr)),25000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
      fixture.once("exit",code=>{clearTimeout(timer);rej(new Error("Fixture exited: "+code+" "+stderr));});
      fixture.once("error",error=>{clearTimeout(timer);rej(error);});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await connect(page,alpha!);await connect(page,beta!);
    // Pairing leaves the window on Settings.
    await page.locator(".sidebar").getByRole("button",{name:"Context",exact:true}).click();
    await page.locator(".sidebar").getByRole("group",{name:"Hosts"}).getByRole("button",{name:alpha!.name,exact:true}).click();
    await page.getByRole("tab",{name:"Hooks",exact:true}).click();
    await expect(page.getByRole("button",{name:/alpha-shared/})).toBeVisible();
    await expect(page.getByRole("button",{name:/beta-shared/})).toHaveCount(0);
    await expect(page.getByText("Read only · Hook execution is managed by the Host administrator.",{exact:true})).toBeVisible();
    await page.getByRole("button",{name:/alpha-shared/}).click();
    await expect(page.getByRole("heading",{name:"alpha-shared",exact:true})).toBeVisible();
    await expect(page.getByRole("heading",{name:"Backends",exact:true})).toBeVisible();
    await expect(page.getByText("Not supported",{exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"Review source",exact:true})).toHaveCount(0);
    await expect(page.getByRole("button",{name:/^(Publish all|Retry .+ only)/})).toHaveCount(0);
    await page.getByRole("button",{name:"Hooks",exact:true}).click();
    await expect(page.getByRole("button",{name:/alpha-shared/})).toBeVisible();
    await page.getByRole("button",{name:"Request management access",exact:true}).click();
    await expect(page.getByText(/nexusctl hooks access-approve/)).toBeVisible();
    const headers={authorization:"Bearer test-token","content-type":"application/json"};
    const response=await fetch(alpha!.origin+"/api/context/hooks/access/requests",{headers});
    expect(response.ok).toBe(true);
    const requests=(await response.json()).requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({status:"pending",location:null});
    const approved=await fetch(alpha!.origin+"/api/context/hooks/access/requests/"+requests[0].requestId+"/approve",{method:"POST",headers,body:JSON.stringify({confirm:true})});
    expect(approved.ok).toBe(true);
    await expect(page.getByRole("button",{name:"New Hook",exact:true})).toBeVisible({timeout:12000});
    await page.getByRole("button",{name:"New Hook",exact:true}).click();
    const create=page.getByRole("dialog",{name:"New Hook"});
    await create.getByLabel("Name",{exact:true}).fill("local-check");
    await create.getByLabel("Description",{exact:true}).fill("Created from desktop");
    await create.getByRole("checkbox",{name:"Codex"}).check();
    await create.getByRole("button",{name:"Create Hook",exact:true}).click();
    await expect(page.getByRole("heading",{name:"local-check",exact:true})).toBeVisible();
    await expect(page.getByText(/Not approved/)).toBeVisible();
    await page.getByRole("button",{name:"Review source",exact:true}).click();
    const review=page.getByRole("dialog",{name:/^Source · /});
    await review.getByLabel("Source file").selectOption("hook.mjs");
    await review.getByRole("button",{name:"Edit file",exact:true}).click();
    await review.getByLabel("Edit source").fill("// revised in fixture");
    await review.getByRole("button",{name:"Save file",exact:true}).click();
    await expect(review).toHaveCount(0);
    await page.getByRole("button",{name:"Review source",exact:true}).click();
    await review.getByLabel("Source file").selectOption("hook.mjs");
    await expect(review.getByText("// revised in fixture",{exact:true})).toBeVisible();
    await review.getByRole("button",{name:"Close dialog",exact:true}).click();
    await page.getByRole("button",{name:"Lock",exact:true}).click();
    await expect(page.getByRole("button",{name:"Review source",exact:true})).toHaveCount(0);
    await page.locator(".sidebar").getByRole("group",{name:"Hosts"}).getByRole("button",{name:beta!.name,exact:true}).click();
    await page.getByRole("tab",{name:"Hooks",exact:true}).click();
    await expect(page.getByRole("button",{name:/beta-shared/})).toBeVisible();
    await expect(page.getByRole("button",{name:/alpha-shared/})).toHaveCount(0);
  }finally{
    await app?.close();
    lines.close();fixture.stdin?.end();fixture.kill("SIGTERM");
    await rm(profile,{recursive:true,force:true});
  }
});
