import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { ChromeProfiles } from "../../scripts/cli/browser/chrome-profiles.mjs";

const enabled=process.platform==="darwin"&&process.env.NEXUS_REAL_BROWSER_SESSION_E2E==="1"&&fs.existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
const tool=path.resolve("bin/nexus");
type Reply={success:boolean;status?:string;error?:{code:string};data?:any};
describe.skipIf(!enabled)("Nexus agent-browser ownership live",()=>{
  it("isolates anonymous browsers and shared-profile tabs, submits concurrent forms and cleans up owned targets",async()=>{
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-browser-session-live-")));
    const manager=new ChromeProfiles(home);
    const scopes=["one","two","three","four"];
    const anonymous=["anon-one","anon-two"];
    const env:NodeJS.ProcessEnv={...process.env,NEXUS_HOME:home};
    for(const key of ["NEXUS_CONVERSATION_ID","NEXUS_WORKSPACE_ID","NEXUS_EXECUTION_ID","NEXUS_THREAD_ID","NEXUS_BACKEND_KIND","CODEX_THREAD_ID","OPENCODE_THREAD_ID","OPENCODE_SESSION_ID","CLAUDE_SESSION_ID"])delete env[key];
    let running=0,maxOverlap=0;
    const submissions:string[]=[];
    const server=createServer((req,res)=>{
      const url=new URL(req.url??"/","http://fixture");
      if(url.pathname==="/submit"){
        running++;maxOverlap=Math.max(maxOverlap,running);
        submissions.push(url.searchParams.get("owner")+":"+url.searchParams.get("value"));
        setTimeout(()=>{running--;res.end("done");},550);
        return;
      }
      const owner=url.searchParams.get("owner")??"anonymous";
      res.setHeader("Content-Type","text/html; charset=utf-8");
      res.end(`<!doctype html><title>Fixture</title><input id="field" aria-label="Field"><input id="password" type="password" value="synthetic-secret"><output id="result">ready</output><button id="submit">Apply</button><script>
        const owner=${JSON.stringify(owner)};
        document.querySelector("#submit").onclick=async()=>{const value=document.querySelector("#field").value;await fetch("/submit?owner="+encodeURIComponent(owner)+"&value="+encodeURIComponent(value));document.querySelector("#result").textContent=value;};
      </script>`);
    });
    await new Promise<void>((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
    const address=server.address();
    if(!address||typeof address==="string")throw Error("fixture listen");
    const url="http://127.0.0.1:"+address.port;
    const run=(scope:string,profile:string|null,args:string[],batch?:string[][])=>new Promise<Reply>((resolve,reject)=>{
      const child=execFile(tool,["browser","--scope",scope,...(profile?[]:["--anonymous","true"]),...args],
        {env,timeout:100_000,maxBuffer:512*1024},(error,stdout,stderr)=>{
          try{resolve(JSON.parse(stdout||stderr));}
          catch{reject(new Error("Browser CLI did not return a structured result",{cause:error?.code}));}
        });
      child.stdin?.on("error",()=>undefined);
      child.stdin?.end(batch?JSON.stringify(batch):undefined);
    });
    const good=async(scope:string,profile:string|null,args:string[],batch?:string[][])=>{
      const result=await run(scope,profile,args,batch);
      expect(result.success,JSON.stringify({args:args.slice(0,2),error:result.error})).toBe(true);
      return result;
    };
    try{
      await new Promise<void>((resolve,reject)=>execFile(process.execPath,[path.resolve("scripts/setup.mjs"),"--backend","codex"],{env,timeout:30000},error=>error?reject(error):resolve()));
      const a=await good(anonymous[0]!,null,["open",url]);
      const b=await good(anonymous[1]!,null,["open",url]);
      expect(a.data.targetId!==b.data.targetId).toBe(true);
      await good(anonymous[0]!,null,["fill","#field","anonymous-A"]);
      const untouched=await good(anonymous[1]!,null,["get","value","#field"]);
      expect(untouched.data.value).toBe("");
      expect((await run(anonymous[0]!,null,["get","value","#password"])).error?.code).toBe("BROWSER_SENSITIVE_VALUE");
      for(const name of anonymous)await good(name,null,["close"]);

      await manager.login("nexus");
      await manager.stop("nexus");
      const opened=await Promise.all(scopes.map(name=>good(name,"nexus",["open",url+"/?owner="+name])));
      const targets=opened.map(v=>v.data.targetId as string);
      expect(new Set(targets).size).toBe(4);
      const tabs=await Promise.all(scopes.map(name=>good(name,"nexus",["tab","list"])));
      expect(tabs.map(v=>v.data.tabs.map((t:{targetId:string})=>t.targetId))).toEqual(targets.map(t=>[t]));
      for(const args of [["tab",targets[1]!],["tab","close",targets[1]!],["tab","keep","throttled",targets[1]!]]){
        expect((await run(scopes[0]!,"nexus",args)).error?.code).toBe("BROWSER_TARGET_FOREIGN");
      }
      await Promise.all(scopes.map(async(name)=>{
        for(let round=1;round<=4;round++){
          const value=name+"-"+round;
          const result=await good(name,"nexus",["--confirm-action","true","batch"],[
            ["fill","#field",value],["click","#submit"],["wait","--text",value],["get","text","#result"]
          ]);
          expect(result.data.results.at(-1).data.text).toBe(value);
        }
      }));
      expect(submissions.sort()).toEqual(scopes.flatMap(name=>[1,2,3,4].map(round=>name+":"+name+"-"+round)).sort());
      expect(maxOverlap).toBeGreaterThanOrEqual(2);
      console.info("Concurrent Browser fixture:",JSON.stringify({submissions:submissions.length,maxOverlap,distinctTargets:targets.length}));
      await good("one","nexus",["tab","keep","throttled"]);
      const throttled=await good("one","nexus",["tab","list"]);
      expect(throttled.data.tabs[0].keep).toBe("throttled");
      await good("one","nexus",["get","title"]);
      const live=await good("one","nexus",["tab","list"]);
      expect(live.data.tabs[0].keep).toBe("live");
      const extra=await good("one","nexus",["tab","new",url]);
      expect(extra.data.targetId!==targets[0]).toBe(true);
      await good("one","nexus",["tab","close"]);
      expect((await run("one","nexus",["snapshot","-i"])).error?.code).toBe("tab_gone");
      await good("one","nexus",["tab",targets[0]!]);
      await good("one","nexus",["close"]);
      expect((await manager.status("nexus")).activeSessions).toBe(3);
      await good("two","nexus",["get","title"]);
      for(const name of scopes.slice(1))await good(name,"nexus",["close"]);
      expect(await manager.status("nexus")).toMatchObject({status:"stopped",activeSessions:0});
      await manager.stop("nexus");
      await manager.remove("nexus",true);
    }finally{
      let safe=true;
      for(const name of anonymous){try{const r=await run(name,null,["close"]);if(!r.success)safe=false;}catch{safe=false;}}
      for(const name of scopes){try{const r=await run(name,"nexus",["close"]);if(!r.success)safe=false;}catch{safe=false;}}
      try{const status=await manager.status("nexus");if(status.status!=="absent"){if(status.activeSessions||status.status==="error")safe=false;else{await manager.stop("nexus");await manager.remove("nexus",true);}}}catch{safe=false;}
      server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
      if(safe)fs.rmSync(home,{recursive:true});
      else console.warn("Fixture cleanup could not be confirmed; isolated data retained.");
    }
  },240_000);
});
