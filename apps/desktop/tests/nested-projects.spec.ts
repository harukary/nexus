import { _electron as electron, test, expect, type ElectronApplication } from "@playwright/test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { NexusApiClient } from "@nexus/client/client";

test("nested Projects keep parent and child Thread, Git and navigation scopes independent", async()=>{
  test.setTimeout(90000);
  const profile=await mkdtemp(join(tmpdir(),"nexus-desktop-nested-"));
  const fixture=spawn(process.execPath,["--import","tsx",resolve("tests/fixture-daemon.mjs")],{cwd:resolve("../.."),stdio:["pipe","pipe","pipe"]});
  const lines=createInterface({input:fixture.stdout!});
  let stderr="",app:ElectronApplication|undefined;
  fixture.stderr!.on("data",data=>{stderr=(stderr+String(data)).slice(-2000);});
  try {
    const [host]=await new Promise<Array<{name:string;origin:string;serverId:string;qrPayload:string;allowed:string}>>((res,rej)=>{
      const timer=setTimeout(()=>rej(new Error("Fixture startup timed out: "+stderr)),20000);
      lines.on("line",line=>{if(line.startsWith("NEXUS_FIXTURE ")){clearTimeout(timer);res(JSON.parse(line.slice(14)));}});
      fixture.once("exit",code=>{clearTimeout(timer);rej(new Error("Fixture exited: "+code+" "+stderr));});
      fixture.once("error",error=>{clearTimeout(timer);rej(error);});
    });
    const client=new NexusApiClient({origin:host.origin,allowLoopbackHttp:true,token:"test-token"});
    const parentPath=host.allowed;
    const sitePath=join(parentPath,"website");
    await mkdir(sitePath);
    // An actual independent child repository, not a simulated path.
    execFileSync("git",["init","-b","main"],{cwd:sitePath,stdio:"ignore"});
    await writeFile(join(sitePath,"README.md"),"Website fixture\n");
    execFileSync("git",["add","README.md"],{cwd:sitePath});
    execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","initial"],{cwd:sitePath,stdio:"ignore"});
    const parent=(await client.createProject({path:parentPath,name:"Product"})).project;
    const website=(await client.createProject({path:sitePath,name:"Website"})).project;
    // A large unrelated history must not hide a project-specific thread.
    for(let i=0;i<52;i++)await client.createConversation({projectId:"fixture",target:{rootId:"primary"},title:"Core history "+i});
    await client.createConversation({projectId:website.id,target:{rootId:"primary"},title:"Website history"});
    const before=await client.listProjects();
    expect(before.projects.find(p=>p.id===parent.id)?.path).toBe(parentPath);
    expect(before.projects.find(p=>p.id==="fixture")?.path).toBe(join(parentPath,"repo"));
    expect(before.projects.find(p=>p.id===website.id)?.path).toBe(sitePath);
    app=await electron.launch({args:[resolve("."),"--user-data-dir="+profile]});
    const page=await app.firstWindow();
    await page.getByRole("button",{name:"Connect a host",exact:true}).click();
    await page.getByLabel("Connection name").fill(host.name);
    await page.getByLabel("Pairing JSON").fill(host.qrPayload);
    await page.getByRole("button",{name:"Connect host",exact:true}).click();
    await expect(page.getByRole("button",{name:"Add project on "+host.name,exact:true})).toBeVisible({timeout:15000});
    await page.getByRole("button",{name:"Close dialog"}).click();
    const parentRow=page.locator(".project-row").filter({has:page.getByRole("button",{name:"Product",exact:true})});
    const parentToggle=parentRow.locator(".project-chevron");
    const corePlus=page.getByRole("button",{name:"New thread in Alpha project",exact:true});
    const sitePlus=page.getByRole("button",{name:"New thread in Website",exact:true});
    await expect(parentToggle).toBeVisible();
    await expect(parentToggle).toHaveAttribute("aria-expanded","false");
    await parentToggle.click();
    await expect(corePlus).toBeVisible();
    await expect(sitePlus).toBeVisible();
    const offsets=await page.locator(".project").evaluateAll(rows=>rows.filter(row=>row.querySelector(".project-toggle")?.textContent?.trim() && ["Product","Alpha project","Website"].includes(row.querySelector(".project-toggle")!.textContent!.trim())).map(row=>[row.querySelector(".project-toggle")!.textContent!.trim(),parseFloat(getComputedStyle(row).paddingLeft)]));
    expect(Object.fromEntries(offsets)).toMatchObject({Product:0,"Alpha project":12,Website:12});
    await parentToggle.click();
    await expect(corePlus).toBeHidden();
    await expect(sitePlus).toBeHidden();
    await page.getByRole("textbox",{name:"Search threads"}).fill("Website");
    await expect(sitePlus).toBeVisible();
    await expect(parentToggle).toBeVisible();
    await expect(corePlus).toBeHidden();
    await page.getByRole("textbox",{name:"Search threads"}).fill("");
    await expect(sitePlus).toBeHidden();
    await expect(parentToggle).toHaveAttribute("aria-expanded","false");
    await parentToggle.click();
    await page.getByRole("button",{name:"Expand Website",exact:true}).click();
    await expect(page.getByRole("button",{name:"Website history",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Website history",exact:true}).click({button:"right"});
    const rowMenu=page.getByRole("dialog",{name:"Actions for Website history",exact:true});
    await expect(rowMenu).toBeVisible();
    await rowMenu.getByRole("button",{name:"Rename",exact:true}).click();
    const rename=page.getByRole("dialog",{name:"Rename thread",exact:true});
    await rename.getByLabel("Thread title").fill("Website renamed");
    await rename.getByRole("button",{name:"Rename",exact:true}).click();
    await expect(page.getByRole("button",{name:"Website renamed",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Thread actions for Website renamed",exact:true}).focus();
    await page.keyboard.press("Enter");
    const menu=page.getByRole("dialog",{name:"Actions for Website renamed",exact:true});
    await expect(menu).toBeVisible();
    await menu.getByRole("button",{name:"Pin",exact:true}).click();
    await page.getByRole("dialog",{name:"Pin thread",exact:true}).getByRole("button",{name:"Pin",exact:true}).click();
    await expect(page.getByRole("button",{name:"Thread actions for Website renamed",exact:true})).toBeVisible();
    await expect(page.getByRole("dialog",{name:"Pin thread",exact:true})).toHaveCount(0);
    await expect.poll(async()=>(await client.listNavigation({projectId:website.id})).conversations.find(c=>c.title==="Website renamed")?.pinned).toBe(true);
    await parentRow.getByRole("button",{name:"Product",exact:true}).click();
    await expect(page.locator(".project-workspace")).toContainText("No threads");
    await page.locator(".project-workspace").getByRole("tab",{name:"Files",exact:true}).click();
    await expect(page.locator(".project-workspace").getByLabel("Project root")).toHaveValue("primary");
    // With no tab open the shortcut has no Project to preselect.
    while(await page.getByRole("button",{name:"Close tab",exact:true}).count())await page.getByRole("button",{name:"Close tab",exact:true}).first().click();
    // Global picker: select by stable project ID, with an unambiguous path label.
    await page.keyboard.press("Control+n");
    const picker=page.getByRole("dialog",{name:"New thread",exact:true});
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("option",{name:"Product / Website",exact:true})).toHaveAttribute("value",website.id);
    await picker.getByRole("button",{name:"Cancel",exact:true}).click();

    async function create(name:string,id:string,rootId="primary"){
      const ids=new Set((await client.listNavigation({projectId:id,limit:100})).conversations.map(c=>c.conversationId));
      await page.getByRole("button",{name:"New thread in "+name,exact:true}).click();
      const dialog=page.getByRole("dialog",{name:"New thread · "+name,exact:true});
      await expect(dialog.getByLabel("Worktree")).toHaveValue("primary");
      if(rootId!=="primary")await dialog.getByLabel("Worktree").selectOption(rootId);
      await dialog.getByRole("button",{name:"Create thread",exact:true}).click();
      await expect(dialog).toBeHidden();
      const rows=(await client.listNavigation({projectId:id,limit:100})).conversations;
      const created=rows.find(c=>!ids.has(c.conversationId));
      expect(created).toBeDefined();
      const snap=await client.getSnapshot(created!.conversationId);
      expect(snap.project?.id).toBe(id);
      expect(snap.workTarget).toEqual({projectId:id,rootId,workingDirectory:"."});
      return created!.conversationId;
    }
    await create("Product",parent.id);
    const coreWorktrees=await client.listProjectWorktrees("fixture");
    const worktree=coreWorktrees.worktrees.find(row=>!row.isPrimary)!;
    expect(worktree).toBeDefined();
    await create("Alpha project","fixture",worktree.rootId);
    const siteThread=await create("Website",website.id);
    expect((await client.listNavigation({projectId:parent.id,limit:50})).conversations.some(c=>c.conversationId===siteThread)).toBe(false);
    expect((await client.getGitStatus(website.id)).branch).toBe("main");
    // Unregistering the parent must not cascade into independent children.
    await client.deleteProject(parent.id);
    await expect(parentToggle).toBeHidden({timeout:40000});
    await expect(sitePlus).toBeVisible();
    expect((await client.getSnapshot(siteThread)).project?.id).toBe(website.id);
  } finally {
    await app?.close();
    fixture.stdin?.end();
    fixture.kill("SIGTERM");
    await rm(profile,{recursive:true,force:true});
  }
});
