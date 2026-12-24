import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { ChromeProfiles, debuggingPort, validateProfileId, verifyLoopbackListeners } from "../../scripts/cli/browser/chrome-profiles.mjs";

const fixtures: string[] = [];
function home() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-profiles-unit-"));
  fixtures.push(root);
  return root;
}
function profile(root: string, id: string, state: unknown = {version:1,runtime:null,leases:[]}) {
  const folder = path.join(root, "browser", "profiles", id);
  fs.mkdirSync(path.join(folder, "chrome"), { recursive:true, mode:0o700 });
  fs.writeFileSync(path.join(folder, "state.json"), JSON.stringify(state), {mode:0o600});
  return folder;
}
afterEach(() => {
  for (const root of fixtures.splice(0)) fs.rmSync(root, {recursive:true,force:true});
});

describe("Chrome profile boundary", () => {
  it("requires an explicit, case-unambiguous stable ID", () => {
    for (const id of ["work", "personal-2", "a"]) expect(validateProfileId(id)).toBe(id);
    for (const id of [undefined, "", "Work", "../work", "a/b", ".", "a--b", "a-", "-a", "a".repeat(49), "a b"]) {
      expect(() => validateProfileId(id)).toThrow(expect.objectContaining({code:"PROFILE_INVALID_ID"}));
    }
  });
  it("derives a reproducible non-zero debugging port from the generation", () => {
    for (const generation of ["00000000-0000-4000-8000-000000000000", "ffffffff-ffff-4fff-bfff-ffffffffffff", randomUUID()]) {
      const port = debuggingPort(generation);
      expect(port).toBe(debuggingPort(generation));
      expect(port).toBeGreaterThanOrEqual(20_000);
      expect(port).toBeLessThan(40_000);
    }
  });
  it("rejects wildcard, foreign PID and other-interface listeners", () => {
    expect(verifyLoopbackListeners("", 17, 54321)).toBe(false);
    expect(verifyLoopbackListeners("p17\nn127.0.0.1:54321\n",17,54321)).toBe(true);
    expect(verifyLoopbackListeners("p17\nn127.0.0.1:54321\nn[::1]:54321\n",17,54321)).toBe(true);
    for (const data of ["p18\nn127.0.0.1:54321", "p17\nn*:54321", "p17\nn192.168.1.5:54321", "p17\nn127.0.0.1:54321\np18\nn[::1]:54321", "p17\nn127.0.0.1:54322"]) {
      expect(() => verifyLoopbackListeners(data,17,54321)).toThrow(expect.objectContaining({code:"PROFILE_ENDPOINT_UNSAFE"}));
    }
  });
});

describe.skipIf(process.platform !== "darwin")("local profile state", () => {
  it("list and status do not create any runtime directory", async () => {
    const root = home(), manager = new ChromeProfiles(root);
    expect(await manager.list()).toEqual([]);
    expect(await manager.status("work")).toEqual({id:"work",status:"absent",activeSessions:0});
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("rejects new persistent legacy profiles at the manager boundary", async () => {
    const root = home(), manager = new ChromeProfiles(root);
    await expect(manager.login("other")).rejects.toMatchObject({code:"PROFILE_RETIRED"});
    await expect(manager.acquire("other","s1",{start:true})).rejects.toMatchObject({code:"PROFILE_RETIRED"});
    expect(await manager.list()).toEqual([]);
  });
  it("rejects symlink profile roots and metadata without following them", async () => {
    const root = home(), outside = home(), folder = profile(root, "work");
    fs.symlinkSync(outside,path.join(root,"browser","profiles","foreign"));
    fs.renameSync(path.join(folder,"state.json"),path.join(outside,"state.json"));
    fs.symlinkSync(path.join(outside,"state.json"),path.join(folder,"state.json"));
    const manager = new ChromeProfiles(root);
    expect(await manager.list()).toEqual([
      {id:"foreign",status:"error",activeSessions:0,code:"PROFILE_UNSAFE_PATH"},
      {id:"work",status:"error",activeSessions:0,code:"PROFILE_UNSAFE_PATH"}
    ]);
    await expect(manager.remove("foreign",true)).rejects.toMatchObject({code:"PROFILE_UNSAFE_PATH"});
    expect(fs.existsSync(path.join(outside,"state.json"))).toBe(true);
  });
  it("refuses insecure and malformed metadata and never imports a directory", async () => {
    const root = home();
    const folder = profile(root,"nexus",{version:999});
    const manager = new ChromeProfiles(root);
    expect(await manager.status("nexus")).toMatchObject({status:"error",code:"PROFILE_STATE_INVALID"});
    fs.chmodSync(path.join(folder,"state.json"),0o644);
    expect(await manager.status("nexus")).toMatchObject({status:"error",code:"PROFILE_UNSAFE_PATH"});
    fs.rmSync(path.join(folder,"state.json"));
    await expect(manager.login("nexus")).rejects.toMatchObject({code:"PROFILE_STATE_INVALID"});
  });
  it("treats an unrelated reused PID as stopped and never terminates it", async () => {
    const root = home();
    const generation = randomUUID();
    const folder = profile(root,"work",{version:1,runtime:{generation,mode:"automation",requestedAt:0,process:{pid:process.pid,start:"old-start"}},leases:[]});
    const manager = new ChromeProfiles(root);
    expect(await manager.status("work")).toMatchObject({status:"stopped"});
    await expect(manager.acquire("work","new")).rejects.toMatchObject({code:"PROFILE_SESSION_MISSING"});
    expect(await manager.stop("work")).toMatchObject({status:"stopped"});
    await expect(manager.remove("work",false)).rejects.toMatchObject({code:"PROFILE_CONFIRM_REQUIRED"});
    expect(fs.existsSync(folder)).toBe(true);
    expect(await manager.remove("work",true)).toMatchObject({status:"removed"});
    expect(fs.existsSync(folder)).toBe(false);
  });
  it("keeps stale-generation leases until their exact owner releases them", async () => {
    const root = home(), generation = randomUUID();
    const folder = profile(root,"nexus",{version:1,runtime:{generation,mode:"automation",requestedAt:0,process:{pid:process.pid,start:"old-start"}},leases:[{owner:"s1",generation}]});
    const manager = new ChromeProfiles(root);
    expect(await manager.status("nexus")).toMatchObject({status:"stopped",activeSessions:1});
    await expect(manager.acquire("nexus","s1",{start:true})).rejects.toMatchObject({code:"PROFILE_SESSION_LOST"});
    await expect(manager.acquire("nexus","s2",{start:true})).rejects.toMatchObject({code:"PROFILE_BUSY"});
    await expect(manager.stop("nexus")).rejects.toMatchObject({code:"PROFILE_BUSY"});
    await expect(manager.remove("nexus",true)).rejects.toMatchObject({code:"PROFILE_BUSY"});
    await expect(manager.release("nexus","s1",randomUUID())).rejects.toMatchObject({code:"PROFILE_SESSION_CHANGED"});
    expect(await manager.release("nexus","s2",generation)).toBe(false);
    expect(await manager.release("nexus","s1",generation)).toBe(true);
    expect(await manager.release("nexus","s1",generation)).toBe(false);
    expect(fs.existsSync(folder)).toBe(true);
  });
  it("CLI requires confirmation and reports only safe profile status", () => {
    const root = home();
    profile(root,"work");
    const tool = path.resolve("scripts/cli/browser/profile-tool.mjs");
    const run = (args: string[]) => spawnSync(process.execPath,[tool,...args],{
      env:{...process.env,NEXUS_HOME:root},encoding:"utf8",timeout:15_000
    });
    const list = run(["list"]);
    expect(list.status).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual({ok:true,command:"list",profiles:[{id:"work",status:"stopped",activeSessions:0}]});
    const status = run(["status"]);
    expect(JSON.parse(status.stdout)).toMatchObject({id:"nexus",status:"absent"});
    const retired = run(["login","other"]);
    expect(retired.status).toBe(1);
    expect(JSON.parse(retired.stderr)).toMatchObject({error:{code:"PROFILE_RETIRED"}});
    const remove = run(["remove","work"]);
    expect(remove.status).toBe(1);
    expect(JSON.parse(remove.stderr)).toMatchObject({ok:false,error:{code:"PROFILE_CONFIRM_REQUIRED"}});
    const traversal = run(["status","../work"]);
    expect(traversal.status).toBe(1);
    expect(JSON.parse(traversal.stderr)).toMatchObject({error:{code:"PROFILE_INVALID_ID"}});
  });
});
