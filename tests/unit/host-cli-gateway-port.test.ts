import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {describe,expect,it} from "vitest";

function withFixture(test:(f:{product:string;home:string;calls:()=>string[];run:(extra?:Record<string,string>)=>number;write:(file:string,body:string)=>void})=>void){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-cli-readonly-port-")));
  try{
    const product=path.join(root,"selected release"),home=path.join(root,"fixture home"),other=path.join(root,"other checkout"),bin=path.join(root,"safe commands");
    const log=path.join(root,"fake calls");
    for(const dir of [product,home,other,bin])fs.mkdirSync(dir);
    for(const file of ["bin/nexusctl","scripts/lib/nexus-cli.sh","scripts/lib/bitwarden-secrets.sh","scripts/lib/launchd-common.sh"]){
      const target=path.join(product,file);fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.copyFileSync(new URL("../../"+file,import.meta.url),target);
    }
    const write=(file:string,body:string)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);};
    write(path.join(home,"config.jsonc"),'{"server":{"port":19081}}');
    write(path.join(home,".env"),"NEXUS_HOME='"+other+"'\n");
    write(path.join(other,"config.jsonc"),'{"server":{"port":1}}');
    const shim=(name:string,body:string)=>fs.writeFileSync(path.join(bin,name),"#!/bin/sh\n"+body,{mode:0o700});
    shim("pnpm",'printf "%s\\n" "$PWD" "$NEXUS_HOME" "$@" >> "$NEXUS_TEST_CALLS"; printf "19082\\n"');
    shim("launchctl",'[ "$#" = 2 ] && [ "$1" = getenv ] && [ "$2" = GATEWAY_PORT ] || exit 98; printf "fake-launchctl\\n" >> "$NEXUS_TEST_CALLS"; printf "%s\\n" "$NEXUS_TEST_LAUNCHD"');
    for(const tool of ["bws","curl","osascript","pmset"])shim(tool,'printf "unexpected '+tool+'\\n" >> "$NEXUS_TEST_CALLS"; exit 99');
    const readCalls=()=>fs.existsSync(log)?fs.readFileSync(log,"utf8").trimEnd().split("\n"):[];
    const run=(extra:Record<string,string>={})=>{
      const r=spawnSync("/bin/bash",[path.join(product,"bin/nexusctl"),"paths"],{
        cwd:other, env:{HOME:other,NEXUS_HOME:home,NEXUS_TEST_CALLS:log,PATH:bin+path.delimiter+path.dirname(process.execPath)+":/usr/bin:/bin",...extra},encoding:"utf8",timeout:5000,
      });
      expect(r.status,r.stderr).toBe(0);
      const out=JSON.parse(r.stdout);expect(out.nexusHome).toBe(home);expect(out.repoDir).toBe(product);
      return out.gatewayPort as number;
    };
    test({product,home,calls:readCalls,run,write});
  } finally {fs.rmSync(root,{recursive:true,force:true});}
}

describe("read-only CLI gateway port lookup",()=>{
  it("uses the existing compiled helper in a historical package layout, with its exact home, root and arguments",()=>withFixture(({product,home,calls,run,write})=>{
    write(path.join(product,"runtime-package.json"),'{"format":1}');
    write(path.join(product,"scripts/config-cli.ts"),"// not executable by this layout");
    write(path.join(product,"dist/scripts/config-cli.js"),[
      'import fs from "node:fs"; import path from "node:path";',
      "const args=process.argv.slice(2);",
      "fs.appendFileSync(process.env.NEXUS_TEST_CALLS,JSON.stringify([process.cwd(),process.env.NEXUS_HOME,...args])+'\\n');",
      "console.log(JSON.parse(fs.readFileSync(path.join(process.env.NEXUS_HOME,'config.jsonc'),'utf8')).server.port);",
    ].join("\n"));
    expect(run({GATEWAY_PORT:"19999"})).toBe(19081);
    expect(calls()).toEqual([JSON.stringify([product,home,"get","server.port"])]);
    expect(fs.readFileSync(path.join(home,"config.jsonc"),"utf8")).toBe('{"server":{"port":19081}}');
  }));
  it("still uses the source checkout TSX command even if an ordinary development build exists",()=>withFixture(({product,home,calls,run,write})=>{
    write(path.join(product,"scripts/config-cli.ts"),"// mock source");
    write(path.join(product,"dist/scripts/config-cli.js"),"throw Error('must remain checkout routing');");
    expect(run({GATEWAY_PORT:"19999"})).toBe(19082);
    expect(calls()).toEqual([product,home,"exec","tsx","scripts/config-cli.ts","get","server.port"]);
  }));
  it("does not fall back to raw TS inside a package whose compiled helper is absent",()=>withFixture(({product,calls,run,write})=>{
    write(path.join(product,"runtime-package.json"),'{"format":1}');
    write(path.join(product,"scripts/config-cli.ts"),"// mock legacy raw source");
    expect(run({GATEWAY_PORT:"19998"})).toBe(19998);expect(calls()).toEqual([]);
  }));
  it("retains normal range checks and fallbacks on invalid compiled output",()=>withFixture(({product,calls,run,write})=>{
    write(path.join(product,"runtime-package.json"),'{"format":1}');
    write(path.join(product,"dist/scripts/config-cli.js"),"console.log(65536);");
    expect(run({GATEWAY_PORT:"19997",NEXUS_TEST_LAUNCHD:"19995"})).toBe(19997);expect(calls()).toEqual([]);
    expect(run({GATEWAY_PORT:"99999",NEXUS_TEST_LAUNCHD:"19995"})).toBe(19995);expect(calls()).toEqual(["fake-launchctl"]);
  }));
});
