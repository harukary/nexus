import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile,execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { describe,expect,it } from "vitest";
import { ChromeProfiles } from "../../scripts/cli/browser/chrome-profiles.mjs";
import { resolveAgentBrowser } from "../../scripts/cli/browser/agent-browser-runtime.mjs";

const exec=promisify(execFile);
const enabled=process.platform==="darwin"&&process.env.NEXUS_REAL_BROWSER_FILE_E2E==="1"&&fs.existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
const tool=path.resolve("bin/nexus");
const setup=path.resolve("scripts/setup.mjs");
type Reply={success:boolean;status?:string;session?:string;error?:{code:string;message:string};data?:any};

async function fixture(){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-browser-files-live-")));
  const home=path.join(root,"home"),work=path.join(root,"nexus");
  fs.mkdirSync(home,{mode:0o700});fs.mkdirSync(work,{mode:0o700});
  const env:NodeJS.ProcessEnv={...process.env,NEXUS_HOME:home};
  for(const k of ["NEXUS_CONVERSATION_ID","NEXUS_WORKSPACE_ID","NEXUS_EXECUTION_ID","NEXUS_THREAD_ID","NEXUS_BACKEND_KIND","CODEX_THREAD_ID","OPENCODE_THREAD_ID","OPENCODE_SESSION_ID","CLAUDE_SESSION_ID"])delete env[k];
  await exec(process.execPath,[setup,"--backend","codex"],{env,timeout:30000});
  const manager=new ChromeProfiles(home),sessions=new Map<string,string|null>();
  const received:string[]=[];
  const server=createServer((req,res)=>{
    received.push(req.url??"/");
    if(req.url?.startsWith("/popup")){
      res.setHeader("Content-Type","text/html; charset=utf-8");
      res.end('<!doctype html><title>Popup</title><button id="apply" onclick="fetch(\'/popup-write\')">Apply</button>');
      return;
    }
    if(req.url==="/download"){
      res.setHeader("Content-Disposition","attachment; filename=fixture.txt");
      res.setHeader("Content-Type","application/octet-stream");
      res.end("download fixture");
      return;
    }
    res.setHeader("Content-Type","text/html; charset=utf-8");
    res.end(`<!doctype html><title>Fixture</title><input type="file" id="file" multiple><output id="count">0</output><a id="download" href="/download" download>Download</a><a id="popup" href="/popup" target="_blank">Open popup</a><button id="apply" onclick="fetch('/main-write')">Apply</button>
      <script>document.querySelector("#file").onchange=async e=>{
        const files=Array.from(e.target.files);
        const contents=await Promise.all(files.map(f=>f.text()));
        document.querySelector("#count").textContent=files.length+":"+(contents.every(x=>x==="upload fixture")?"verified":"unexpected");
      }</script>`);
  });
  await new Promise<void>((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  const address=server.address();
  if(!address||typeof address==="string")throw Error("fixture listen");
  const url="http://127.0.0.1:"+address.port;
  function invoke(name:string,profile:string|null,args:string[],batch?:string[][]):Promise<Reply>{
    sessions.set(name,profile);
    return new Promise((resolve,reject)=>{
      const child=execFile(tool,["browser","--scope",name,...(profile?[]:["--anonymous","true"]),...args],
        {env,cwd:work,timeout:100000,maxBuffer:512*1024},(error,stdout,stderr)=>{
          try{resolve(JSON.parse(stdout||stderr));}
          catch{reject(new Error("No structured CLI response",{cause:error?.code}));}
        });
      child.stdin?.on("error",()=>undefined);
      child.stdin?.end(batch?JSON.stringify(batch):undefined);
    });
  }
  const run=(name:string,profile:string|null,...args:string[])=>invoke(name,profile,args);
  const batch=(name:string,profile:string|null,steps:string[][])=>invoke(name,profile,["--confirm-action","true","batch"],steps);
  const good=async(name:string,profile:string|null,...args:string[])=>{
    const r=await run(name,profile,...args);
    expect(r.success,JSON.stringify({command:args[0],error:r.error})).toBe(true);
    return r;
  };
  const state=(session:string)=>JSON.parse(fs.readFileSync(path.join(home,"browser","sessions",session,"state.json"),"utf8"));
  async function cleanup(){
    let safe=true;
    for(const [name,profile] of sessions){
      try{if(!(await run(name,profile,"close")).success)safe=false;}catch{safe=false;}
    }
    for(const p of await manager.list()){
      try{if(p.activeSessions||p.status==="error")safe=false;else{await manager.stop(p.id);await manager.remove(p.id,true);}}catch{safe=false;}
    }
    server.closeAllConnections();
    await new Promise<void>(r=>server.close(()=>r()));
    if(safe)fs.rmSync(root,{recursive:true});
    else console.warn("Isolated browser fixture retained: cleanup unconfirmed");
  }
  return {root,home,work,env,manager,received,url,run,good,state,batch,cleanup};
}
function identity(pid:number,field:string){
  try{return execFileSync("/bin/ps",["-ww","-p",String(pid),"-o",field+"="],{env:{LC_ALL:"C",TZ:"UTC"},encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).trim();}
  catch{return "";}
}
async function waitFor(check:()=>boolean|Promise<boolean>){
  for(let i=0;i<40;i++){if(await check())return;await sleep(150);}
  throw Error("Fixture condition not reached");
}
describe.skipIf(!enabled)("Browser files and explicit crash recovery live",()=>{
  it("verifies upload bytes through the page, anonymous download and screenshot, and enforces an anonymous domain policy",async()=>{
    const f=await fixture();
    try{
      fs.writeFileSync(path.join(f.work,"fixture.txt"),"upload fixture",{mode:0o600});
      fs.writeFileSync(path.join(f.work,"service-account.json"),"upload fixture",{mode:0o600});
      const exact="/?sig=a%2Bb&next=%2Ffoo";
      const opened=await f.good("files",null,"--allowed-domains","127.0.0.1","open",f.url+exact);
      expect(f.received.includes(exact)).toBe(true);
      expect(opened.data.url).not.toContain("sig=");
      expect((await f.run("files",null,"--confirm-action","true","upload","#file","service-account.json")).error?.code).toBe("SENSITIVE_UPLOAD_BLOCKED");
      const upload=await f.good("files",null,"--confirm-action","true","upload","#file","fixture.txt");
      expect(upload.data).toEqual({applied:true,fileCount:1,bytes:14});
      await f.good("files",null,"wait","--text","1:verified");
      const explicit=await f.good("files",null,"--confirm-action","true","--allow-sensitive-file","true","upload","#file","fixture.txt","service-account.json");
      expect(explicit.data.fileCount).toBe(2);
      await f.good("files",null,"wait","--text","2:verified");
      const image=await f.good("files",null,"screenshot","evidence.png");
      expect(fs.readFileSync(image.data.path).subarray(0,8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(fs.statSync(image.data.path).mode&0o777).toBe(0o600);
      expect((await f.run("files",null,"screenshot","evidence.png")).error?.code).toBe("BROWSER_ARTIFACT_EXISTS");
      const saved=await f.good("files",null,"--confirm-action","true","download","#download","report.txt");
      expect(fs.readFileSync(saved.data.path,"utf8")).toBe("download fixture");
      expect(fs.statSync(saved.data.path).mode&0o777).toBe(0o600);
      const denied="/forbidden-fixture";
      await f.run("files",null,"open",f.url.replace("127.0.0.1","localhost")+denied);
      expect(f.received.includes(denied)).toBe(false);
      expect((await f.run("other",null,"open",f.url)).success).toBe(true);
      expect((await f.run("other",null,"--confirm-action","true","upload","#file",saved.data.path)).error?.code).toBe("BROWSER_FILE_SCOPE");
    }finally{await f.cleanup();}
  },180000);

  it("keeps popup targets outside the explicit ownership set and never switches a shared session implicitly",async()=>{
    const f=await fixture();
    try{
      await f.manager.login("nexus");await f.manager.stop("nexus");
      const parent=await f.good("popup-owner","nexus","open",f.url);
      const peer=await f.good("popup-peer","nexus","open",f.url);
      await f.good("popup-owner","nexus","--confirm-action","true","click","#popup");
      await waitFor(()=>f.received.includes("/popup"));
      const list=(await f.good("popup-owner","nexus","tab","list")).data.tabs;
      expect(list.map((t:{targetId:string})=>t.targetId)).toEqual([parent.data.targetId]);
      expect((await f.good("popup-owner","nexus","get","title")).data.title).toBe("Fixture");
      await f.good("popup-owner","nexus","--confirm-action","true","click","#apply");
      await waitFor(()=>f.received.includes("/main-write"));
      expect(f.received.includes("/popup-write")).toBe(false);
      expect((await f.good("popup-peer","nexus","get","title")).data.title).toBe("Fixture");
      expect((await f.good("popup-peer","nexus","tab","list")).data.tabs.map((t:{targetId:string})=>t.targetId)).toEqual([peer.data.targetId]);
      await f.good("popup-owner","nexus","close");
      expect((await f.manager.status("nexus")).activeSessions).toBe(1);
      expect((await f.good("popup-peer","nexus","get","title")).data.title).toBe("Fixture");

      // Anonymous browsers are isolated too. Check actual routing after a page-created popup.
      const anon=await f.good("popup-anon",null,"open",f.url);
      const assertRecovery=async()=>{
        expect((await f.good("popup-anon",null,"status")).status).toBe("uncertain");
        expect((await f.run("popup-anon",null,"get","title")).error?.code).toBe("BROWSER_OUTCOME_UNCERTAIN");
        const recovered=await f.good("popup-anon",null,"recover");
        expect(recovered.data).toMatchObject({selectionRequired:true,outcome:"previous_action_not_replayed"});
        expect(recovered.data.tabs.map((t:{targetId:string})=>t.targetId)).toEqual([anon.data.targetId]);
        expect((await f.run("popup-anon",null,"get","title")).error?.code).toBe("tab_gone");
        await f.good("popup-anon",null,"tab",anon.data.targetId);
        expect((await f.good("popup-anon",null,"get","title")).data.title).toBe("Fixture");
      };
      const click=await f.run("popup-anon",null,"--confirm-action","true","click","#popup");
      if(!click.success){
        expect(click.error?.code).toBe("BROWSER_TARGET_UNVERIFIED");
        await assertRecovery();
      }else{
        expect((await f.good("popup-anon",null,"get","title")).data.title).toBe("Fixture");
      }
      const writes=f.received.filter(url=>url==="/main-write").length;
      const batch=await f.batch("popup-anon",null,[["click","#popup"],["click","#apply"]]);
      expect(f.received.includes("/popup-write")).toBe(false);
      if(!batch.success){
        expect(batch.error?.code).toBe("BROWSER_TARGET_UNVERIFIED");
        expect(f.received.filter(url=>url==="/main-write")).toHaveLength(writes);
        await assertRecovery();
      }else{
        await waitFor(()=>f.received.filter(url=>url==="/main-write").length===writes+1);
      }
      const explicit=await f.good("popup-anon",null,"tab","new",f.url+"/popup");
      expect(explicit.data.targetId).not.toBe(anon.data.targetId);
      expect((await f.good("popup-anon",null,"get","title")).data.title).toBe("Popup");
      expect((await f.good("popup-anon",null,"tab","list")).data.tabs.map((t:{targetId:string})=>t.targetId).sort()).toEqual([anon.data.targetId,explicit.data.targetId].sort());
      await f.good("popup-anon",null,"close");
    }finally{await f.cleanup();}
  },180000);

  it("reconciles known owned targets after a daemon crash, and a stopped Chrome generation without replay",async()=>{
    const f=await fixture();
    try{
      await f.manager.login("nexus");await f.manager.stop("nexus");
      const first=await f.good("crash","nexus","open",f.url);
      const other=await f.good("peer","nexus","open",f.url);
      const state=f.state(first.session!);
      const executable=fs.realpathSync(await resolveAgentBrowser());
      // Kill only this test's exact daemon, never a shared host process.
      expect(identity(state.daemonPid,"lstart")).toBe(state.daemonStart);
      expect(fs.realpathSync(identity(state.daemonPid,"comm"))).toBe(executable);
      process.kill(state.daemonPid,"SIGKILL");
      await waitFor(()=>!identity(state.daemonPid,"lstart"));
      expect((await f.good("crash","nexus","status")).status).toBe("lost");
      expect((await f.run("crash","nexus","get","title")).error?.code).toBe("BROWSER_SESSION_LOST");
      expect((await f.good("crash","nexus","close")).status).toBe("closed");
      expect((await f.manager.status("nexus")).activeSessions).toBe(1);
      expect((await f.good("peer","nexus","tab","list")).data.tabs.map((t:{targetId:string})=>t.targetId)).toEqual([other.data.targetId]);
      const reopened=await f.good("crash","nexus","open",f.url);
      expect(reopened.data.targetId).not.toBe(first.data.targetId);
      expect(reopened.session).toBe(first.session);
      expect(f.state(reopened.session!).daemonSession).not.toBe(state.daemonSession);

      // Abruptly stop only the synthetic managed Chrome process.
      const profileDir=path.join(f.home,"browser","profiles","nexus");
      const runtime=JSON.parse(fs.readFileSync(path.join(profileDir,"state.json"),"utf8")).runtime;
      expect(identity(runtime.process.pid,"lstart")).toBe(runtime.process.start);
      expect(identity(runtime.process.pid,"command")).toContain("--nexus-browser-generation="+runtime.generation);
      expect(identity(runtime.process.pid,"command")).toContain("--user-data-dir="+path.join(profileDir,"chrome"));
      process.kill(runtime.process.pid,"SIGKILL");
      await waitFor(async()=>(await f.manager.status("nexus")).status==="stopped");
      expect((await f.good("crash","nexus","status")).status).toBe("lost");
      await f.good("crash","nexus","close");await f.good("peer","nexus","close");
      expect((await f.manager.status("nexus")).activeSessions).toBe(0);
      await f.good("crash","nexus","open",f.url);
      expect(f.state(first.session!).generation).not.toBe(runtime.generation);
    }finally{await f.cleanup();}
  },200000);
});
