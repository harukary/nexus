import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("closes a Bot question without answering and keeps memory undo only in Setup",async()=>{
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
    await page.getByRole("button",{name:"Projects",exact:true}).click();
    await page.getByRole("button",{name:"Bots",exact:true}).click();
    const nav=page.locator(".sidebar"),needs=page.getByRole("region",{name:"Needs you"}),view=page.locator(".bots-view");
    await expect(view.getByRole("button",{name:"Open chat",exact:true})).toHaveCount(0);
    await expect(view.getByRole("tab",{name:"Work",exact:true})).toHaveCount(0);
    await expect(view.getByRole("tab",{name:"Threads",exact:true})).toBeVisible();
    await expect(view.getByRole("tab",{name:"Automations",exact:true})).toBeVisible();
    await expect(nav.getByRole("button",{name:"Chat",exact:true})).toBeVisible();
    await expect(nav.getByRole("button",{name:"Threads",exact:true})).toBeVisible();
    await expect(nav.getByRole("button",{name:"Automations",exact:true})).toBeVisible();
    await expect(nav.getByRole("button",{name:"Setup",exact:true})).toBeVisible();
    await expect(view.getByLabel("Message",{exact:true})).toBeVisible();
    const report=view.locator(".bots-notices");
    await expect(report.locator("strong",{hasText:"Release check"})).toBeVisible();
    await expect(report.locator("li code")).toHaveText("\\n");
    const more=report.getByRole("button",{name:"Read more",exact:true}),clip=report.locator(".bots-report-clip");
    const folded=(await clip.boundingBox())!.height;
    if(shots)await page.screenshot({path:join(shots,"bots-report-folded.png")});
    await more.click();
    expect((await clip.boundingBox())!.height).toBeGreaterThan(folded);
    if(shots)await page.screenshot({path:join(shots,"bots-report-open.png")});
    await report.getByRole("button",{name:"Show less",exact:true}).click();
    await expect(more).toBeVisible();

    await needs.getByRole("button",{name:/Needs you · 1/}).click();
    await expect(needs.getByRole("button",{name:"Keep the old page"})).toBeVisible();
    await expect(view.getByText("Memory was updated")).toHaveCount(0);
    if(shots)await page.screenshot({path:join(shots,"bots-open.png")});

    await nav.getByRole("button",{name:"Setup",exact:true}).click();
    await expect(view.getByText("Memory was updated")).toBeVisible();
    await view.getByRole("tab",{name:"Threads"}).click();
    await expect(view.getByRole("heading",{name:"Active threads",exact:true})).toBeVisible();
    await view.getByRole("tab",{name:"Chat"}).click();
    await expect(view.getByText("Memory was updated")).toHaveCount(0);
    await expect(view.getByLabel("Message",{exact:true})).toBeVisible();

    await needs.getByRole("button",{name:"Close without answering"}).click();
    await expect(needs).toHaveCount(0);
    if(shots)await page.screenshot({path:join(shots,"bots-closed.png")});
    await more.click();
    await report.getByRole("link",{name:"Open report thread",exact:true}).click();
    await expect(page.getByRole("heading",{name:/report target/}).first()).toBeVisible();
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});

test("manages Bot messaging routes, proposals, operator protection, revert, unsupported 403 and peer_bot Home display",async()=>{
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-bot-msg-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],
    {cwd:resolve("../.."),stdio:["pipe","pipe","pipe"],env:{...process.env,NEXUS_BOT_MESSAGING_FIXTURE:"1"}});
  const lines=createInterface({input:fixture.stdout!});
  let app:ElectronApplication|undefined;
  try{
    const hosts=await new Promise<Host[]>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out")),30000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
    });
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    // Connect both Alpha (paired device allowed without env pin) and Beta (legacy 403).
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(hosts[0]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[0]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await expect(page.locator('.status-host[title="'+hosts[0]!.name+' · connected"]')).toBeVisible({timeout:15000});
    await page.getByLabel("Connection name").fill(hosts[1]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[1]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await expect(page.locator('.status-host[title="'+hosts[1]!.name+' · connected"]')).toBeVisible({timeout:15000});

    await page.getByRole("button",{name:"Bots",exact:true}).click();
    const view=page.locator(".bots-view");
    // Verify peer_bot message card appears distinct from user bubbles in Home chat.
    const peerCard=view.locator('.peer-bot-card[data-trust="peer_bot"]');
    await expect(peerCard).toBeVisible();
    await expect(peerCard).toContainText("@kaizen");
    await expect(peerCard).toContainText("handoff");
    await expect(peerCard).toContainText("Release audit handoff");
    await expect(peerCard).toContainText("All local checks passed.");
    await expect(view.locator(".message.user")).toHaveCount(1); // Only the live human input, not the peer wake.

    // Open Messaging routes panel on Alpha (badge shows 1 pending proposal).
    await view.getByRole("button",{name:/Messaging · 1/}).click();
    await expect(view.getByRole("heading",{name:"Messaging routes",exact:true})).toBeVisible();
    await expect(view.getByText(/Revision 1 · Default action:/)).toBeVisible();
    await expect(view.getByText("Proposal from Nex")).toBeVisible();
    await expect(view.getByText(/\+ Nex → Kaizen/)).toBeVisible();

    // Approve pending proposal (advances to rev 2).
    await view.getByRole("button",{name:"Approve",exact:true}).click();
    await expect(view.getByText(/Revision 2 · Default action:/)).toBeVisible();
    await expect(view.getByText("Routes (2)")).toBeVisible();

    // Stop one direction -> shows operator protection badge (advances to rev 3).
    const firstRoute=view.locator(".bot-msg-route-row").first();
    await firstRoute.getByRole("button",{name:"Stop",exact:true}).click();
    await expect(view.getByText(/Revision 3 · Default action:/)).toBeVisible();
    await expect(view.getByText("Stopped · Protected (operator)")).toBeVisible();

    // Global pause -> protected global pause badge (advances to rev 4), then revert back to rev 5.
    await view.getByRole("button",{name:"Pause all",exact:true}).click();
    await expect(view.getByText("Messaging paused",{exact:true})).toBeVisible();
    await expect(view.getByText("Protected · operator",{exact:true})).toBeVisible();
    await expect(view.getByText(/Revision 4 · Default action:/)).toBeVisible();
    await view.getByRole("button",{name:"Revert",exact:true}).click();
    await expect(view.getByText("Messaging enabled",{exact:true})).toBeVisible();
    await expect(view.getByText(/Revision 5 · Default action:/)).toBeVisible();

    // Switch to Beta (unsupported 403 host) -> gentle unavailable guidance without breaking Bots.
    await page.locator(".sidebar").getByRole("button",{name:"Beta"}).click();
    await expect(view.getByText("Messaging routes unavailable on this host")).toBeVisible();
    await expect(view.getByText(/Update the host to manage routes/)).toBeVisible();
    await view.getByRole("button",{name:/Back to/}).click();
    await expect(view.getByRole("tab",{name:"Chat",exact:true})).toBeVisible();
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
