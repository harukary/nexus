import { expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

it("writes the stable updater manifest for the exact versioned archive",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"nexus-release-manifest-"));
  try{
    const version="1.2.3";
    const archive=join(directory,"Nexus-Desktop-mac-arm64-"+version+".zip");
    const bytes=Buffer.from("harmless release fixture");
    await writeFile(archive,bytes);
    const script=resolve("scripts/write-release-manifest.mjs");
    execFileSync(process.execPath,[script,version,archive]);
    const manifest=JSON.parse(await readFile(join(directory,"Nexus-Desktop-darwin-arm64-releases.json"),"utf8"));
    expect(manifest.currentRelease).toBe(version);
    expect(manifest.releases).toEqual([{version,updateTo:{
      version,name:"Nexus Desktop "+version,pub_date:expect.any(String),notes:"",
      url:"https://github.com/harukary/nexus/releases/download/v1.2.3/Nexus-Desktop-mac-arm64-1.2.3.zip",
      sha256:createHash("sha256").update(bytes).digest("hex"),size:bytes.length
    }}]);
    expect(()=>execFileSync(process.execPath,[script,"1.2.4",archive],{stdio:"ignore"})).toThrow();
    expect(()=>execFileSync(process.execPath,[script,"1.2.3-beta",archive],{stdio:"ignore"})).toThrow();
  }finally{await rm(directory,{recursive:true,force:true});}
});
