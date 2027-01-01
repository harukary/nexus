import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {describe,it} from "vitest";
const script=pathToFileURL(fileURLToPath(new URL("../../scripts/runtime-package.mjs",import.meta.url))).href;
const releaseScript=new URL("../../scripts/runtime-release.mjs",import.meta.url).href;
const switchScript=new URL("../../scripts/switch-host-release.mjs",import.meta.url).href;
const run=(code:string,...args:string[])=>execFileSync(process.execPath,["--input-type=module","-e","import * as p from "+JSON.stringify(script)+"; import * as r from "+JSON.stringify(releaseScript)+"; "+code,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();

describe("published host packages",()=>{
  it("rejects untrusted release metadata, changed approval, and non-increasing versions",()=>{
    run(`import assert from "node:assert/strict";
      assert.equal(p.isNewerVersion("1.10.0","1.9.9"),true);
      assert.equal(p.isNewerVersion("1.0.0","1.0.0"),false);
      assert.equal(p.isNewerVersion("0.9.0","1.0.0"),false);
      const revA="a".repeat(40), revB="b".repeat(40);
      const rel={format:1,version:"0.2.0",revision:revB,platform:"darwin",arch:"arm64",nodeMajor:22,sha256:"c".repeat(64),size:100,tag:"v0.2.0",releaseId:1,assetId:2,manifestAssetId:3,manifestSha256:"d".repeat(64)};
      assert.deepEqual(p.evaluateOfficialRelease(rel,"0.1.9"),rel);
      assert.equal(p.evaluateOfficialRelease(rel,"0.2.0"),null);
      assert.equal(p.evaluateOfficialRelease(rel,"0.2.0",{targetTag:"v0.2.0"}),null);
      assert.equal(p.evaluateOfficialRelease(rel,"0.2.0",{allowSameVersion:true,currentRevision:revB}),null);
      assert.deepEqual(p.evaluateOfficialRelease(rel,"0.2.0",{allowSameVersion:true,currentRevision:revA}),{...rel,sameVersion:true});
      assert.deepEqual(p.evaluateOfficialRelease(rel,"0.2.0",{allowSameVersion:true,currentRevision:revA,targetTag:"v0.2.0"}),{...rel,sameVersion:true});
      assert.equal(p.evaluateOfficialRelease(rel,"0.3.0"),null);
      assert.throws(()=>p.evaluateOfficialRelease(rel,"0.3.0",{allowSameVersion:true,currentRevision:revA}),/host_release_downgrade_refused:0.3.0/);
      assert.throws(()=>p.evaluateOfficialRelease(rel,"0.3.0",{targetTag:"v0.2.0"}),/host_release_downgrade_refused:0.3.0/);
      assert.throws(()=>p.evaluateOfficialRelease(rel,"0.2.0",{allowSameVersion:true}),/current_revision_required/);
      assert.deepEqual(p.parseCheckArgs(["0.2.0"]),{currentVersion:"0.2.0",allowSameVersion:false,currentRevision:null,targetTag:null});
      assert.deepEqual(p.parseCheckArgs(["0.2.0","--allow-same-version","--current-revision",revA,"--target-tag","v0.2.0"]),{currentVersion:"0.2.0",allowSameVersion:true,currentRevision:revA,targetTag:"v0.2.0"});
      assert.throws(()=>p.parseCheckArgs(["0.2.0","--allow-same-version"]),/current_revision_required/);
      assert.throws(()=>p.parseCheckArgs(["0.2.0","--target-tag","v0.1.9"]),/host_release_downgrade_refused:0.2.0/);
      assert.throws(()=>p.parseCheckArgs(["0.2.0","--target-tag","main"]),/invalid_host_release_tag/);
      assert.throws(()=>p.parseCheckArgs(["0.2.0","--current-revision","short"]),/invalid_host_revision/);
      assert.throws(()=>p.parseCheckArgs(["0.2.0","--unknown"]),/invalid_host_check_args/);
      assert.throws(()=>p.parseCheckArgs(["0.2.0","--target-tag","v0.2.0","--target-tag","v0.2.0"]),/invalid_host_check_args/);
      await assert.rejects(p.resolveOfficialRelease("main"),/invalid_host_release_tag/);
      globalThis.fetch=async()=>new Response(JSON.stringify({draft:false,prerelease:false,immutable:false,id:1,tag_name:"v1.0.0"}));
      await assert.rejects(p.resolveOfficialRelease(),/host_release_not_immutable_stable/);
      globalThis.fetch=async()=>new Response("",{status:404});
      await assert.rejects(p.resolveOfficialRelease(),/stable_release_unavailable/);`);
  });
  it("refuses a downgrade and removes only a home it created before selection",()=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-install-official-"));
    try{
      run(`import assert from "node:assert/strict"; import fs from "node:fs"; import path from "node:path";
        const tmp=process.argv[1], fresh=path.join(tmp,"fresh"), used=path.join(tmp,"used");
        const boom=async()=>{throw Error("boom")};
        await assert.rejects(p.installOfficial(fresh,{version:"0.1.0"},boom),/boom/);
        assert.equal(fs.existsSync(fresh),false);
        fs.mkdirSync(used);
        await assert.rejects(p.installOfficial(used,{version:"0.1.0"},boom),/boom/);
        assert.equal(fs.existsSync(used),true);
        fs.mkdirSync(path.join(used,"runtime","current"),{recursive:true});
        fs.writeFileSync(path.join(used,"runtime","current","package.json"),JSON.stringify({version:"0.2.0"}));
        let ran=false;
        await assert.rejects(p.installOfficial(used,{version:"0.1.0"},async()=>{ran=true}),/host_release_downgrade_refused:0.2.0/);
        assert.equal(ran,false);
        const broken=path.join(tmp,"broken"); fs.mkdirSync(path.join(broken,"runtime"),{recursive:true});
        fs.symlinkSync("missing",path.join(broken,"runtime","current"));
        await assert.rejects(p.installOfficial(broken,{version:"0.1.0"},boom),/invalid_active_release_pointer/);`,tmp);
    }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  });
  it("runs its entry point when invoked through a symlinked path",()=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-entry-"));
    try{
      const scripts=fileURLToPath(new URL("../../scripts",import.meta.url));
      fs.symlinkSync(scripts,path.join(tmp,"linked"),"dir");
      for(const name of ["runtime-package.mjs","runtime-release.mjs"]){
        let message="";
        try{execFileSync(process.execPath,[path.join(tmp,"linked",name),"unknown"],{stdio:["ignore","pipe","pipe"]});}
        catch(error){message=String((error as {stderr:Buffer}).stderr);}
        if(!/Usage|Error/.test(message))throw Error(name+" did nothing through a symlink");
      }
    }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  });
  it("includes compiled installer helpers when constructing a new package",()=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-package-runtime-scripts-"));
    try{
      const built=path.join(tmp,"build"),payload=path.join(tmp,"payload");
      const fixture=path.join(built,"dist/scripts");
      fs.mkdirSync(fixture,{recursive:true});
      fs.writeFileSync(path.join(fixture,"load-runtime-env.js"),"// baseline helper");
      const absent=(entry:string)=>run('import assert from "node:assert/strict"; const [built,payload,entry]=process.argv.slice(1); assert.throws(()=>p.copyPackagedRuntimeScripts(built,payload),error=>error.code==="ENOENT" && error.path.endsWith(entry));',built,payload,entry);
      absent("config-cli.js");
      fs.writeFileSync(path.join(fixture,"config-cli.js"),"// compiled config fixture");
      absent("check-browser-dependency.js");
      fs.writeFileSync(path.join(fixture,"check-browser-dependency.js"),"// compiled browser fixture");
      absent("migrate-context-layout.js");
      fs.writeFileSync(path.join(fixture,"migrate-context-layout.js"),"// migration fixture");
      absent("sync-shared-context.js");
      fs.writeFileSync(path.join(fixture,"sync-shared-context.js"),"// sync fixture");
      fs.writeFileSync(path.join(fixture,"dev-tool.js"),"// unshipped extra");
      run('import assert from "node:assert/strict"; import fs from "node:fs"; import path from "node:path"; const [built,payload]=process.argv.slice(1); p.copyPackagedRuntimeScripts(built,payload); const out=path.join(payload,"dist/scripts"); assert.deepEqual(fs.readdirSync(out).sort(),["check-browser-dependency.js","config-cli.js","load-runtime-env.js","migrate-context-layout.js","sync-shared-context.js"]); assert.equal(fs.readFileSync(path.join(out,"config-cli.js"),"utf8"),"// compiled config fixture"); assert.equal(fs.readFileSync(path.join(out,"check-browser-dependency.js"),"utf8"),"// compiled browser fixture");',built,payload);
    } finally {
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  });
  it.skipIf(process.platform!=="darwin"||process.arch!=="arm64")("verifies archive bytes and embedded identity before selecting a staged release",()=>{
    const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-package-")));
    try{
      const home=path.join(tmp,"home"),root=path.join(tmp,"payload");
      fs.mkdirSync(home);fs.mkdirSync(root);
      const identity={format:1,version:"1.0.0",revision:"a".repeat(40),platform:process.platform,arch:process.arch,nodeMajor:Number(process.versions.node.split(".")[0])};
      const write=(file:string,data:string,mode=0o600)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,data,{mode});};
      write("runtime-package.json",JSON.stringify(identity));
      write("package.json",JSON.stringify({version:identity.version,dependencies:{tsx:"file:./vendor/tsx"}}));
      write("vendor/tsx/package.json",JSON.stringify({name:"tsx",version:"1.0.0",bin:{tsx:"cli.js"}}));
      write("vendor/tsx/cli.js","#!/usr/bin/env node\n",0o700);
      execFileSync("pnpm",["install","--lockfile-only","--ignore-workspace"],{cwd:root,stdio:"ignore"});
      write("dist/runtime-build.json",JSON.stringify(identity));
      write("dist/src/server/index.js","");
      write("src/storage/migrations/001.sql","");
      write("node_modules/.bin/tsx","#!/bin/sh\n",0o700);
      for(const file of ["bin/nexus","bin/nexusctl","scripts/run-gateway-launchd.sh","scripts/install.sh"])write(file,"#!/bin/sh\n",0o700);
      // The switch sequence runs the candidate's own activation command.
      for(const name of ["runtime-release.mjs","runtime-package.mjs"]){
        write("scripts/"+name,fs.readFileSync(fileURLToPath(new URL("../../scripts/"+name,import.meta.url)),"utf8"));
      }
      run(`import assert from "node:assert/strict";
        assert.throws(()=>p.verifyPackagedRoot(process.argv[1],process.argv[2]),/host_package_runtime_script_missing/);`,root,identity.revision);
      write("dist/scripts/load-runtime-env.js","");
      const archive=path.join(tmp,"fixture.tar.gz");
      // The published archive carries no third-party packages.
      fs.rmSync(path.join(root,"node_modules"),{recursive:true,force:true});
      execFileSync("/usr/bin/tar",["-czf",archive,"-C",root,"."]);
      run(`import assert from "node:assert/strict"; import fs from "node:fs"; import path from "node:path";
        const [home,archive,raw]=process.argv.slice(1);const identity=JSON.parse(raw);
        const digest=await p.digestFile(archive);
        const descriptor={...identity,...digest};
        await assert.rejects(p.stagePackage(home,archive,{...descriptor,sha256:"b".repeat(64)}),/host_package_digest_mismatch/);
        await assert.rejects(p.stagePackage(home,archive,{...descriptor,revision:"b".repeat(40)}),/host_package_identity_mismatch/);
        await assert.rejects(p.stagePackage(home,archive,{...descriptor,nodeMajor:identity.nodeMajor+1}),/host_package_platform_mismatch/);
        assert.equal(p.compareVersions("22.13.0","22.13.0"),0);
        assert.equal(p.compareVersions("24.0.0","22.13.0"),1);
        assert.equal(p.compareVersions("22.12.9","22.13.0"),-1);
        assert.deepEqual(p.packageIdentity({...identity,minNodeVersion:"22.13.0"}),{...identity,minNodeVersion:"22.13.0"});
        const candidate=await p.stagePackage(home,archive,descriptor);
        assert.deepEqual(p.verifyPackagedRoot(candidate,identity.revision),identity);
        assert.equal(fs.existsSync(path.join(home,"runtime/current")),false);
        const operation="11111111-1111-4111-8111-111111111111";
        const other="22222222-2222-4222-8222-222222222222";
        const staged=await p.stagePackage(home,archive,descriptor,operation);
        assert.throws(()=>r.discardPrepared(home,candidate,identity.revision,operation),/release_retained/);
        assert.throws(()=>r.discardPrepared(home,staged,identity.revision,other),/invalid_prepared_release_owner/);
        r.discardPrepared(home,staged,identity.revision,operation);
        assert.equal(fs.existsSync(staged),false);
        const selected=await p.stagePackage(home,archive,descriptor,operation);
        r.activate(home,selected,identity.revision,"-",operation);
        assert.equal(fs.existsSync(path.join(selected,".nexus-prepared.json")),false);
        assert.throws(()=>r.discardPrepared(home,selected,identity.revision,operation),/release_retained/);
        assert.equal(fs.realpathSync(path.join(home,"runtime/current")),selected);
        // Manual update of a running Host: prepare-official marks the candidate,
        // and switch-release selects it without that operation.
        const start=()=>{
          const root=fs.realpathSync(path.join(home,"runtime/current"));
          r.preflight(home,root,process.pid);
          const op=r.beginStartup(home,root,process.pid,process.pid);
          r.confirmStartup(home,root,process.pid,op.operationId);
        };
        start();
        const marked=await p.stagePackage(home,archive,descriptor,other);
        const s=await import(process.argv[4]);
        s.executeSwitchSequence({homeAbs:home,candidateAbs:marked,expectedAbs:selected,
          currentLink:path.join(home,"runtime/current"),revision:identity.revision,delaySeconds:0,
          statusFile:path.join(home,"logs/switch.json")},{log:()=>{}});
        assert.equal(fs.realpathSync(path.join(home,"runtime/current")),marked);
        assert.equal(fs.existsSync(path.join(marked,".nexus-prepared.json")),false);
        // A local selection must not ask startup for remote update evidence.
        assert.equal(JSON.parse(fs.readFileSync(path.join(home,"runtime/handoff.json"),"utf8")).remote,false);
        assert.throws(()=>r.discardPrepared(home,marked,identity.revision,other),/release_retained/);
        start();
        // A marker for another revision, or another remote operation, is still refused.
        const foreign=await p.stagePackage(home,archive,descriptor,operation);
        assert.throws(()=>r.activate(home,foreign,identity.revision,marked,other),/invalid_prepared_release_owner/);
        fs.writeFileSync(path.join(foreign,".nexus-prepared.json"),JSON.stringify({operationId:operation,revision:"b".repeat(40)}));
        assert.throws(()=>r.activate(home,foreign,identity.revision,marked),/invalid_prepared_release_owner/);
        assert.equal(fs.realpathSync(path.join(home,"runtime/current")),marked);`,home,archive,JSON.stringify(identity),switchScript);
    }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  },60_000);
});
