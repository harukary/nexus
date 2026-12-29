import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("find, palette, menu commands, restored tab titles and a first message",async()=>{
  test.setTimeout(120000);
  const shots=process.env.NEXUS_SHOTS_DIR;
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-search-"));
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
    await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
    await page.locator(".activity-view").getByRole("tab",{name:/^Unread/}).click();
    await page.locator(".activity-view").getByRole("button",{name:/Alpha completed answer/}).click();

    const composer=page.getByLabel("Message",{exact:true});
    const title=await page.locator(".pane.active .thread-header h1").innerText();
    // ⌘F searches the whole Thread on the host and marks the message.
    await page.keyboard.press("Meta+f");
    const find=page.getByRole("search",{name:"Find in thread"});
    await find.getByRole("textbox",{name:"Find in thread"}).fill("answer");
    await expect(find.getByRole("status")).toHaveText(/^1 of \d+ messages$/);
    await expect.poll(()=>page.evaluate(()=>[...(CSS.highlights.get("thread-find")??[])].length)).toBeGreaterThan(0);
    await shot("find");
    await page.keyboard.press("Escape");
    await expect(find).toHaveCount(0);
    // Sidebar results show why they matched and open at that message.
    await page.getByRole("textbox",{name:"Search threads",exact:true}).fill("completed answer");
    await expect(page.locator(".thread-match mark").first()).toBeVisible();
    await shot("sidebar-match");
    await page.locator(".thread-match").first().click();
    await expect(find.getByRole("textbox",{name:"Find in thread"})).toHaveValue("completed answer");
    await find.getByRole("button",{name:"Close find"}).click();
    await page.getByRole("button",{name:"Clear search"}).click();
    // Menu items reach the renderer through the same commands as the keys.
    await app.evaluate(({Menu,BrowserWindow})=>Menu.getApplicationMenu()!.getMenuItemById("palette")!.click(undefined,BrowserWindow.getAllWindows()[0],undefined as never));
    const palette=page.getByRole("dialog",{name:"Command palette"});
    await expect(palette).toBeVisible();
    await shot("palette");
    await page.keyboard.press("Escape");
    // Back and Forward walk the focused targets; numbered keys pick tabs.
    await page.keyboard.press("Meta+1");
    await expect(page.getByRole("heading",{name:"Dashboard",level:1})).toBeVisible();
    await page.keyboard.press("Meta+2");
    await page.keyboard.press("Meta+Alt+Digit1");
    await page.keyboard.press("Meta+[");
    await expect(page.locator(".pane.active .thread-header h1")).toHaveText(title);
    // A new thread starts from its first message.
    await page.keyboard.press("Meta+n");
    await page.getByRole("textbox",{name:"First message"}).fill("Summarize the release notes");
    await shot("new-thread");
    await page.keyboard.press("Meta+Enter");
    await expect(page.locator(".pane.active .message.user")).toContainText("Summarize the release notes");
    // Restored tabs name their threads before being selected.
    await page.reload();
    await expect(page.locator(".pane-tab",{hasText:title})).toBeVisible();
    await expect(page.locator(".pane-tab-label",{hasText:/^Thread$/})).toHaveCount(0);
    // Search reaches an older input page; fenced code is highlighted.
    await expect(page.getByRole("button",{name:"Stop"})).toBeVisible();
    await page.keyboard.press("Meta+.");
    await expect(page.getByRole("button",{name:"Stop"})).toHaveCount(0);
    await composer.fill("```js\nconst total = 1;\n```");
    await composer.press("Meta+Enter");
    await expect(page.locator(".pane.active .message.user .hljs-keyword")).toHaveText("const");
    await page.keyboard.press("Meta+f");
    await find.getByRole("textbox",{name:"Find in thread"}).fill("release notes");
    await expect(page.locator(".pane.active .message.user",{hasText:"Summarize the release notes"})).toBeInViewport();
    await page.keyboard.press("Escape");
    // Tabs reorder by dragging, and a crowded strip offers a list of all tabs.
    const tabs=page.locator(".pane-tab");
    await tabs.last().dragTo(tabs.first(),{targetPosition:{x:4,y:8}});
    await expect(tabs.first()).not.toContainText(title);
    await page.locator(".sidebar .project-toggle",{hasText:"Alpha project"}).click({modifiers:["Meta"]});
    await page.locator(".sidebar .thread-row",{hasText:"Alpha steered"}).click({modifiers:["Meta"]});
    await page.keyboard.press("Meta+n");
    await page.getByRole("textbox",{name:"First message"}).fill("Overflow tab A");
    await page.keyboard.press("Meta+Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Meta+n");
    await page.getByRole("textbox",{name:"First message"}).fill("Overflow tab B");
    await page.keyboard.press("Meta+Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await size(960,700);
    await page.getByRole("button",{name:"All tabs"}).click();
    await expect(page.getByRole("dialog",{name:"All tabs"}).getByRole("button")).toHaveCount(await tabs.count());
    await shot("tab-list");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+4");
    await expect(page.getByRole("heading",{name:"Providers",level:1})).toBeVisible();
    await expect(page.locator(".sidebar-usage")).toHaveCount(0);
    await shot("providers");
    await page.keyboard.press("Meta+2");
    await size(1280,760);
    await page.locator(".titlebar").getByRole("button",{name:/^Notifications/}).click();
    const notifications=page.getByRole("dialog",{name:"Notifications"});
    await notifications.getByRole("tab",{name:/^Cloud/}).click();
    await expect(notifications).toContainText("nexus-connect.json");
    await shot("inbox");
  }finally{
    await app?.close();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
