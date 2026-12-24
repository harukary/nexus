import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {expect,it} from "vitest";
import {acquireHookLock} from "../../src/context/hook-lock.js";

it("keeps exclusive ownership and releases a lock after a killed publisher",async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-hook-lock-"));
  const file=path.join(root,"lock.sqlite");
  const release=acquireHookLock(root,file);
  try{expect(()=>acquireHookLock(root,file)).toThrow(/database is locked/);}
  finally{release();}
  const child=spawn(process.execPath,["--input-type=module","-e",
    "import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE');console.log('ready');setInterval(()=>{},1000)",file],
    {stdio:["ignore","pipe","ignore"]});
  const exit=once(child,"exit");
  try{
    await Promise.race([once(child.stdout!,"data"),exit.then(()=>{throw Error("fixture process exited");})]);
    expect(()=>acquireHookLock(root,file)).toThrow(/database is locked/);
    child.kill("SIGKILL");await exit;
    const recovered=acquireHookLock(root,file);
    recovered();
  }finally{
    if(child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await exit;}
    fs.rmSync(root,{recursive:true,force:true});
  }
});
