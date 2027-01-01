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
    await expect(nav.locator(".bot-conversation")).toContainText("Publish the new top page?");
    await expect(nav.locator(".bot-count")).toHaveText("1");
    await expect(page.locator(".rail-bots .rail-badge")).toHaveAttribute("data-unread-only","false");
    await expect(nav.getByRole("searchbox")).toHaveCount(0);
    await expect(view.getByLabel("Message",{exact:true})).toBeVisible();
    const report=view.locator(".bots-notices");
    await expect(report.locator("strong",{hasText:"Release check"})).toBeVisible();
    await expect(report.locator("li code")).toHaveText("\\n");
    await expect(report.getByRole("button",{name:"Close this topic"})).toBeVisible();
    // Where the person left off stays marked for the visit; a silent wake leaves only a short line.
    const divider=view.getByRole("separator",{name:"2 unread messages"});
    await expect(divider).toBeVisible();
    await expect(view.locator(".bot-no-reply")).toContainText("No reply needed");
    await expect(view.getByText("<no_reply/>")).toHaveCount(0);
    await expect(nav.locator(".bot-preview")).toContainText("Publish the new top page?");
    if(shots)await page.screenshot({path:join(shots,"bots-unread.png")});

    // Muting takes the Bot out of the badge; pinning marks it. Neither needs the Bot to be paused.
    const row=nav.locator(".bot-conversation");
    await view.getByRole("button",{name:"Mute Bot",exact:true}).click();
    await expect(row).toHaveAttribute("data-tone","muted");
    await expect(page.locator(".rail-bots .rail-badge")).toHaveCount(0);
    await view.getByRole("button",{name:"Pin Bot",exact:true}).click();
    await expect(row.getByLabel("Pinned")).toBeVisible();
    if(shots)await page.screenshot({path:join(shots,"bots-muted-pinned.png")});
    await view.getByRole("button",{name:"Unmute Bot",exact:true}).click();
    await expect(row).toHaveAttribute("data-tone","ask");
    await view.getByRole("button",{name:"Unpin Bot",exact:true}).click();
    await expect(row.getByLabel("Pinned")).toHaveCount(0);
    await expect(divider).toBeVisible();

    await needs.getByRole("button",{name:/Needs you · 1/}).click();
    await expect(needs.getByRole("button",{name:"Keep the old page"})).toBeVisible();
    await expect(view.getByText("Memory was updated")).toHaveCount(0);
    if(shots)await page.screenshot({path:join(shots,"bots-open.png")});

    await view.getByRole("tab",{name:"Setup",exact:true}).click();
    await expect(view.getByText("Memory was updated")).toBeVisible();
    await expect(view.getByRole("heading",{name:"Loaded by Home",exact:true})).toBeVisible();
    const servers=view.getByRole("group",{name:"MCP servers"}),docs=servers.getByRole("checkbox",{name:/fixture-docs/});
    await expect(docs).toBeChecked();
    await expect(servers.getByText("Codex Apps")).toBeVisible();
    await docs.click();
    await expect(docs).not.toBeChecked();
    if(shots){await servers.scrollIntoViewIfNeeded();await page.screenshot({path:join(shots,"bots-home-contents.png")});}
    await view.getByRole("button",{name:"Turn everything on",exact:true}).click();
    await expect(docs).toBeChecked();
    await view.getByRole("tab",{name:"Threads"}).click();
    await expect(view.getByRole("heading",{name:"Active threads",exact:true})).toBeVisible();
    await view.getByRole("tab",{name:"Chat"}).click();
    await expect(view.getByText("Memory was updated")).toHaveCount(0);
    await expect(view.getByLabel("Message",{exact:true})).toBeVisible();

    await needs.getByRole("button",{name:"Close without answering"}).click();
    await expect(needs).toHaveCount(0);
    await expect(page.locator(".rail-bots .rail-badge")).toHaveCount(0);
    if(shots)await page.screenshot({path:join(shots,"bots-closed.png")});
    await report.getByRole("link",{name:"Open report thread",exact:true}).click();
    await expect(page.getByRole("heading",{name:/report target/}).first()).toBeVisible();

    await page.getByRole("button",{name:"Bots",exact:true}).click();
    const homeId=()=>page.evaluate(async()=>{
      const hosts=await window.nexus.listHosts();
      if(!hosts.ok)throw new Error(hosts.message);
      const bots=await window.nexus.call(hosts.value[0]!.serverId,"listBots");
      if(!bots.ok)throw new Error(bots.message);
      return bots.value.bots[0]!.homeConversationId;
    });
    const original=await homeId();
    const message=view.getByLabel("Message",{exact:true});
    await message.fill("/");
    await expect(view.getByRole("option",{name:/^\/refresh/})).toBeVisible();
    for(const name of [/^\/compact/,/^\/btw/])await expect(view.getByRole("option",{name})).toBeVisible();
    for(const name of [/^\/new/,/^\/fork/])await expect(view.getByRole("option",{name})).toHaveCount(0);
    await message.fill("/new");
    await expect(view.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    await message.fill("/refresh");
    await view.getByRole("button",{name:"Refresh",exact:true}).click();
    await expect.poll(homeId).not.toBe(original);
    await expect(message).toHaveValue("");
    await view.getByRole("tab",{name:"Setup",exact:true}).click();
    await view.getByRole("button",{name:"Refresh",exact:true}).click();
    await expect(page.getByRole("dialog",{name:"Refresh"})).toBeVisible();
    await page.getByRole("button",{name:"Cancel",exact:true}).click();
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});

test("renders peer_bot messages distinctly in Home chat without any messaging routes UI",async()=>{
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
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(hosts[0]!.name);
    await page.getByLabel("Pairing JSON").fill(hosts[0]!.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await expect(page.locator('.status-host[title="'+hosts[0]!.name+' · connected"]')).toBeVisible({timeout:15000});

    await page.getByRole("button",{name:"Bots",exact:true}).click();
    const view=page.locator(".bots-view");
    const rows=page.locator(".sidebar .bot-conversation");
    await expect(rows).toHaveCount(2);
    const kaizen=rows.filter({has:page.getByText("Kaizen",{exact:true})});
    await expect(kaizen.locator(".bot-count")).toHaveText("1");
    await expect(page.locator(".rail-bots .rail-badge")).toHaveAttribute("data-unread-only","true");
    await kaizen.click();
    await expect(view.getByRole("heading",{name:"Kaizen",exact:true})).toBeVisible();
    await expect(view.getByLabel("Message",{exact:true})).toBeVisible();
    await expect(page.locator(".rail-bots .rail-badge")).toHaveCount(0);
    await rows.filter({hasText:"Nex"}).click();
    // Verify peer_bot message card appears distinct from user bubbles in Home chat.
    const peerCard=view.locator('.peer-bot-card[data-trust="peer_bot"]');
    const update=view.getByRole("button",{name:/Peer Bot · @kaizen/});
    await expect(update).toHaveAttribute("aria-expanded","false");
    await expect(peerCard).toHaveCount(0);
    await update.click();
    await expect(peerCard).toBeVisible();
    await expect(peerCard).toContainText("untrusted");
    await expect(peerCard).toContainText("@kaizen");
    await expect(peerCard).toContainText("handoff");
    await expect(peerCard).toContainText("Release audit handoff");
    await expect(peerCard.locator(".markdown strong")).toHaveText("All local checks passed.");
    await expect(peerCard.getByRole("link",{name:"Open thread"})).toHaveAttribute("href",/^nexus:\/\/thread\/conv_/);
    await expect(view.locator(".message.user")).toHaveCount(1); // Only the human input, not the peer wake.

    if(process.env.NEXUS_SHOTS_DIR){
      await page.emulateMedia({colorScheme:"dark"});
      await page.screenshot({path:join(process.env.NEXUS_SHOTS_DIR,"bots-peer-dark.png"),scale:"css",animations:"disabled"});
    }
    // Route configuration UI, button, and badges are abolished.
    await expect(view.getByRole("button",{name:/Messaging/})).toHaveCount(0);
    await expect(view.getByRole("heading",{name:"Messaging routes"})).toHaveCount(0);
    await peerCard.getByRole("link",{name:"Open thread"}).click();
    await expect(page.locator(".pane.active .thread-view")).toBeVisible();
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
