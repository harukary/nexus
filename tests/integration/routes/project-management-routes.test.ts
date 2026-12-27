import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import {unassignedFileRootId} from "../../../src/projects/unassigned-file-root.js";

const admin = { authorization: "Bearer test-token" };
let ctx: TestAppContext;
let base: string;
let allowed: string;
let outside: string;
let device: { authorization: string };

const mkdir = (...parts: string[]): string => {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const call = async (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: Record<string, unknown>,
  headers: Record<string, string> = device
): Promise<{ status: number; body: any }> => {
  const response = await ctx.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { status: response.statusCode, body: response.json() };
};

beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-project-mgmt-")));
  allowed = mkdir(base, "allowed");
  outside = mkdir(base, "outside");
  const nexusHome = mkdir(base, "home");
  fs.writeFileSync(
    path.join(nexusHome, "config.jsonc"),
    JSON.stringify({ version: 1, security: { deviceProjectRoots: [allowed] } })
  );
  ctx = createTestApp({ env: { NEXUS_HOME: nexusHome } });
  const pairing = await call("POST", "/api/devices/pairing", { origin: "https://my-host.tail.ts.net:8445" }, admin);
  const paired = await call(
    "POST",
    "/api/devices/pair",
    { serverId: pairing.body.serverId, code: pairing.body.code, deviceName: "Pixel", platform: "android" },
    {}
  );
  device = { authorization: `Bearer ${paired.body.token}` };
});

afterEach(async () => {
  await ctx.close();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("project management", () => {
  it("persists authorized unassigned cwd, preserves provenance, forks without registering, and fails closed after revocation",async()=>{
    const first=mkdir(allowed,"first"), second=mkdir(allowed,"second");
    const secret=mkdir(allowed,".ssh");
    fs.symlinkSync(outside,path.join(allowed,"external"));
    const send=vi.spyOn(ctx.appServerClient,"sendUserMessage").mockResolvedValue({threadId:"fixture-session",turnId:"fixture-turn"});
    for(const cwd of [outside,secret,path.join(allowed,"external"),allowed+"/../outside","relative",path.join(allowed,"missing")]){
      const rejected=await call("POST","/api/conversations",{title:"Denied",cwd});
      expect([400,403]).toContain(rejected.status);
    }
    expect(ctx.store.conversations.list("default",100)).toHaveLength(0);
    const created=await call("POST","/api/conversations",{title:"No project cwd",cwd:first});
    const target={projectId:null,rootId:unassignedFileRootId(first),workingDirectory:first};
    expect(created).toMatchObject({status:201,body:{project:null,workTarget:target}});
    const id=created.body.conversationId;
    expect(ctx.store.conversations.getUnassignedCwd("default",id)).toBe(first);
    expect(ctx.store.listProjects({workspaceId:"default"})).toEqual([]);
    expect((await call("GET","/api/conversations/navigation?unassigned=true")).body.conversations).toMatchObject([{conversationId:id,project:null}]);
    const sent=await call("POST","/api/conversations/"+id+"/messages",{text:"Read the folder",clientRequestId:"cwd-send"});
    expect(sent.status).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].overrides?.cwd).toBe(first);
    ctx.store.conversations.markTurn({workspaceId:"default",backendKind:sent.body.backend,backendSessionId:sent.body.threadId,turnId:sent.body.turnId,status:"completed"});
    const snapshot=(await call("GET","/api/conversations/"+id+"/snapshot")).body;
    expect(snapshot.turns[0].workTarget).toEqual(target);
    expect(snapshot.messages[0].sourceWorkTarget).toEqual(target);
    const forkBase={boundary:{kind:"latest",expectedSeq:snapshot.latestSeq},intent:{kind:"fork"}};
    const inherited=await call("POST","/api/conversations/"+id+"/forks",{...forkBase,clientRequestId:"inherit"});
    expect(inherited.status).toBe(201);
    expect(inherited.body.conversation.workTarget).toEqual(target);
    const changed=await call("POST","/api/conversations/"+id+"/forks",{...forkBase,clientRequestId:"changed",cwd:second});
    expect(changed.status).toBe(201);
    expect(changed.body.conversation.workTarget).toEqual({...target,rootId:unassignedFileRootId(second),workingDirectory:second});
    expect(changed.body.forkMode).toBe("context_handoff");
    const child=changed.body.conversation.conversationId;
    expect((await call("GET","/api/conversations/"+child+"/snapshot")).body.messages[0].sourceWorkTarget).toEqual(target);
    expect((await call("POST","/api/conversations/"+id+"/forks",{...forkBase,clientRequestId:"changed",cwd:second})).body.conversation.conversationId).toBe(child);
    expect((await call("POST","/api/conversations/"+id+"/forks",{...forkBase,clientRequestId:"changed",cwd:first})).status).toBe(409);
    expect((await call("POST","/api/conversations",{projectId:"anything",cwd:first})).status).toBe(400);
    expect(ctx.store.listReferencedWorkPaths()).toContain(first);
    expect(ctx.store.listProjects({workspaceId:"default"})).toEqual([]);
    // An authorized path cannot silently follow a replacement link, even to another allowed directory.
    fs.rmdirSync(first);fs.symlinkSync(second,first);
    expect((await call("POST","/api/conversations/"+id+"/messages",{text:"Do not send",clientRequestId:"retarget"})).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    fs.writeFileSync(path.join(ctx.env.NEXUS_HOME,"config.jsonc"),JSON.stringify({version:1,security:{deviceProjectRoots:[]}}));
    expect((await call("POST","/api/conversations/"+child+"/messages",{text:"Do not send",clientRequestId:"revoked"})).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(1);
  },30000);

  it("uses one explicit unassigned cwd for Files, ordinary CRUD and Composer references",async()=>{
    const cwd=mkdir(allowed,"loose"),other=mkdir(allowed,"other");
    const folder=mkdir(cwd,"docs");
    fs.writeFileSync(path.join(folder,"readme.md"),"fixture needle\nsecond line\n");
    fs.writeFileSync(path.join(cwd,".env"),"SYNTHETIC_ONLY=fixture needle");
    fs.writeFileSync(path.join(cwd,".gitignore"),"ignored.txt\n");
    fs.writeFileSync(path.join(cwd,"ignored.txt"),"fixture needle");
    fs.writeFileSync(path.join(mkdir(cwd,"node_modules"),"generated.js"),"fixture needle");
    fs.writeFileSync(path.join(mkdir(cwd,".nexus"),"private.txt"),"fixture needle");
    fs.writeFileSync(path.join(mkdir(cwd,".config","gh"),"private.txt"),"fixture needle");
    fs.writeFileSync(path.join(mkdir(cwd,".worktree","other"),"private.txt"),"fixture needle");
    fs.writeFileSync(path.join(other,"outside.md"),"fixture needle");
    fs.symlinkSync(other,path.join(cwd,"external"));
    const created=await call("POST","/api/conversations",{cwd});
    expect(created.status).toBe(201);
    const id=created.body.conversationId,rootId=created.body.workTarget.rootId;
    expect(rootId).toBe(unassignedFileRootId(cwd));
    const thread="/api/conversations/"+id,files=thread+"/files";
    const endpoint=(suffix="",params:Record<string,string>={})=>files+suffix+"?"+new URLSearchParams({rootId,...params});
    const listing=await call("GET",endpoint());
    expect(listing.status).toBe(200);
    expect(listing.body.rootId).toBe(rootId);
    expect(listing.body.entries.map((entry:{name:string})=>entry.name)).toEqual(["docs",".config",".gitignore","ignored.txt"].sort((a,b)=>a.localeCompare(b)).sort((a,b)=>Number(["docs",".config"].includes(b))-Number(["docs",".config"].includes(a))));
    expect(listing.body.write.rootToken).toMatch(/^[a-f0-9]{64}$/);
    const expanded=await call("GET",endpoint("",{includeHidden:"true"}));
    expect(expanded.body.entries.map((entry:{name:string})=>entry.name)).toContain("node_modules");
    const search=await call("GET",endpoint("/search",{q:"fixture needle",mode:"content"}));
    expect(search.status).toBe(200);
    expect(search.body.matches.map((entry:{path:string})=>entry.path)).toEqual(["docs/readme.md"]);
    const complete=await call("GET",thread+"/completions?kind=file&query=docs");
    expect(complete.status).toBe(200);
    expect(complete.body.items.map((item:{reference:unknown})=>item.reference)).toEqual([
      {kind:"directory",rootId,path:"docs"},{kind:"file",rootId,path:"docs/readme.md"}
    ]);
    const content=await call("GET",endpoint("/content",{path:"docs/readme.md"}));
    expect(content.body.lines).toEqual(["fixture needle","second line",""]);
    const binary=await ctx.app.inject({method:"GET",url:endpoint("/download",{path:"docs/readme.md"}),headers:device});
    expect(binary.statusCode).toBe(200);
    expect(binary.body).toBe("fixture needle\nsecond line\n");
    const reveal={...device,"X-Nexus-Reveal-Sensitive":"true"};
    for(const denied of [".env",".nexus/private.txt",".config/gh/private.txt",".worktree/other/private.txt","external/outside.md","../other/outside.md"]){
      const result=await call("GET",endpoint("/content",{path:denied}),undefined,reveal);
      expect([400,403,404],denied).toContain(result.status);
      expect(JSON.stringify(result.body)).not.toContain("fixture needle");
    }
    expect((await call("GET",endpoint("",{rootId:"primary"}))).status).toBe(404);
    expect((await call("GET",endpoint("",{rootId:unassignedFileRootId(other)}))).status).toBe(404);
    const token=listing.body.write.rootToken;
    const mutate=(operation:Record<string,unknown>)=>call("POST",files+"/mutate",{rootId,rootToken:token,...operation});
    expect((await mutate({action:"create-file",path:"new.md"})).status).toBe(200);
    const editable=await call("GET",endpoint("/editable",{rootToken:token,path:"new.md"}));
    expect(editable.status).toBe(200);
    expect((await mutate({action:"save",path:"new.md",revision:editable.body.revision,text:"Updated\n"})).status).toBe(200);
    expect(fs.readFileSync(path.join(cwd,"new.md"),"utf8")).toBe("Updated\n");
    expect((await mutate({action:"save",path:"new.md",revision:editable.body.revision,text:"stale"})).status).toBe(409);
    expect((await mutate({action:"create-file",path:".nexus/should-not-exist"})).status).toBe(403);
    expect((await mutate({action:"create-file",path:"../other/should-not-exist"})).status).toBeGreaterThanOrEqual(400);
    const send=vi.spyOn(ctx.appServerClient,"sendUserMessage").mockResolvedValue({threadId:"fixture-session",turnId:"fixture-turn"});
    const bad=await call("POST",thread+"/messages",{clientRequestId:"bad-file",text:"Read",fileRefs:[{rootId,path:".env"}]});
    expect(bad.status).toBe(400);
    const accepted=await call("POST",thread+"/messages",{clientRequestId:"good-file",text:"Read",fileRefs:[{rootId,path:"docs/readme.md",revision:content.body.revision,startLine:1,endLine:1}]});
    expect(accepted.status,JSON.stringify(accepted.body)).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].message).toContain("fixture needle");
    expect(send.mock.calls[0]![0].message).not.toContain("second line");
    const snapshot=await call("GET",thread+"/snapshot");
    expect(snapshot.body.messages[0]).toMatchObject({sourceWorkTarget:{projectId:null,rootId,workingDirectory:cwd},
      fileRefs:[{kind:"file",rootId,path:"docs/readme.md",revision:content.body.revision,startLine:1,endLine:1}]});
    expect(ctx.store.listProjects({workspaceId:"default"})).toEqual([]);
    const unbound=await call("POST","/api/conversations",{});
    expect((await call("GET","/api/conversations/"+unbound.body.conversationId+"/files?rootId="+rootId)).status).toBe(404);
    expect((await call("GET","/api/conversations/"+unbound.body.conversationId+"/completions?kind=file")).body.items).toEqual([]);
    expect((await call("GET",endpoint(),undefined,{})).status).toBe(401);
    fs.writeFileSync(path.join(ctx.env.NEXUS_HOME,"config.jsonc"),JSON.stringify({version:1,security:{deviceProjectRoots:[]}}));
    expect((await call("GET",endpoint())).status).toBe(404);
    expect((await call("POST",files+"/mutate",{rootId,rootToken:token,action:"create-file",path:"revoked.md"})).status).toBe(404);
    expect((await call("GET",thread+"/completions?kind=file")).status).toBe(403);
    expect(fs.existsSync(path.join(cwd,"revoked.md"))).toBe(false);
  },30000);

  it("does not grant access across registered subroots or upgrade a read-only registered directory",async()=>{
    const cwd=mkdir(allowed,"workspace"),project=mkdir(cwd,"project"),locked=mkdir(project,"locked");
    fs.writeFileSync(path.join(project,"main.md"),"project fixture");
    fs.writeFileSync(path.join(locked,"locked.md"),"locked fixture");
    ctx.store.createProject({workspaceId:"default",id:"project",name:"Fixture",primaryRoot:project});
    ctx.store.upsertProjectRoot({workspaceId:"default",projectId:"project",path:locked,access:"read_only"});
    const create=async(dir:string)=>{
      const created=await call("POST","/api/conversations",{cwd:dir});
      expect(created.status).toBe(201);
      const thread="/api/conversations/"+created.body.conversationId,rootId=created.body.workTarget.rootId;
      return {thread,rootId,files:thread+"/files",query:"?rootId="+rootId};
    };
    const parent=await create(cwd);
    expect((await call("GET",parent.files+parent.query)).body.entries).toEqual([]);
    expect((await call("GET",parent.files+"/content"+parent.query+"&path=project/main.md")).status).toBe(403);
    const scoped=await create(project);
    expect((await call("GET",scoped.files+scoped.query)).body.entries.map((entry:{name:string})=>entry.name)).toEqual(["main.md"]);
    const readOnly=await create(locked);
    const result=await call("GET",readOnly.files+readOnly.query);
    expect(result.status).toBe(200);
    expect(result.body.write).toBeUndefined();
    expect((await call("GET",readOnly.files+"/content"+readOnly.query+"&path=locked.md")).body.lines).toEqual(["locked fixture"]);
    expect((await call("POST",readOnly.files+"/mutate",{rootId:readOnly.rootId,rootToken:"a".repeat(64),action:"create-file",path:"no.md"})).status).toBe(403);
    const context=await call("GET",scoped.thread+"/completions?kind=context");
    expect(context.body.items.some((item:{detail:string})=>item.detail==="repository")).toBe(false);
    const projectThread=await call("POST","/api/conversations",{projectId:"project"});
    expect((await call("GET","/api/conversations/"+projectThread.body.conversationId+"/files?rootId=primary")).status).toBe(404);
    expect(fs.existsSync(path.join(locked,"no.md"))).toBe(false);
  },30000);

  it("lets a device register folders only inside the configured parent folders", async () => {
    const app = mkdir(allowed, "app");
    const created = await call("POST", "/api/projects", { path: app, name: "My App" });
    expect(created).toMatchObject({ status: 201, body: { created: true, project: { id: "my-app", name: "My App" } } });
    expect((await call("POST", "/api/projects", { path: app })).body.created).toBe(false);

    const secret = mkdir(outside, "secret");
    fs.symlinkSync(secret, path.join(allowed, "link"));
    for (const target of [
      secret,
      path.join(outside, "missing"),
      `${allowed}/../outside/secret`,
      path.join(allowed, "link"),
      `${allowed}-sibling`,
      "~"
    ]) {
      expect(await call("POST", "/api/projects", { path: target }), target).toEqual({
        status: 403,
        body: { error: "project_path_not_allowed" }
      });
    }
    expect((await call("POST", "/api/projects", { path: "app" })).body.error).toBe("project_path_not_absolute");
    expect(await call("POST", "/api/projects", { path: path.join(allowed, "missing") })).toEqual({
      status: 400,
      body: { error: "project_path_not_directory" }
    });
    // The local administrator keeps access to any folder.
    expect((await call("POST", "/api/projects", { path: secret }, admin)).status).toBe(201);

    const list = await call("GET", "/api/projects");
    expect(list.body.deviceProjectRoots).toEqual([allowed]);
    expect(Object.fromEntries(list.body.projects.map((p: any) => [p.id, p.path]))).toEqual({
      "my-app": app,
      secret: null
    });
    const summary=await call("GET","/api/projects?view=summary&q=my-app");
    expect(summary.body.projects).toHaveLength(1);
    expect(summary.body.projects[0]).toMatchObject({id:"my-app",path:app});
    expect(summary.body.projects[0]).not.toHaveProperty("gitBranch");
    expect(summary.body.projects[0]).not.toHaveProperty("dirtyCount");
  });

  it("renames at any time but moves the path only while no conversation uses the project", async () => {
    const first = mkdir(allowed, "first");
    const second = mkdir(allowed, "second");
    const third = mkdir(allowed, "third");
    await call("POST", "/api/projects", { path: first });
    await call("POST", "/api/projects", { path: third });

    expect((await call("PATCH", "/api/projects/first", { path: outside })).status).toBe(403);
    expect((await call("PATCH", "/api/projects/first", { path: third })).body.error).toBe("project_path_in_use");
    expect((await call("PATCH", "/api/projects/first", {})).status).toBe(400);
    expect((await call("PATCH", "/api/projects/none", { name: "x" })).status).toBe(404);
    expect((await call("PATCH", "/api/projects/first", { path: second })).status).toBe(200);

    expect((await call("POST", "/api/conversations", { projectId: "first", title: "Chat" })).status).toBe(201);
    expect(await call("PATCH", "/api/projects/first", { path: first })).toEqual({
      status: 409,
      body: { error: "project_has_conversations" }
    });
    expect((await call("PATCH", "/api/projects/first", { name: "Renamed", path: second })).status).toBe(200);
    const project = (await call("GET", "/api/projects")).body.projects.find((p: any) => p.id === "first");
    expect(project).toMatchObject({ name: "Renamed", path: second, iconPath: null, conversationCount: 1, activeConversationCount: 1 });
    const summary = async () => (await call("GET", "/api/projects?view=summary")).body.projects.find((p: any) => p.id === "first");
    const [thread] = (await call("GET", "/api/conversations/navigation?projectId=first")).body.conversations;
    const current = (await call("GET", `/api/conversations/${thread.conversationId}?view=summary`)).body;
    expect(await call("PATCH", `/api/conversations/${thread.conversationId}`, { expectedRevision: current.attrRevision, archived: true })).toMatchObject({ status: 200 });
    expect(await summary()).toMatchObject({ conversationCount: 1, activeConversationCount: 0 });

    // Pinning is independent of the name, path and icon, and keeps updatedAt.
    const { updatedAt } = await summary();
    expect(await summary()).toMatchObject({ pinned: false });
    expect(await call("PATCH", "/api/projects/first", { pinned: true })).toMatchObject({ status: 200, body: { project: { pinned: true, updatedAt } } });
    expect(await summary()).toMatchObject({ pinned: true, name: "Renamed", updatedAt });
    expect((await call("PATCH", "/api/projects/first", { name: "Renamed again" })).body.project.pinned).toBe(true);
    expect((await call("PATCH", "/api/projects/first", { pinned: "yes" })).status).toBe(400);
    expect(await call("PATCH", "/api/projects/first", { pinned: false })).toMatchObject({ status: 200, body: { project: { pinned: false } } });

    // Project icon path validation and persistence.
    fs.writeFileSync(path.join(second, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(second, "notes.txt"), "not an image");
    expect((await call("PATCH", "/api/projects/first", { iconPath: "notes.txt" })).status).toBe(400);
    expect((await call("PATCH", "/api/projects/first", { iconPath: "../icon.png" })).status).toBe(400);
    expect((await call("PATCH", "/api/projects/first", { iconPath: "missing.png" })).status).toBe(404);
    expect(await call("PATCH", "/api/projects/first", { iconPath: "icon.png" })).toMatchObject({
      status: 200,
      body: { project: { id: "first", iconPath: "icon.png" } }
    });
    expect((await call("GET", "/api/projects")).body.projects.find((p: any) => p.id === "first").iconPath).toBe("icon.png");

    // GET /api/projects/:id/icon serves the image with ETag and honors If-None-Match.
    const iconRes = await ctx.app.inject({ method: "GET", url: "/api/projects/first/icon", headers: device });
    expect(iconRes.statusCode).toBe(200);
    expect(iconRes.headers["content-type"]).toBe("image/png");
    expect(iconRes.headers["cache-control"]).toBe("private, no-cache");
    const iconEtag = String(iconRes.headers.etag ?? "");
    expect(iconEtag).toMatch(/^"[0-9a-f]{16}"$/);
    const icon304 = await ctx.app.inject({
      method: "GET",
      url: "/api/projects/first/icon",
      headers: { ...device, "if-none-match": iconEtag }
    });
    expect(icon304.statusCode).toBe(304);
    expect(icon304.rawPayload.length).toBe(0);

    // Non-sensitive file downloads also return ETag and honor If-None-Match.
    const dlRes = await ctx.app.inject({
      method: "GET",
      url: "/api/projects/first/files/download?rootId=primary&path=icon.png",
      headers: device
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.headers["cache-control"]).toBe("private, no-cache");
    const dlEtag = String(dlRes.headers.etag ?? "");
    expect(dlEtag).toMatch(/^"[0-9a-f]{16}"$/);
    const dl304 = await ctx.app.inject({
      method: "GET",
      url: "/api/projects/first/files/download?rootId=primary&path=icon.png",
      headers: { ...device, "if-none-match": dlEtag }
    });
    expect(dl304.statusCode).toBe(304);

    // Clearing iconPath makes the icon route return 404.
    expect(await call("PATCH", "/api/projects/first", { iconPath: null })).toMatchObject({
      status: 200,
      body: { project: { id: "first", iconPath: null } }
    });
    expect((await call("GET", "/api/projects/first/icon")).status).toBe(404);
  });

  it("deletes only the registration and leaves the conversation and folder", async () => {
    const app = mkdir(allowed, "app");
    fs.writeFileSync(path.join(app, "keep.txt"), "keep");
    await call("POST", "/api/projects", { path: app });
    const conversation = await call("POST", "/api/conversations", { projectId: "app", title: "Keep me" });
    const id = conversation.body.conversationId as string;

    expect(await call("DELETE", "/api/projects/app")).toEqual({ status: 200, body: { deleted: true } });
    expect((await call("DELETE", "/api/projects/app")).status).toBe(404);
    expect((await call("GET", "/api/projects")).body.projects).toEqual([]);
    expect(fs.readFileSync(path.join(app, "keep.txt"), "utf8")).toBe("keep");
    const listed = (await call("GET", "/api/conversations")).body.conversations.find((c: any) => c.conversationId === id);
    expect(listed).toMatchObject({ title: "Keep me", project: null });
  });

  it("does not register a deleted project again when conversations are only read", async () => {
    const app = mkdir(allowed, "app");
    const id = "native-1";

    ctx.store.conversations.ensure("default", id);
    await call("POST", "/api/projects", { path: app });
    ctx.store.bindConversationProject({ workspaceId: "default", conversationId: id, projectId: "app", workingDir: app });
    expect((await call("DELETE", "/api/projects/app")).status).toBe(200);

    const listed = await call("GET", "/api/conversations");
    expect(listed.body.conversations.map((c: any) => c.conversationId)).toContain(id);
    expect((await call("GET", `/api/conversations/${encodeURIComponent(id)}/snapshot`)).status).toBe(200);
    expect((await call("GET", `/api/conversations/${encodeURIComponent(id)}/settings`)).status).toBe(200);
    expect((await call("GET", "/api/projects")).body.projects).toEqual([]);
  });
});

describe("mobile project creation routes", () => {
  it("pages immediate folders on the paired host and reports registrations without leaving its roots", async () => {
    const registered = mkdir(allowed, "a-000");
    await call("POST", "/api/projects", { path: registered, name: "Registered" });
    for (let index = 1; index <= 101; index++) mkdir(allowed, `a-${String(index).padStart(3, "0")}`);
    mkdir(registered, "nested");
    mkdir(allowed, ".ssh");
    mkdir(allowed, "node_modules");
    fs.symlinkSync(outside, path.join(allowed, "outside-link"));
    fs.symlinkSync(path.join(outside, "missing"), path.join(allowed, "dangling-outside-link"));
    fs.symlinkSync(registered, path.join(allowed, "same-root-link"));
    fs.symlinkSync(path.join(allowed, "node_modules"), path.join(allowed, "hidden-target-alias"));
    fs.writeFileSync(path.join(allowed, "a-file"), "");
    const first = await call("GET", "/api/project-folders");
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ roots: [allowed], currentPath: allowed, parentPath: null });
    expect(first.body.entries).toHaveLength(100);
    expect(first.body.entries[0]).toEqual({
      name: "a-000", path: registered, registered: { id: "registered", name: "Registered" }
    });
    const rest = await call("GET", `/api/project-folders?cursor=${first.body.nextCursor}`);
    expect(rest.body.entries.map((entry: { name: string }) => entry.name)).toEqual(["a-100", "a-101", "same-root-link"]);
    expect((await call("GET", "/api/project-folders?prefix=hidden-target")).body.entries).toEqual([]);
    const prefix = await call("GET", "/api/project-folders?prefix=a-10");
    expect(prefix.body.entries.map((entry: { name: string }) => entry.name)).toEqual(["a-100", "a-101"]);
    expect((await call("GET", `/api/project-folders?prefix=other&cursor=${first.body.nextCursor}`)).status).toBe(400);
    const inside = await call("GET", `/api/project-folders?path=${encodeURIComponent(registered)}`);
    expect(inside.body).toMatchObject({ parentPath: allowed, registered: { id: "registered" }, entries: [{ name: "nested" }] });
    expect((await call("GET", `/api/project-folders?path=${encodeURIComponent(path.join(allowed, "node_modules"))}`)).status).toBe(200);
    const missing = await call("GET", `/api/project-folders?path=${encodeURIComponent(path.join(allowed, "missing"))}`);
    expect(missing).toMatchObject({ status: 400, body: { error: "project_path_not_directory" } });
    const empty = await call("GET", `/api/project-folders?path=${encodeURIComponent(path.join(allowed, "a-101"))}`);
    expect(empty).toMatchObject({ status: 200, body: { entries: [] } });
    for (const target of [outside, path.join(allowed, "outside-link"), path.join(allowed, "dangling-outside-link"), path.join(allowed, ".ssh"), `${allowed}/../allowed`]) {
      expect(await call("GET", `/api/project-folders?path=${encodeURIComponent(target)}`)).toMatchObject({
        status: 403, body: { error: "project_path_not_allowed" }
      });
    }
    expect((await call("GET", "/api/project-folders?folderName=outside-link")).body.destinationExists).toBe(true);
    expect((await call("GET", "/api/project-folders?folderName=available")).body.destinationExists).toBe(false);
  });

  it("accepts Git init once, keeps status device-scoped and refuses existing destinations", async () => {
    const requestId = "create-project-fixture-1";
    const endpoint = "/api/project-creation/operations";
    const payload = { requestId, source: { kind: "new" }, parentPath: allowed, folderName: "initialized" };
    expect((await call("POST", endpoint, payload, {})).status).toBe(401);
    expect((await call("POST", endpoint, { ...payload, folderName: ".." })).status).toBe(400);
    expect((await call("POST", endpoint, { ...payload, parentPath: outside })).status).toBe(403);
    const first = await call("POST", endpoint, payload);
    expect(first).toMatchObject({ status: 202, body: { id: requestId, status: "running", project: null } });
    expect(await call("POST", endpoint, { ...payload, folderName: "another" })).toMatchObject({
      status: 409, body: { error: "project_request_conflict" }
    });
    expect((await call("GET", `${endpoint}/${requestId}`, undefined, admin)).status).toBe(404);
    expect((await call("DELETE", `${endpoint}/${requestId}`)).status).toBe(404);
    await expect.poll(async () => (await call("GET", `${endpoint}/${requestId}`)).body.status).toBe("succeeded");
    expect(await call("POST", endpoint, payload)).toMatchObject({
      status: 200, body: { status: "succeeded", project: { id: "initialized", name: "initialized" } }
    });
    expect(fs.statSync(path.join(allowed, "initialized", ".git")).isDirectory()).toBe(true);
    expect((await call("GET", "/api/projects")).body.projects).toMatchObject([{ id: "initialized", conversationCount: 0 }]);
    expect(await call("POST", endpoint, { ...payload, requestId: "create-project-fixture-2" })).toMatchObject({
      status: 409, body: { error: "project_destination_exists" }
    });
  });

  it("rejects unsupported remotes with stable errors before contacting a server", async () => {
    const endpoint = "/api/project-repositories/lookup";
    expect((await call("POST", endpoint, { kind: "git", url: "file:///tmp/repo" })).body.error).toBe("project_remote_invalid");
    expect((await call("POST", endpoint, { kind: "git", url: "https://example.test/repo" })).body.error).toBe("project_remote_host_denied");
    expect((await call("POST", endpoint, { kind: "github", repository: "https://example.test/a/b" })).body.error).toBe("project_github_repository_invalid");
    expect((await call("POST", "/api/project-creation/operations", {
      requestId: "create-project-fixture-3", source: { kind: "clone", remoteUrl: "https://example.test/repo" },
      parentPath: allowed, folderName: "denied"
    })).body.error).toBe("project_remote_host_denied");
    expect(fs.existsSync(path.join(allowed, "denied"))).toBe(false);
  });
});
