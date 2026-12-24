import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hookPackageId, listHookPackages, readHookPackage, type HookScope } from "../../src/context/hook-packages.js";
import { HookApprovalStore, hookApprovalRevision, hookApprovalStatus } from "../../src/context/hook-approvals.js";
import { registerHookPackageRoutes } from "../../src/server/http/routes/hook-package-routes.js";
import { HookManagementAccess } from "../../src/context/hook-management-access.js";
import { setRequestActor } from "../../src/server/http/device-auth.js";
import type { SqliteStore } from "../../src/storage/sqlite.js";

let root: string;
let scope: HookScope;
const definition = {
  name: "check-tool", description: "Check tools", event: "PreToolUse",
  command: "node", args: ["./check.mjs"], backends: ["codex", "claude"],
  timeoutSeconds: 5,
};
function makePackage(selected: HookScope = scope, overrides: Record<string, unknown> = {}) {
  const dir = path.join(selected.root, ...(selected.origin === "project" ? [".agents"] : []), "hooks", definition.name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.json"), JSON.stringify({ ...definition, ...overrides }));
  fs.writeFileSync(path.join(dir, "check.mjs"), "process.exit(0);\n");
  return dir;
}
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hooks-")));
  scope = { origin: "user", root: path.join(root, "user") };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("Hook package source", () => {
  it("discovers no packages by default and never executes source", () => {
    expect(listHookPackages(scope)).toEqual([]);
    const dir = makePackage();
    const marker = path.join(root, "executed");
    fs.writeFileSync(path.join(dir, "check.mjs"), "import fs from 'node:fs';fs.writeFileSync(" + JSON.stringify(marker) + ",'executed');");
    const [item] = listHookPackages(scope);
    expect(item).toMatchObject({ name: definition.name, problem: null, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(fs.existsSync(marker)).toBe(false);
  });
  it("binds the digest to exact resource names and bytes", () => {
    const dir = makePackage();
    const first = readHookPackage(scope, definition.name).summary;
    fs.writeFileSync(path.join(dir, "resource.txt"), "same");
    const second = readHookPackage(scope, definition.name).summary;
    fs.renameSync(path.join(dir, "resource.txt"), path.join(dir, "other.txt"));
    expect(readHookPackage(scope, definition.name).summary.digest).not.toBe(second.digest);
    expect(first.digest).not.toBe(second.digest);
    expect(first.id).toBe(second.id);
  });
  it.each([
    { command: "node -e" }, { args: ["-e", "anything"] }, { args: ["../../outside"] },
    { timeoutSeconds: 31 }, { backends: ["codex", "codex"] }, { event: "Stop" },
    { name: "different" }, { args: ["./missing.mjs"] },
  ])("rejects invalid execution definition %j", overrides => {
    makePackage(scope, overrides);
    expect(listHookPackages(scope)[0]).toMatchObject({ problem: "invalid_package", digest: null, definition: null });
  });
  it("rejects symlinks, hardlinks and oversized files", () => {
    const dir = makePackage();
    const outside = path.join(root, "outside");
    fs.writeFileSync(outside, "private");
    fs.symlinkSync(outside, path.join(dir, "link"));
    expect(listHookPackages(scope)[0]?.problem).toBe("invalid_package");
    fs.unlinkSync(path.join(dir, "link"));
    fs.linkSync(outside, path.join(dir, "link"));
    expect(listHookPackages(scope)[0]?.problem).toBe("invalid_package");
    fs.unlinkSync(path.join(dir, "link"));
    fs.writeFileSync(path.join(dir, "big"), Buffer.alloc(2 * 1024 * 1024));
    expect(listHookPackages(scope)[0]?.problem).toBe("invalid_package");
  });
  it("rejects a symlinked source container and keeps scope identities distinct", () => {
    fs.mkdirSync(scope.root);
    fs.mkdirSync(path.join(root, "outside"));
    fs.symlinkSync(path.join(root, "outside"), path.join(scope.root, "hooks"));
    expect(() => listHookPackages(scope)).toThrow();
    expect(hookPackageId(scope, definition.name)).not.toBe(hookPackageId({origin:"common",root:scope.root}, definition.name));
    const project: HookScope = {origin:"project",root:path.join(root,"checkout"),projectId:"p",rootId:"primary"};
    fs.mkdirSync(project.root);fs.mkdirSync(path.join(root,"other"));
    expect(hookPackageId(project, definition.name)).not.toBe(hookPackageId({...project,root:path.join(root,"other")}, definition.name));
  });
});

describe("Host Hook approval", () => {
  it("requires current digest and revision, defaults disabled, invalidates stale activation, and revokes", () => {
    const dir = makePackage();
    const store = new HookApprovalStore(path.join(root, "host"));
    const readCurrentPackage = () => readHookPackage(scope, definition.name).summary;
    const item = readCurrentPackage();
    const empty = store.read();
    const initial = hookApprovalRevision(empty);
    expect(hookApprovalStatus(empty, item)).toBe("unapproved");
    const approve = { expectedRevision: initial, expectedDigest: item.digest, backends: ["codex" as const], confirm: true as const, readCurrentPackage };
    expect(() => store.approve({ ...approve, expectedDigest: "0".repeat(64) })).toThrow("hook_source_changed");
    expect(() => store.approve({ ...approve, backends: ["opencode"] })).toThrow("invalid_hook_backend");
    const registry = store.approve(approve);
    expect(registry.approvals[item.id]).toEqual({ digest: item.digest, backends: ["codex"], activations: {} });
    expect(fs.statSync(store.file).mode & 0o777).toBe(0o600);
    expect(() => store.approve(approve)).toThrow("hook_revision_conflict");
    const enabled = store.setEnabled({id:item.id, backend:"codex", enabled:true, expectedRevision:hookApprovalRevision(registry), readCurrentPackage});
    const token = enabled.approvals[item.id]?.activations.codex;
    expect(token).toBeTruthy();
    const disabled = store.setEnabled({id:item.id,backend:"codex",enabled:false,expectedRevision:hookApprovalRevision(enabled),readCurrentPackage});
    const reenabled = store.setEnabled({id:item.id,backend:"codex",enabled:true,expectedRevision:hookApprovalRevision(disabled),readCurrentPackage});
    expect(reenabled.approvals[item.id]?.activations.codex).not.toBe(token);
    fs.appendFileSync(path.join(dir,"check.mjs"), "// modified");
    expect(hookApprovalStatus(store.read(),readCurrentPackage())).toBe("source_changed");
    expect(() => store.setEnabled({id:item.id,backend:"codex",enabled:true,expectedRevision:hookApprovalRevision(reenabled),readCurrentPackage})).toThrow("hook_source_changed");
    expect(store.revoke(item.id,hookApprovalRevision(reenabled)).approvals).toEqual({});
  });
  it("does not trust a different host or a malformed private registry", () => {
    makePackage();
    const store = new HookApprovalStore(path.join(root, "host"));
    const item = readHookPackage(scope, definition.name).summary;
    store.approve({expectedRevision:hookApprovalRevision(store.read()),expectedDigest:item.digest,backends:["codex"],confirm:true,readCurrentPackage:()=>item});
    const other = new HookApprovalStore(path.join(root,"other-host"));
    expect(hookApprovalStatus(other.read(),item)).toBe("unapproved");
    fs.chmodSync(store.file,0o644);
    expect(()=>store.read()).toThrow("Invalid private Hook approval registry");
  });
});

describe("Hook administrator API", () => {
  it("requires an administrator-granted, device- and checkout-scoped management lease",async()=>{
    makePackage();
    const projectRoot=path.join(root,"project");
    fs.mkdirSync(projectRoot);execFileSync("git",["init","-q",projectRoot]);
    makePackage({origin:"project",root:projectRoot,projectId:"p",rootId:"primary"});
    const store={getProject:({projectId}:{projectId:string})=>projectId==="p"?{primaryRoot:projectRoot}:null,listProjectRoots:()=>[]} as unknown as SqliteStore;
    let now=1000000;
    const access=new HookManagementAccess(()=>now,1000);
    const app=Fastify();
    app.addHook("onRequest",async request=>{
      const deviceId=request.headers["x-device"]==="other"?"other":"device";
      setRequestActor(request,request.headers["x-role"]==="admin"?{kind:"admin"}:{kind:"device",deviceId,deviceName:deviceId,scope:"mobile_operator"});
    });
    registerHookPackageRoutes(app,{nexusHome:path.join(root,"host"),commonRoot:path.join(root,"common"),userRoot:scope.root,store,access});
    const headers={"x-role":"admin"},other={"x-device":"other"},base="/api/context/hooks",projectQuery="?projectId=p&rootId=primary";
    try{
      const request=await app.inject({method:"POST",url:base+"/access/request",payload:{confirm:true}});
      expect(request.statusCode).toBe(200);const id=request.json().requestId;
      expect(request.json().status).toBe("pending");
      expect((await app.inject({method:"GET",url:base})).json().canManage).toBe(false);
      expect((await app.inject({method:"POST",url:base+"/access/requests/"+id+"/approve",payload:{confirm:true}})).statusCode).toBe(403);
      expect((await app.inject({method:"GET",url:base+"/access/requests"})).statusCode).toBe(403);
      expect((await app.inject({method:"GET",url:base+"/access/requests",headers})).json().requests[0]).toMatchObject({requestId:id,deviceId:"device",location:null,status:"pending"});
      expect((await app.inject({method:"POST",url:base+"/access/requests/"+id+"/approve",headers,payload:{confirm:true}})).json().status).toBe("granted");
      const view=(await app.inject({method:"GET",url:base})).json();
      expect(view.canManage).toBe(true);expect(view.items[0].digest).toBeTruthy();
      expect((await app.inject({method:"GET",url:base,headers:other})).json().canManage).toBe(false);
      expect((await app.inject({method:"GET",url:base+projectQuery})).json().canManage).toBe(false);
      const sourceUrl=base+"/"+view.items[0].id+"/source";
      expect((await app.inject({method:"GET",url:sourceUrl})).statusCode).toBe(200);
      expect((await app.inject({method:"GET",url:sourceUrl,headers:other})).statusCode).toBe(403);
      const p=(await app.inject({method:"GET",url:base+projectQuery,headers})).json().items[0];
      expect((await app.inject({method:"POST",url:base+"/"+p.id+"/revoke",payload:{expectedRevision:view.revision,confirm:true}})).statusCode).toBe(404);
      now+=1001;
      expect((await app.inject({method:"GET",url:sourceUrl})).statusCode).toBe(403);
      expect((await app.inject({method:"GET",url:base})).json()).toMatchObject({canManage:false,access:{status:"locked"},revision:null});
      const next=(await app.inject({method:"POST",url:base+"/access/request"+projectQuery,payload:{confirm:true}})).json();
      expect(next.requestId).not.toBe(id);
      // A delayed administrator confirmation cannot approve a replacement request.
      expect((await app.inject({method:"POST",url:base+"/access/requests/"+id+"/approve",headers,payload:{confirm:true}})).statusCode).toBe(409);
      expect((await app.inject({method:"GET",url:base+projectQuery})).json()).toMatchObject({canManage:false,access:{status:"pending",requestId:next.requestId}});
      await app.inject({method:"POST",url:base+"/access/requests/"+next.requestId+"/approve",headers,payload:{confirm:true}});
      expect((await app.inject({method:"GET",url:base+projectQuery})).json().canManage).toBe(true);
      expect((await app.inject({method:"GET",url:base})).json().canManage).toBe(false);
      expect((await app.inject({method:"DELETE",url:base+"/access/request"+projectQuery})).json().status).toBe("locked");
      expect((await app.inject({method:"GET",url:base+projectQuery})).json().canManage).toBe(false);
    }finally{await app.close();}
  });
  it("creates and edits source only with exact current revisions and invalidates approval",async()=>{
    const commonScope:HookScope={origin:"common",root:path.join(root,"common")};
    makePackage(commonScope);
    const app=Fastify(),headers={"x-role":"admin"},base="/api/context/hooks";
    app.addHook("onRequest",async request=>{
      setRequestActor(request,request.headers["x-role"]==="admin"?{kind:"admin"}:{kind:"device",deviceId:"device",deviceName:"device",scope:"mobile_operator"});
    });
    registerHookPackageRoutes(app,{nexusHome:path.join(root,"host"),commonRoot:commonScope.root,userRoot:scope.root,store:{} as SqliteStore});
    try{
      const view=(await app.inject({method:"GET",url:base,headers})).json();
      expect(view.creationToken).toMatch(/^[a-f0-9]{64}$/);
      const marker=path.join(root,"never-executed");
      const script="import fs from 'node:fs';fs.writeFileSync("+JSON.stringify(marker)+",'unexpected');";
      const payload={rootToken:view.creationToken,definition,script};
      expect((await app.inject({method:"POST",url:base,payload})).statusCode).toBe(403);
      expect((await app.inject({method:"POST",url:base,headers,payload:{...payload,rootToken:"0".repeat(64)}})).statusCode).toBe(409);
      const created=await app.inject({method:"POST",url:base,headers,payload});
      expect(created.statusCode).toBe(201);
      const id=created.json().id,item=created.json().current.items.find((row:{id:string})=>row.id===id);
      expect(item).toMatchObject({origin:"user",approval:"unapproved",publication:"unverified"});
      expect((await app.inject({method:"POST",url:base,headers,payload})).statusCode).toBe(409);
      expect(fs.existsSync(marker)).toBe(false);
      const common=created.json().current.items.find((row:{origin:string})=>row.origin==="common");
      const commonSource=(await app.inject({method:"GET",url:base+"/"+common.id+"/source",headers})).json();
      expect(commonSource.rootToken).toBeNull();expect(commonSource.files.every((file:{revision:unknown})=>file.revision===null)).toBe(true);
      const sourceUrl=base+"/"+id+"/source";
      const source=(await app.inject({method:"GET",url:sourceUrl,headers})).json();
      expect(source.digest).toBe(item.digest);
      const file=source.files.find((row:{name:string})=>row.name==="check.mjs");
      expect(file.text).toBe(script);expect(file.revision).toMatch(/^[a-f0-9]{64}$/);
      const edit={rootToken:source.rootToken,expectedDigest:source.digest,name:file.name,revision:file.revision,text:"// updated"};
      const approve=await app.inject({method:"POST",url:base+"/"+id+"/approve",headers,payload:{expectedRevision:created.json().current.revision,expectedDigest:item.digest,backends:["codex"],confirm:true}});
      expect(approve.statusCode).toBe(200);
      expect((await app.inject({method:"PUT",url:sourceUrl,payload:edit})).statusCode).toBe(403);
      expect((await app.inject({method:"PUT",url:sourceUrl,headers,payload:{...edit,name:"../../other"}})).statusCode).toBe(404);
      const manifest=source.files.find((row:{name:string})=>row.name==="hook.json");
      expect((await app.inject({method:"PUT",url:sourceUrl,headers,payload:{...edit,name:"hook.json",revision:manifest.revision,text:"{}"}})).statusCode).toBe(400);
      const saved=await app.inject({method:"PUT",url:sourceUrl,headers,payload:edit});
      expect(saved.statusCode).toBe(200);
      expect(saved.json().current.items.find((row:{id:string})=>row.id===id)).toMatchObject({approval:"source_changed",publication:"unverified"});
      expect((await app.inject({method:"PUT",url:sourceUrl,headers,payload:edit})).statusCode).toBe(409);
      expect(readHookPackage(scope,definition.name).files.get("check.mjs")?.toString()).toBe("// updated");
      expect(fs.existsSync(marker)).toBe(false);
    }finally{await app.close();}
  });
  it("keeps inspection and explicit source approval separate from native activation", async () => {
    const dir = makePackage();
    const projectRoot = path.join(root,"project");
    fs.mkdirSync(projectRoot);
    execFileSync("git",["init","-q",projectRoot]);
    const projectScope: HookScope = {origin:"project",root:projectRoot,projectId:"p",rootId:"primary"};
    makePackage(projectScope);
    const store = {
      getProject: ({projectId}: {projectId:string}) => projectId==="p" ? {primaryRoot:projectRoot} : null,
      listProjectRoots: () => [],
    } as unknown as SqliteStore;
    const app = Fastify();
    app.addHook("onRequest",async request => {
      setRequestActor(request, request.headers["x-role"] === "admin" ? {kind:"admin"} :
        {kind:"device",deviceId:"device",deviceName:"device",scope:"mobile_operator"});
    });
    registerHookPackageRoutes(app,{nexusHome:path.join(root,"host"),commonRoot:path.join(root,"common"),userRoot:scope.root,store});
    try {
      const headers = {"x-role":"admin"};
      const deviceView=await app.inject({method:"GET",url:"/api/context/hooks"});
      expect(deviceView.statusCode).toBe(200);
      expect(deviceView.json()).toMatchObject({canManage:false,revision:null,items:[{digest:null}]});
      expect(deviceView.json().items[0].definition.command).toBeUndefined();
      expect(deviceView.json().items[0].definition.args).toBeUndefined();
      const listed = (await app.inject({method:"GET",url:"/api/context/hooks",headers})).json();
      const item = listed.items[0];
      expect(item).toMatchObject({approval:"unapproved",publication:"unverified",activationAvailable:false});
      const project = await app.inject({method:"GET",url:"/api/context/hooks?projectId=p&rootId=primary",headers});
      expect(project.statusCode).toBe(200);
      expect(project.json().items[0].id).toBe(hookPackageId(projectScope,definition.name));
      expect((await app.inject({method:"GET",url:"/api/context/hooks?projectId=p&rootId=unknown",headers})).statusCode).toBe(404);
      expect((await app.inject({method:"GET",url:"/api/context/hooks?root=/tmp",headers})).statusCode).toBe(400);
      const url = "/api/context/hooks/"+item.id+"/approve";
      const payload = {expectedRevision:listed.revision,expectedDigest:item.digest,backends:["codex"],confirm:true};
      expect((await app.inject({method:"POST",url,payload})).statusCode).toBe(403);
      const result = await app.inject({method:"POST",url,headers,payload});
      expect(result.statusCode).toBe(200);
      expect(result.json().items[0]).toMatchObject({approval:"approved",approvedBackends:["codex"],activationAvailable:false});
      fs.appendFileSync(path.join(dir,"check.mjs"),"// update");
      expect((await app.inject({method:"POST",url,headers,payload})).statusCode).toBe(409);
      expect((await app.inject({method:"GET",url:"/api/context/hooks",headers})).json().items[0].approval).toBe("source_changed");
      fs.rmSync(dir,{recursive:true,force:true});
      const revoked = await app.inject({method:"POST",url:"/api/context/hooks/"+item.id+"/revoke",headers,payload:{expectedRevision:result.json().revision,confirm:true}});
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json().revoked).toBe(true);
    } finally { await app.close(); }
  });
});
