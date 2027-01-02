import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Host={name:string;qrPayload:string};

test("Pages opens registered HTML from the rail, a Project, a thread link and the palette",async({},info)=>{
  test.setTimeout(120000);
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-pages-"));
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
    const rail=page.getByRole("navigation",{name:"Sections"}),titlebar=page.locator(".titlebar");
    await expect(rail.getByRole("button",{name:"Providers",exact:true})).toBeVisible();
    await expect(rail.getByRole("button",{name:"Settings",exact:true})).toHaveCount(0);
    const order=await rail.getByRole("button").evaluateAll(nodes=>nodes.map(node=>node.getAttribute("aria-label")));
    expect(order.filter(name=>name!=="Bots")).toEqual(["Dashboard","Projects","Pages","Providers"]);

    // Empty, then register a folder and one without pages.
    await page.keyboard.press("Meta+5");
    await expect(rail.getByRole("button",{name:"Pages",exact:true})).toHaveAttribute("aria-current","page");
    await expect(page.locator(".pages-empty")).toContainText("Add a folder with HTML");
    await page.screenshot({path:info.outputPath("pages-empty.png")});
    await page.locator(".pages-empty").getByRole("button",{name:"Add folder…"}).click();
    const dialog=page.getByRole("dialog",{name:/Add page folder/});
    await dialog.getByLabel("Project").selectOption({index:1});
    await dialog.getByRole("button",{name:"reports",exact:true}).click();
    await dialog.getByRole("button",{name:"Add this folder"}).click();
    await expect(dialog.locator(".page-folder-row")).toContainText("4 pages");
    await dialog.getByRole("button",{name:"Up",exact:true}).click();
    await dialog.getByRole("button",{name:"drafts",exact:true}).click();
    await dialog.getByRole("button",{name:"Add this folder"}).click();
    await expect(dialog.locator(".page-folder-row")).toHaveCount(2);
    await page.screenshot({path:info.outputPath("pages-folders.png")});
    await dialog.getByRole("button",{name:"Done"}).click();

    const list=page.locator(".sidebar");
    await expect(list.getByText("drafts · No index.html")).toBeVisible();
    await expect(list.locator(".pages-group .nav-button")).toHaveCount(4);
    await list.getByRole("button",{name:"1 more"}).click();
    await list.getByRole("button",{name:/^Weekly report/}).click();
    const frame=page.frameLocator(".page-viewer iframe");
    await expect(frame.getByRole("heading",{name:"Weekly report"})).toHaveCSS("color","rgb(1, 2, 3)");
    expect(await frame.getByAltText("dot").evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBe(40);
    await expect(page.locator(".page-viewer-title")).toContainText("Scripts are not run");
    await page.screenshot({path:info.outputPath("pages-fit.png")});
    // Anchors stay in the frame, web links go to the system browser and no window opens.
    await app.evaluate(({shell})=>{const opened:string[]=[];(globalThis as any).opened=opened;shell.openExternal=async url=>{opened.push(url);};});
    await frame.getByRole("link",{name:"End",exact:true}).click();
    await expect(frame.getByRole("heading",{name:"Weekly report"})).toBeVisible();
    expect(await frame.locator("body").evaluate(()=>location.href)).toBe("about:srcdoc#end");
    await frame.getByRole("link",{name:"Site",exact:true}).click();
    await expect.poll(()=>app!.evaluate(()=>(globalThis as any).opened)).toEqual(["https://example.com/docs"]);
    await expect(frame.getByRole("heading",{name:"Weekly report"})).toBeVisible();
    expect(app.windows()).toHaveLength(1);
    // Root-relative, relative and page links open in the viewer.
    for(const [link,title] of [["Launch","Launch plan"],["Audit page","Audit"],["Mock page","Settings mock"]]){
      await frame.getByRole("link",{name:link,exact:true}).click();
      await expect(frame.getByRole("heading",{name:title!,exact:true})).toBeVisible();
      await list.getByRole("button",{name:/^Weekly report/}).click();
      await expect(frame.getByRole("heading",{name:"Weekly report"})).toBeVisible();
    }
    await page.getByRole("button",{name:"390px",exact:true}).click();
    expect((await page.locator(".page-viewer iframe").boundingBox())!.width).toBeLessThanOrEqual(392);
    await page.screenshot({path:info.outputPath("pages-phone.png")});
    await page.getByRole("button",{name:"Source",exact:true}).click();
    await expect(page.locator(".page-viewer-source")).toContainText("script ran");

    // Hiding the tab keeps every other route.
    await titlebar.getByRole("button",{name:"Settings",exact:true}).click();
    await list.getByRole("button",{name:"Appearance",exact:true}).click();
    await page.screenshot({path:info.outputPath("pages-setting.png")});
    await page.getByRole("checkbox",{name:/Show Pages tab/}).uncheck();
    await expect(rail.getByRole("button",{name:"Pages",exact:true})).toHaveCount(0);
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox",{name:/Search places/}).fill("launch plan");
    await page.getByRole("option",{name:/Launch plan/}).click();
    await expect(page.getByRole("tab",{name:/^Launch plan/})).toHaveAttribute("aria-selected","true");

    await titlebar.getByRole("button",{name:/^Notifications/}).click();
    await page.locator(".activity-view").getByRole("tab",{name:/^Unread/}).click();
    await page.locator(".activity-view").getByRole("button",{name:/link source/}).click();
    await page.getByRole("link",{name:"Open page"}).click();
    await expect(page.getByRole("tab",{name:/^Weekly report/})).toHaveAttribute("aria-selected","true");
    await expect(page.locator(".pane.active").frameLocator("iframe").getByRole("heading",{name:"Weekly report"})).toBeVisible();

    await list.locator(".project-toggle").first().click();
    await page.getByRole("tab",{name:"Files",exact:true}).click();
    await page.getByRole("group",{name:"Files view"}).getByRole("button",{name:"Pages"}).click();
    await expect(page.locator(".pages-card .nav-button")).toHaveCount(4);
    await page.screenshot({path:info.outputPath("pages-project.png")});
  }finally{
    await app?.close();
    fixture.stdin!.end();
    fixture.kill();
    await rm(profile,{recursive:true,force:true});
  }
});
