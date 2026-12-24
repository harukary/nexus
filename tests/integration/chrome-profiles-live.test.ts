import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ChromeProfiles, type ProfileLease } from "../../scripts/cli/browser/chrome-profiles.mjs";
import { agentBrowserEnvironment, resolveAgentBrowser } from "../../scripts/cli/browser/agent-browser-runtime.mjs";

const exec = promisify(execFile);
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const enabled = process.platform === "darwin" && process.env.NEXUS_REAL_BROWSER_PROFILE_E2E === "1" && fs.existsSync(chrome);
const cookie = "nexus_profile_fixture=present";

describe.skipIf(!enabled)("managed Chrome profile live fixture", () => {
  it("keeps native login data, serializes first attach, rejects extra profiles and stops on final release", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-profile-live-")));
    const manager = new ChromeProfiles(home);
    const config = path.join(home,"agent-browser.json");
    fs.writeFileSync(config,"{}",{mode:0o600});
    const executable = await resolveAgentBrowser();
    const namespace = "nx" + randomUUID().replaceAll("-","").slice(0,12);
    const active = new Map<string,{profile:string;lease:ProfileLease;attached:boolean}>();
    const ids = ["nexus"];
    const seen = new Map<string,boolean>();
    const server = createServer((req,res) => {
      const pathname = req.url ?? "/";
      if (pathname === "/set") {
        res.setHeader("Set-Cookie",cookie+"; Max-Age=3600; HttpOnly; Path=/; SameSite=Lax");
      }
      seen.set(pathname,req.headers.cookie?.split(/;\s*/).includes(cookie) ?? false);
      res.setHeader("Content-Type","text/html; charset=utf-8");
      res.end("<title>Profile fixture</title>Fixture");
    });
    await new Promise<void>((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture could not listen");
    const url = "http://127.0.0.1:"+address.port;
    const profileDir = (id: string) => path.join(home,"browser","profiles",id);
    const state = (id: string) => JSON.parse(fs.readFileSync(path.join(profileDir(id),"state.json"),"utf8"));
    const observe = async (predicate:()=>boolean) => {
      for(let attempt=0;attempt<60&&!predicate();attempt++) await sleep(100);
      expect(predicate()).toBe(true);
    };
    const cliEnv = {...process.env,NEXUS_HOME:home};
    const profileCli = async (...args: string[]) => JSON.parse((await exec(path.resolve("bin/nexusctl"),["browser",...args],{
      env:cliEnv,timeout:35_000,maxBuffer:64*1024
    })).stdout);
    const childAcquire = async (id:string,owner:string) => {
      const entry = pathToFileURL(path.resolve("scripts/cli/browser/chrome-profiles.mjs")).href;
      const script = "import {ChromeProfiles} from "+JSON.stringify(entry)+"; const m=new ChromeProfiles(process.argv[1]); const a=await m.acquire(process.argv[2],process.argv[3],{start:true}); console.log(JSON.stringify(a));";
      const lease:ProfileLease = JSON.parse((await exec(process.execPath,["--input-type=module","-e",script,home,id,owner],{timeout:40_000,maxBuffer:4096})).stdout);
      active.set(owner,{profile:id,lease,attached:false});
      return lease;
    };
    const browser = async (owner:string,args:string[],attach=false) => {
      const entry = active.get(owner);
      if(!entry) throw new Error("Missing fixture lease");
      if(attach) entry.attached=true;
      const result = await exec(executable,["--config",config,"--namespace",namespace,"--session",owner,"--json",
        ...(attach?["--cdp",String(entry.lease.port),"--pin-tab"]:[]),...args],{
        env:agentBrowserEnvironment(),timeout:20_000,maxBuffer:128*1024
      });
      const reply = JSON.parse(result.stdout);
      expect(reply.success).toBe(true);
    };
    const release = async (owner:string) => {
      const entry = active.get(owner);
      if(!entry)return;
      if(entry.attached)await browser(owner,["close"]);
      await manager.release(entry.profile,owner,entry.lease.generation);
      active.delete(owner);
    };
    try {
      await exec(process.execPath,[path.resolve("scripts/setup.mjs"),"--backend","codex"],{env:cliEnv,timeout:30_000});
      expect(await profileCli("list")).toMatchObject({profiles:[]});
      expect(await profileCli("login","nexus")).toMatchObject({status:"running",activeSessions:0});
      const loginIdentity=state("nexus").runtime.process;
      expect(await manager.login("nexus")).toMatchObject({status:"running"});
      expect(state("nexus").runtime.process).toEqual(loginIdentity);

      // A second Chrome invocation hands the synthetic URL to the existing
      // window through Chrome's own singleton mechanism, like manual sign-in.
      await exec(chrome,["--user-data-dir="+path.join(profileDir("nexus"),"chrome"),"--profile-directory=Default",
        "--no-first-run","--no-default-browser-check",url+"/set"],{timeout:15_000,maxBuffer:4096});
      await observe(()=>seen.has("/set"));
      expect(await profileCli("stop","nexus")).toMatchObject({status:"stopped"});

      // Distinct processes compete for first start under the per-profile OS lock.
      const results=await Promise.allSettled([childAcquire("nexus","s1"),childAcquire("nexus","s2")]);
      if(results.some(r=>r.status==="rejected"))throw new Error("Concurrent profile acquisition did not complete");
      const a=active.get("s1")!.lease,b=active.get("s2")!.lease;
      expect(a.port===b.port&&a.generation===b.generation).toBe(true);
      const restartedManager=new ChromeProfiles(home);
      expect(await restartedManager.status("nexus")).toMatchObject({status:"running",activeSessions:2});
      await expect(restartedManager.stop("nexus")).rejects.toMatchObject({code:"PROFILE_BUSY"});
      expect(await restartedManager.login("nexus")).toMatchObject({status:"running",activeSessions:2});
      await expect(restartedManager.remove("nexus",true)).rejects.toMatchObject({code:"PROFILE_BUSY"});
      await expect(restartedManager.release("nexus","s1",randomUUID())).rejects.toMatchObject({code:"PROFILE_SESSION_CHANGED"});
      expect((await restartedManager.acquire("nexus","s1")).generation===a.generation).toBe(true);

      await browser("s1",["open",url+"/check-first"],true);
      await observe(()=>seen.has("/check-first"));
      expect(seen.get("/check-first")).toBe(true);
      await release("s1");
      expect(await manager.status("nexus")).toMatchObject({status:"running",activeSessions:1});

      await expect(manager.login("other")).rejects.toMatchObject({code:"PROFILE_RETIRED"});
      await expect(manager.acquire("other","s3",{start:true})).rejects.toMatchObject({code:"PROFILE_RETIRED"});
      expect((await manager.list()).map(p=>p.id)).toEqual(["nexus"]);
      await release("s2");
      expect(await manager.status("nexus")).toMatchObject({status:"stopped",activeSessions:0});

      // Sign-in starts Chrome again; after stop, automation uses a new generation.
      expect(await manager.login("nexus")).toMatchObject({status:"running"});
      expect(await manager.stop("nexus")).toMatchObject({status:"stopped"});
      const second=await childAcquire("nexus","s4");
      expect(second.generation!==a.generation).toBe(true);
      await browser("s4",["open",url+"/check-restarted"],true);
      await observe(()=>seen.has("/check-restarted"));
      expect(seen.get("/check-restarted")).toBe(true);

      // Simulate a wrong recorded start identity while the fixture process is
      // alive. The manager must not terminate it or attach to it.
      const file=path.join(profileDir("nexus"),"state.json");
      const original=fs.readFileSync(file,"utf8");
      const wrong=JSON.parse(original);
      wrong.runtime.process.start="not-the-current-start";
      fs.writeFileSync(file,JSON.stringify(wrong));
      try {
        expect(await manager.status("nexus")).toMatchObject({status:"error",code:"PROFILE_CONFLICT"});
        await expect(manager.release("nexus","s4",second.generation)).rejects.toMatchObject({code:"PROFILE_CONFLICT"});
      } finally {fs.writeFileSync(file,original);}
      expect(await manager.status("nexus")).toMatchObject({status:"running",activeSessions:1});
      await release("s4");
      expect(await manager.status("nexus")).toMatchObject({status:"stopped",activeSessions:0});
      expect(await profileCli("remove","nexus","--confirm")).toMatchObject({status:"removed"});
      expect(await manager.list()).toEqual([]);
    } finally {
      // Only close these fixture sessions and positively owned fixture profiles.
      // If cleanup cannot be verified, preserve the fixture instead of deleting
      // a live Chrome user-data directory.
      for(const owner of [...active.keys()])await release(owner).catch(()=>undefined);
      let safe=true;
      for(const id of ids){
        try {
          const status=await manager.status(id);
          if(status.status==="absent")continue;
          if(status.activeSessions||status.status==="error"){safe=false;continue;}
          if(status.status!=="stopped")await manager.stop(id);
          await manager.remove(id,true);
        }catch{safe=false;}
      }
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      if(safe)fs.rmSync(home,{recursive:true});
      else throw new Error("Managed Chrome fixture cleanup remains unconfirmed");
    }
  },150_000);
});
