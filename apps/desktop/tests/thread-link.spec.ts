import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("a Thread link in a reply opens that Thread",async()=>{
  test.setTimeout(120000);
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-thread-link-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{cwd:resolve("../.."),
    stdio:["pipe","pipe","pipe"],env:{...process.env,NEXUS_THREAD_LINK_FIXTURE:"1"}});
  const lines=createInterface({input:fixture.stdout!});
  let app:ElectronApplication|undefined;
  try{
    const hosts=await new Promise<Host[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out")),30000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(1280,760));
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(hosts[0]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[0]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await page.getByRole("button",{name:"Projects",exact:true}).click();
    await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
    await page.locator(".activity-view").getByRole("tab",{name:/^Unread/}).click();
    await page.locator(".activity-view").getByRole("button",{name:/link source/}).click();

    await expect(page.getByRole("link",{name:"Not a thread"})).toHaveCount(0);
    await page.getByRole("link",{name:"Open result"}).click();
    await expect(page.locator(".pane.active .thread-header h1")).toHaveText(/link target$/);
    await expect(page.locator(".pane.active").getByText("Linked result body")).toBeVisible();
    await expect(page.getByRole("search",{name:"Find in thread"})).toHaveCount(0);
  }finally{
    await app?.close();
    fixture.stdin!.end();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
