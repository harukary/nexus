import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {describe,it,expect} from "vitest";

const repoRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../..");
const releaseScript=pathToFileURL(path.join(repoRoot,"scripts/runtime-release.mjs")).href;
const installScript=path.join(repoRoot,"scripts/install-cli.sh");
describe("isolated runtime releases",()=>{
  it("prepares separate trees, migrates owned wrappers, activates only the expected verified release",()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-release-")));
    try{
      const source=path.join(root,"source"),home=path.join(root,"home"),tools=path.join(root,"tools");
      fs.mkdirSync(source);fs.mkdirSync(path.join(home,"bin"),{recursive:true});fs.mkdirSync(tools);
      const git=(...args:string[])=>execFileSync("git",["-C",source,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid",...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
      git("init","-b","main");git("remote","add","origin",source);
      fs.mkdirSync(path.join(source,"bin"));fs.mkdirSync(path.join(source,"scripts"));
      for(const file of ["bin/nexus","bin/nexusctl","scripts/run-gateway-launchd.sh"]){
        fs.writeFileSync(path.join(source,file),'#!/bin/bash\ncat "$(dirname "$0")/../value"\n',{mode:0o755});
      }
      fs.copyFileSync(installScript,path.join(source,"scripts/install-cli.sh"));
      fs.writeFileSync(path.join(source,".gitignore"),"dist/\n");
      fs.writeFileSync(path.join(source,"value"),"first\n");
      git("add",".");git("commit","-m","first");
      const first=git("rev-parse","HEAD");
      fs.writeFileSync(path.join(tools,"pnpm"),'#!/bin/bash\nset -e\nif [[ "$1" == build ]]; then\n  mkdir -p dist\n  printf \'{"revision":"%s"}\\n\' "$(git rev-parse HEAD)" > dist/runtime-build.json\nfi\n',{mode:0o755});
      const env={...process.env,HOME:root,PATH:tools+":"+process.env.PATH};
      const call=(code:string,...args:string[])=>execFileSync(process.execPath,["--input-type=module","-e",'import {prepare,activate,preflight,beginStartup,confirmStartup} from '+JSON.stringify(releaseScript)+'; '+code,...args],{encoding:"utf8",env,stdio:["ignore","pipe","pipe"]}).trim();
      const prep=(rev:string)=>call('console.log(prepare(process.argv[1],process.argv[2],"local",process.argv[3]))',home,rev,source);
      const select=(dir:string,rev:string,expected:string)=>call('activate(...process.argv.slice(1))',home,dir,rev,expected);
      const active=path.join(home,"runtime/current"),journal=path.join(home,"runtime/handoff.json");
      const read=()=>JSON.parse(fs.readFileSync(journal,"utf8"));
      const ready=(dir:string)=>{
        call('preflight(process.argv[1],process.argv[2],process.pid); const op=beginStartup(process.argv[1],process.argv[2],process.pid,process.pid); confirmStartup(process.argv[1],process.argv[2],process.pid,op.operationId)',home,dir);
        expect(read().phase).toBe("ready");
      };
      const check=()=>execFileSync(process.execPath,[path.join(repoRoot,"scripts/runtime-release.mjs"),"check-activation",home],{env,stdio:["ignore","pipe","pipe"]});
      expect(check).not.toThrow(); // A fresh installation has nothing to resolve.
      const firstRoot=prep(first);
      expect(fs.existsSync(active)).toBe(false);
      execFileSync("bash",[path.join(source,"scripts/install-cli.sh"),home,"true","false"],{env});
      select(firstRoot,first,"-");
      expect(read().phase).toBe("selected");
      expect(check).toThrow("release_handoff_unresolved");
      ready(firstRoot);
      expect(check).not.toThrow();
      execFileSync("bash",[path.join(firstRoot,"scripts/install-cli.sh"),home,"preserve","preserve",source],{env});
      const cli=path.join(root,".local/bin/nexusctl");
      expect(fs.readFileSync(path.join(home,"bin/nexusctl"),"utf8")).toContain(active);
      expect(execFileSync(cli,[],{env,encoding:"utf8"})).toBe("first\n");
      fs.writeFileSync(path.join(source,"value"),"second\n");
      git("add","value");git("commit","-m","second");
      const second=git("rev-parse","HEAD"),secondRoot=prep(second);
      expect(fs.realpathSync(active)).toBe(firstRoot);
      expect(fs.readFileSync(path.join(firstRoot,"value"),"utf8")).toBe("first\n");
      expect(()=>select(secondRoot,second,"-")).toThrow();
      expect(()=>select(secondRoot,first,firstRoot)).toThrow();
      expect(fs.realpathSync(active)).toBe(firstRoot);
      const lock=path.join(home,"runtime/activation.lock");
      fs.mkdirSync(lock);
      expect(check).toThrow("release_activation_locked");
      expect(()=>select(secondRoot,second,firstRoot)).toThrow();
      expect(fs.realpathSync(active)).toBe(firstRoot);
      fs.rmdirSync(lock);
      select(secondRoot,second,firstRoot);
      expect(fs.existsSync(lock)).toBe(false);
      expect(fs.realpathSync(active)).toBe(secondRoot);
      expect(execFileSync(cli,[],{env,encoding:"utf8"})).toBe("second\n");
      expect(fs.readFileSync(path.join(firstRoot,"value"),"utf8")).toBe("first\n");
      // Candidate verification failure before launch may select the untouched previous release.
      fs.writeFileSync(path.join(secondRoot,"value"),"invalid\n");
      expect(()=>call('preflight(process.argv[1],process.argv[2],process.pid)',home,secondRoot)).toThrow();
      expect(read().phase).toBe("rolled_back");
      expect(fs.realpathSync(active)).toBe(firstRoot);
      const cleanSecond=prep(second);
      select(cleanSecond,second,firstRoot);
      // A child that died after launch claim is not replayed or rolled back.
      call('preflight(process.argv[1],process.argv[2],process.pid)',home,cleanSecond);
      expect(read().phase).toBe("launching");
      expect(()=>call('preflight(process.argv[1],process.argv[2],process.pid)',home,cleanSecond)).toThrow();
      expect(read().phase).toBe("recovery_required");
      expect(fs.realpathSync(active)).toBe(cleanSecond);
      fs.writeFileSync(path.join(source,"value"),"dirty\n");
      expect(()=>prep(second)).toThrow();
      expect(fs.realpathSync(active)).toBe(cleanSecond);
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  },30000);
});
