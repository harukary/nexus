import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("history scrolls continuously and keeps the reading position",async()=>{
  test.setTimeout(120000);
  const shots=process.env.NEXUS_SHOTS_DIR;
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-history-"));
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
    const composer=page.getByLabel("Message",{exact:true});
    const inputs=page.locator(".pane.active .message.user");
    // Matches "turn 1" without also matching "turn 10".
    const input=(turn:number)=>inputs.filter({hasText:new RegExp("turn "+turn+"\\s")});
    const feed=page.locator(".pane.active .timeline");
    const stop=page.getByRole("button",{name:"Stop"});
    const filler=Array.from({length:12},(_,line)=>"line "+line).join("\n");
    await page.keyboard.press("Meta+n");
    await page.getByRole("textbox",{name:"First message"}).fill("turn 1\n"+filler);
    await page.getByRole("button",{name:/^Create and send/}).click();
    for(let turn=2;turn<=14;turn++){
      await expect(stop).toBeVisible();
      await page.keyboard.press("Meta+.");
      await expect(stop).toHaveCount(0);
      await composer.fill("turn "+turn+"\n"+filler);
      await composer.press("Meta+Enter");
      await expect(input(turn)).toHaveCount(1);
    }
    await expect.poll(()=>input(14).evaluate(node=>node.querySelector("p")?.clientHeight??0)).toBeGreaterThan(150);
    // Reading further never renames the Thread.
    const heading=page.locator(".pane.active .thread-header h1");
    await expect(heading).toContainText("turn 1 ");
    // Sending keeps the earlier conversation on screen.
    await expect(input(13)).toHaveCount(1);
    // Reopening starts at the latest input with a few earlier ones mounted.
    await page.reload();
    await expect(input(14)).toBeInViewport();
    await expect(input(12)).toHaveCount(1);
    expect(await inputs.count()).toBeLessThan(14);
    await shot("history-open");
    // Scrolling up reads older inputs without moving what is being read.
    await expect.poll(async()=>{
      await feed.evaluate(node=>{node.scrollTop=0;node.dispatchEvent(new WheelEvent("wheel",{deltaY:-100,bubbles:true}));});
      return input(1).count();
    },{timeout:30000}).toBe(1);
    const reading=input(2);
    await reading.scrollIntoViewIfNeeded();
    const before=(await reading.boundingBox())!.y;
    await page.waitForTimeout(1000);
    expect(Math.abs((await reading.boundingBox())!.y-before)).toBeLessThan(2);
    await shot("history-older");
    await expect(heading).toContainText("turn 1 ");
    // Input arrows move within the conversation instead of replacing it.
    await reading.hover();
    await reading.getByRole("button",{name:"Next input"}).click();
    await expect(input(3)).toBeInViewport();
    await expect(reading).toHaveCount(1);
    await page.getByRole("button",{name:"Scroll to bottom"}).click();
    await expect(input(14)).toHaveCount(1);
    await expect.poll(()=>feed.evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight),{timeout:15000}).toBeLessThan(64);
    // Height changes without a new page keep a reader at the latest end there,
    // and never move one who scrolled up, even slightly.
    const gap=()=>feed.evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight);
    const grow=()=>feed.evaluate(node=>{
      const block=document.createElement("div");block.style.height="300px";block.className="test-growth";
      node.querySelector(".timeline-inner")!.append(block);
    });
    const shrink=()=>feed.evaluate(node=>node.querySelectorAll(".test-growth").forEach(block=>block.remove()));
    await expect.poll(gap).toBeLessThan(2);
    await grow();
    await expect.poll(gap).toBeLessThan(2);
    await shrink();
    await feed.evaluate(node=>{node.scrollTop-=30;});
    await expect.poll(gap).toBeGreaterThan(20);
    const held=await feed.evaluate(node=>node.scrollTop);
    await grow();
    await page.waitForTimeout(500);
    expect(await feed.evaluate(node=>node.scrollTop)).toBe(held);
    await shrink();
    // Re-rendering the Thread keeps the rendered Markdown nodes.
    const paragraph=input(14).locator("p").first();
    await paragraph.evaluate(node=>{node.setAttribute("data-kept","1");});
    await composer.fill("typing re-renders the thread");
    await expect(paragraph).toHaveAttribute("data-kept","1");
    await composer.fill("");
    // Find reaches an input outside the mounted range and returns.
    await page.reload();
    await expect(input(14)).toBeInViewport();
    await page.keyboard.press("Meta+f");
    const find=page.getByRole("search",{name:"Find in thread"});
    await find.getByRole("textbox",{name:"Find in thread"}).fill("turn 3");
    await expect(input(3)).toBeInViewport();
    await shot("history-find");
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"Thread actions",exact:true}).click();
    await page.getByRole("button",{name:"Approval and question history"}).click();
    await expect(page.getByRole("dialog",{name:"Approval and question history"})).toContainText("No history");
    await page.keyboard.press("Escape");
    // Unsent input survives a restart of the window.
    await composer.fill("note kept for later");
    await page.reload();
    await expect(composer).toHaveValue("note kept for later");
    // A queued input can join the running turn. The fixture needs an explicit model.
    await page.keyboard.press("Meta+.");
    await expect(stop).toHaveCount(0);
    await page.getByRole("button",{name:"AI settings"}).click();
    await page.getByLabel("Model",{exact:true}).selectOption({index:1});
    await page.getByRole("button",{name:"Apply"}).click();
    await composer.fill("running turn");
    await composer.press("Meta+Enter");
    await expect(stop).toBeVisible();
    await composer.fill("note kept for later");
    await composer.press("Meta+Enter");
    const queued=page.locator(".pane.active .queue-item");
    await expect(queued).toContainText("note kept for later");
    page.on("dialog",dialog=>void dialog.accept());
    await page.getByRole("button",{name:"Steer queued input 1"}).click();
    await expect(queued).toHaveCount(0);
    await page.getByRole("button",{name:"Thread actions",exact:true}).click();
    await page.getByRole("button",{name:"Fork latest history"}).click();
    await expect(page.getByRole("dialog",{name:"Fork thread"})).toContainText("Workspace files are not automatically restored.");
    await page.keyboard.press("Escape");
    // A thread without a project can start in a chosen folder.
    await page.keyboard.press("Meta+n");
    await page.getByRole("button",{name:"Choose folder"}).click();
    const picker=page.getByRole("group",{name:"Choose working directory"});
    await picker.locator(".folder-row").first().click();
    await picker.getByRole("button",{name:"Use this folder"}).click();
    await expect(page.locator(".new-thread-folder")).not.toContainText("Host default");
    await shot("new-thread-folder");
    await page.getByRole("button",{name:"Create thread"}).click();
    await expect(page.getByRole("dialog",{name:"New thread"})).toHaveCount(0);
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
