import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import {describe,it,expect} from "vitest";

describe("Browser prerequisite from an installed release",()=>{
  function fixture(test:(f:{write:(rel:string,body:string)=>void;run:(entry:string,...args:string[])=>ReturnType<typeof runNode>;product:string;home:string})=>void){
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-browser-prereq-")));
    try{
      const product=path.join(root,"selected product"),foreign=path.join(root,"different checkout"),home=path.join(root,"explicit home");
      fs.mkdirSync(home);fs.mkdirSync(foreign);
      const write=(rel:string,body:string)=>{
        const file=path.join(product,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);
      };
      fs.writeFileSync(path.join(home,".env"),"# retained fixture\n");
      fs.writeFileSync(path.join(home,"config.jsonc"),'{"feature":false}');
      write("package.json",'{"type":"module"}');
      const raw=fs.readFileSync(new URL("../../scripts/check-browser-dependency.ts",import.meta.url),"utf8");
      const compiled=ts.transpileModule(raw,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
      write("dist/scripts/check-browser-dependency.js",compiled);
      write("dist/src/config/paths.js","export const resolvePathLike=x=>x; export const defaultNexusHome=()=>{throw Error('explicit home required')};");
      write("dist/src/config/product-config.js",[
        'import fs from "node:fs"; import path from "node:path";',
        "export const loadNexusConfig=({nexusHome})=>({config:JSON.parse(fs.readFileSync(path.join(nexusHome,'config.jsonc'),'utf8'))});",
        "export const resolveFeatureEnabled=(config,key)=>{if(key!=='browser')throw Error('wrong feature');return config.feature;};",
      ].join("\n"));
      write("scripts/setup.mjs",fs.readFileSync(new URL("../../scripts/setup.mjs",import.meta.url),"utf8"));
      test({write,run:(entry,...args)=>runNode(foreign,home,path.join(product,entry),args),product,home});
      expect(fs.readFileSync(path.join(home,".env"),"utf8")).toBe("# retained fixture\n");
      expect(fs.existsSync(path.join(home,".env.secret"))).toBe(false);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  }
  function runNode(cwd:string,home:string,entry:string,args:string[]){
    return spawnSync(process.execPath,[entry,...args],{
      cwd, env:{PATH:"/usr/bin:/bin",HOME:cwd,NEXUS_HOME:home},encoding:"utf8",timeout:5000,
    });
  }
  const executable="dist/scripts/check-browser-dependency.js";
  it("does not load the native selector for a disabled Browser",()=>fixture(({run,product})=>{
    const r=run(executable,product);expect(r.status,r.stderr).toBe(0);expect(r.stdout).toContain("feature disabled");
    expect(r.stderr).toBe("");
  }));
  it("does not use the current working directory or an unspecified root",()=>fixture(({run})=>{
    for(const args of [[],["."]]){const r=run(executable,...args);expect(r.status).not.toBe(0);expect(r.stderr).toContain("absolute product root");}
  }));
  it("uses the shipped MJS and selected root, retaining optional warning behavior",()=>fixture(({run,write,product,home})=>{
    fs.writeFileSync(path.join(home,"config.jsonc"),'{"feature":true}');
    write("scripts/cli/browser/agent-browser-runtime.mjs",
      "export const checkAgentBrowser=root=>({status:'unavailable',message:'synthetic dependency probe: '+root});");
    const r=run(executable,product);expect(r.status,r.stderr).toBe(0);expect(r.stderr).toContain("synthetic dependency probe: "+product);
  }));
  it("keeps pre-dependency source setup and an old package layout with compiled helpers working",()=>fixture(({run,write,home})=>{
    const checkout=run("scripts/setup.mjs");expect(checkout.status,checkout.stderr).toBe(0);
    expect(checkout.stdout).not.toContain("Browser dependency:");
    // Same helper inventory as both inspected historical archives; not a
    // real installation. Existing synthetic configuration must not be touched.
    write("runtime-package.json",'{"format":1,"revision":"fixture"}');
    write("dist/scripts/config-cli.js","// existing historical helper");
    const oldLayout=run("scripts/setup.mjs");expect(oldLayout.status,oldLayout.stderr).toBe(0);
    expect(oldLayout.stdout).toContain("Browser dependency: skipped");
    expect(fs.readFileSync(path.join(home,"config.jsonc"),"utf8")).toBe('{"feature":false}');
  }));
});
