import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Fixture={name:string;serverId:string;qrPayload:string};

test("MCP preserves service and connection hierarchy and distinguishes configured, off and unobserved",async()=>{
  test.setTimeout(90000);
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-mcp-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{
    cwd:resolve("../.."),stdio:["pipe","pipe","pipe"],env:{...process.env,NEXUS_MCP_FIXTURE:"1"}
  });
  const lines=createInterface({input:fixture.stdout!});
  let stderr="",app:ElectronApplication|undefined;
  fixture.stderr!.on("data",data=>stderr=(stderr+String(data)).slice(-3000));
  try{
    const [host]=await new Promise<Fixture[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out: "+stderr)),25000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
      fixture.once("exit",code=>{clearTimeout(timer);rej(new Error("Fixture exited: "+code+" "+stderr));});
      fixture.once("error",error=>{clearTimeout(timer);rej(error);});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(host!.name);
    await page.getByLabel("Pairing JSON").fill(host!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await expect(page.locator('.status-host[title="'+host!.name+' · connected"]')).toBeVisible({timeout:15000});
    // Pairing leaves the window on Settings.
    await page.locator(".sidebar").getByRole("button",{name:"Context",exact:true}).click();
    await page.locator(".sidebar").getByRole("group",{name:"Hosts"}).getByRole("button",{name:host!.name,exact:true}).click();
    await page.getByRole("tab",{name:"MCP",exact:true}).click();
    for(const [label,state] of [["fixture-token","Configured"],["fixture-off","Off"],["fixture-native","Unknown"]]){
      await page.getByRole("button",{name:new RegExp("^"+label+" ")}).click();
      await expect(page.getByRole("heading",{name:"Shared connections",exact:true})).toBeVisible();
      const row=page.getByRole("button",{name:new RegExp("^"+label+" .*"+state)});
      await expect(row).toBeVisible();
      await row.click();
      await expect(page.getByLabel("Enable connection",{exact:true})).toBeVisible();
      await expect(page.getByText(label+" · "+state,{exact:true})).toBeVisible();
      await page.getByRole("button",{name:"Back to "+label,exact:true}).click();
      await expect(row).toBeVisible();
      await page.getByRole("button",{name:"Back to MCP",exact:true}).click();
      await expect(page.getByRole("searchbox",{name:"Search services"})).toBeVisible();
    }
    await page.getByRole("button",{name:/^Backend MCP servers/}).click();
    await expect(page.getByText(/Partial inventory\. Project\/session registrations/)).toBeVisible();
  }finally{
    await app?.close();lines.close();fixture.stdin?.end();fixture.kill("SIGTERM");
    await rm(profile,{recursive:true,force:true});
  }
});
