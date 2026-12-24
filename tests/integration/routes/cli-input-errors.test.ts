import {execFile} from "node:child_process";
import {createServer} from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import {expect,it} from "vitest";

const exec=promisify(execFile);

it("separates local CLI input failures, HTTP rejections, and uncertain transport delivery",async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-cli-input-"));
  let requests=0;
  const server=createServer((_req,res)=>{
    requests++;
    res.writeHead(409,{"content-type":"application/json"});
    res.end(JSON.stringify({error:"fixture_rejection"}));
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address();
  if(!address||typeof address==="string")throw Error("Expected TCP listener");
  const env={...process.env,NEXUS_HOME:home,NEXUS_CONTEXT_HOME:home,
    NEXUS_BASE_URL:"http://127.0.0.1:"+address.port,GATEWAY_AUTH_TOKEN:"fixture-token"};
  const invoke=async(tool:string,args:string[])=>{
    try{
      const output=await exec(process.execPath,[path.resolve("scripts/cli/ops",tool+"-tool.mjs"),...args],{env,timeout:20000});
      return {code:0,...output};
    }catch(error){
      const e=error as {code:number;stdout:string;stderr:string};
      return {code:e.code,stdout:e.stdout,stderr:e.stderr};
    }
  };
  const cases:Array<[string,string[]]>=[
    ["thread",["send","fixture","--input-json","{}"]],
    ["thread",["list","--limit","5","--limit","6"]],
    ["project",["list","--invalid","true"]],
    ["host",["power","--input-json","not-json"]],
    ["automation",["run","fixture"]],
    ["goal",["host","start"]],
    ["task",["run","--request-id","invalid","--","true"]],
    ["subagent",["receipt","fixture"]],
    ["context",["prompt","fixture"]],
    ["settings",["set","automation","--cron-tick-sec","60oops"]],
    ["provider",["install","--backend","codex"]]
  ];
  try{
    for(const [tool,args] of cases){
      const result=await invoke(tool,args);
      expect(result.code,tool+" "+result.stderr).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toBe("");
    }
    expect(requests).toBe(0);
    const rejected=await invoke("host",["status"]);
    expect(rejected.code).toBe(1);
    expect(JSON.parse(rejected.stderr)).toMatchObject({error:"http_error",status:409});
    expect(requests).toBe(1);
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    const unavailable=await invoke("host",["status"]);
    expect(unavailable.code).toBe(3);
    expect(JSON.parse(unavailable.stderr)).toMatchObject({error:"request_unavailable"});
    const unconfirmed=await invoke("host",["restart","--force","false"]);
    expect(unconfirmed.code).toBe(3);
    expect(JSON.parse(unconfirmed.stderr)).toMatchObject({error:"request_delivery_unconfirmed"});
  }finally{
    if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
    fs.rmSync(home,{recursive:true,force:true});
  }
},60000);
