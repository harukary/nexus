#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {execFileSync,spawnSync} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import {verifyPackagedRoot} from "./runtime-package.mjs";
const SHA=/^[a-f0-9]{40}$/;
const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:120000}).trim();
const run=(cwd,command,args)=>execFileSync(command,args,{cwd,stdio:["ignore",2,2]});
function roots(home){
  const base=path.join(fs.realpathSync(home),"runtime");
  return {base,releases:path.join(base,"releases"),current:path.join(base,"current"),journal:path.join(base,"handoff.json")};
}
function active(r){
  try{
    if(!fs.lstatSync(r.current).isSymbolicLink())throw Error("invalid_active_release_pointer");
    return fs.realpathSync(r.current);
  }catch(error){
    if(error.code==="ENOENT"&&!fs.lstatSync(r.current,{throwIfNoEntry:false}))return null;
    throw error;
  }
}
function verify(r,candidate,revision){
  if(!SHA.test(revision))throw Error("invalid_release_revision");
  const dir=fs.realpathSync(candidate);
  if(dir!==path.resolve(candidate)||path.dirname(dir)!==fs.realpathSync(r.releases))throw Error("invalid_release_root");
  if(fs.existsSync(path.join(dir,"runtime-package.json")))verifyPackagedRoot(dir,revision);
  else {
    if(git(dir,"rev-parse","HEAD")!==revision||git(dir,"status","--porcelain=v1","--untracked-files=normal")!=="")throw Error("release_checkout_mismatch");
    const stamp=JSON.parse(fs.readFileSync(path.join(dir,"dist/runtime-build.json"),"utf8"));
    if(stamp.revision!==revision)throw Error("release_build_identity_mismatch");
  }
  for(const name of ["bin/nexus","bin/nexusctl","scripts/run-gateway-launchd.sh"])fs.accessSync(path.join(dir,name),fs.constants.X_OK);
  return dir;
}
export function prepare(home,revision,mode="local",sourceRoot=source){
  if(!SHA.test(revision)||mode!=="local")throw Error("invalid_release_request");
  const r=roots(home),root=fs.realpathSync(sourceRoot),head=git(root,"rev-parse","HEAD");
  if(git(root,"status","--porcelain=v1","--untracked-files=normal"))throw Error("release_source_not_clean");
  if(mode==="local"&&head!==revision)throw Error("release_source_revision_mismatch");
  const branch=git(root,"rev-parse","--abbrev-ref","HEAD");
  const origin=git(root,"remote","get-url","origin");
  fs.mkdirSync(r.releases,{recursive:true,mode:0o700});
  if(fs.realpathSync(r.releases)!==r.releases)throw Error("invalid_release_directory");
  const dir=fs.mkdtempSync(path.join(r.releases,revision.slice(0,12)+"-"));
  try{
    run(root,"git",["clone","--no-hardlinks","--no-checkout",root,dir]);
    git(dir,"remote","set-url","origin",origin);
    if(branch==="main"){
      git(dir,"checkout","-B","main",revision);
      git(dir,"update-ref","refs/remotes/origin/main",revision);
      git(dir,"branch","--set-upstream-to=origin/main","main");
    }else git(dir,"checkout","--detach",revision);
    run(dir,"pnpm",["install","--frozen-lockfile"]);
    run(dir,"pnpm",["build"]);
    return verify(r,dir,revision);
  }catch(error){
    fs.rmSync(dir,{recursive:true,force:true});
    throw error;
  }
}
const PHASES=new Set(["selected","launching","starting","ready","interrupted","rolled_back","recovery_required"]);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function member(r,dir){
  return typeof dir==="string"&&path.isAbsolute(dir)&&path.dirname(dir)===r.releases&&path.resolve(dir)===dir;
}
function journal(r){
  if(!fs.existsSync(r.journal))return null;
  const j=JSON.parse(fs.readFileSync(r.journal,"utf8"));
  if(j.format!==1||!UUID.test(j.operationId??"")||!PHASES.has(j.phase)||
    typeof j.remote!=="boolean"||!member(r,j.candidate)||!SHA.test(j.revision??"")||
    !(j.previous===null||(member(r,j.previous)&&SHA.test(j.previousRevision??"")))||
    (j.previous===null&&j.previousRevision!==null)||
    (["launching","starting"].includes(j.phase)&&(!Number.isSafeInteger(j.pid)||j.pid<=0)))
    throw Error("invalid_release_handoff");
  // Older journals have no retired list. Never infer ownership by scanning
  // arbitrary directories. Only previously journaled roots may be reclaimed.
  j.retired??=[];
  if(!Array.isArray(j.retired)||j.retired.some(entry=>!entry||!member(r,entry.root)||!SHA.test(entry.revision??"")||(entry.failed!==undefined&&typeof entry.failed!=="boolean"))||
    new Set(j.retired.map(entry=>entry.root)).size!==j.retired.length)
    throw Error("invalid_release_retention");
  return j;
}
function syncDirectory(dir){
  const fd=fs.openSync(dir,"r");
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function writeJournal(r,j){
  const temp=path.join(r.base,".handoff-"+randomUUID());
  try{
    const fd=fs.openSync(temp,"wx",0o600);
    try{fs.writeFileSync(fd,JSON.stringify({...j,updatedAt:new Date().toISOString()})+"\n");fs.fsyncSync(fd);}
    finally{fs.closeSync(fd);}
    fs.renameSync(temp,r.journal);
    syncDirectory(r.base);
  }finally{fs.rmSync(temp,{force:true});}
}
function ownerAlive(pid){
  if(!Number.isSafeInteger(pid)||pid<=0)throw Error("invalid_release_owner");
  try{process.kill(pid,0);return true;}catch(error){if(error.code==="ESRCH")return false;throw error;}
}
function locked(r,work){
  const lock=path.join(r.base,"activation.lock"),token="owner-"+process.pid+"-"+randomUUID();
  // Creating a symlink is an atomic exclusive operation, including the owner
  // identity. An abrupt exit cannot leave an ownerless new lock. Old directory
  // locks also block this acquisition; recovery can inspect their owner file.
  try{fs.symlinkSync(token,lock);}catch(error){
    if(error.code==="EEXIST")throw Error("release_activation_locked");
    throw error;
  }
  try{return work();}
  finally{
    if(fs.readlinkSync(lock)!==token)throw Error("release_activation_owner_changed");
    fs.unlinkSync(lock);
  }
}
function staleLockOwner(lock){
  const stat=fs.lstatSync(lock,{throwIfNoEntry:false});
  if(!stat)return null;
  if(stat.isSymbolicLink()){
    const match=/^owner-(\d+)-([0-9a-f-]{36})$/i.exec(fs.readlinkSync(lock));
    if(!match||!UUID.test(match[2]))throw Error("invalid_release_owner");
    return Number(match[1]);
  }
  if(stat.isDirectory()){
    const file=path.join(lock,"owner.json");
    if(!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile())throw Error("legacy_release_owner_unknown");
    return JSON.parse(fs.readFileSync(file,"utf8")).pid;
  }
  throw Error("invalid_release_owner");
}
function select(r,dir){
  const temp=path.join(r.base,".current-"+randomUUID());
  try{
    fs.symlinkSync(path.relative(r.base,dir),temp,"dir");
    fs.renameSync(temp,r.current);
    syncDirectory(r.base);
    if(active(r)!==dir)throw Error("active_release_verification_failed");
  }finally{fs.rmSync(temp,{force:true});}
}
function revisionAt(dir){return JSON.parse(fs.readFileSync(path.join(dir,"dist/runtime-build.json"),"utf8")).revision;}
function preparedMarker(dir,operationId,revision){
  const file=path.join(dir,".nexus-prepared.json");
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile()||stat.nlink!==1)throw Error("invalid_prepared_release_owner");
  const marker=JSON.parse(fs.readFileSync(file,"utf8"));
  // A local selection names no operation and may take over any marked candidate
  // of this revision. A remote update must match its own marker.
  const owner=operationId===null?marker.operationId:operationId;
  if(!UUID.test(owner??"")||marker.operationId!==owner||marker.revision!==revision)
    throw Error("invalid_prepared_release_owner");
  return file;
}

// Only a fresh candidate created for this exact operation is eligible.
// Never scan/delete arbitrary release roots or roots with selection evidence.
export function discardPrepared(home,candidate,revision,operationId){
  const r=roots(home);
  return locked(r,()=>{
    const dir=verify(r,candidate,revision),j=journal(r);
    if(active(r)===dir||j?.candidate===dir||j?.previous===dir)throw Error("release_retained");
    if(!UUID.test(operationId??""))throw Error("invalid_release_operation");
    const marker=preparedMarker(dir,operationId,revision);
    if(!marker)throw Error("release_retained");
    fs.rmSync(dir,{recursive:true});
    syncDirectory(r.releases);
  });
}

// A selection without a startup outcome, or one that no longer matches the
// pointer, cannot be superseded.
function assertSupersedable(prior,previous){
  if(prior&&["selected","launching","starting","recovery_required"].includes(prior.phase))throw Error("release_handoff_unresolved");
  if(prior&&previous!==(prior.phase==="ready"?prior.candidate:prior.previous))throw Error("release_handoff_pointer_mismatch");
}

// Read-only, so an installer can refuse before changing anything. activate
// repeats the guard under the lock.
export function checkActivation(home){
  const r=roots(home);
  if(fs.lstatSync(path.join(r.base,"activation.lock"),{throwIfNoEntry:false}))throw Error("release_activation_locked");
  assertSupersedable(journal(r),active(r));
}

// Write the operation before changing the pointer. A crash can leave either
// pointer, but never silently authorize a different candidate.
export function activate(home,candidate,revision,expected,operationId=null){
  const r=roots(home),dir=verify(r,candidate,revision),previous=expected==="-"?null:expected;
  if(operationId!==null&&!UUID.test(operationId))throw Error("invalid_release_operation");
  return locked(r,()=>{
    if(active(r)!==previous)throw Error("active_release_changed");
    if(previous===dir)throw Error("release_already_active");
    const prior=journal(r);
    assertSupersedable(prior,previous);
    const previousRevision=previous?revisionAt(previous):null;
    if(previous)verify(r,previous,previousRevision);
    const marker=preparedMarker(dir,operationId,revision);
    if(operationId!==null&&!marker)throw Error("invalid_prepared_release_owner");
    // Revoke cleanup authority durably before recording selection. A crash
    // between the two steps may retain an unused root, never delete a live one.
    if(marker){fs.unlinkSync(marker);syncDirectory(dir);}
    const retired=new Map((prior?.retired??[]).map(entry=>[entry.root,entry]));
    if(prior?.phase==="ready"&&prior.previous&&prior.previous!==dir&&prior.previous!==previous)
      retired.set(prior.previous,{root:prior.previous,revision:prior.previousRevision});
    retired.delete(dir);retired.delete(previous);
    const j={format:1,operationId:operationId??randomUUID(),remote:operationId!==null,
      phase:"selected",previous,previousRevision,candidate:dir,revision,pid:null,retired:[...retired.values()]};
    writeJournal(r,j);
    select(r,dir);
  });
}

// This guard runs before the server is spawned. Only this boundary can
// automatically roll back: no candidate server has begun runtime side effects.
// Once startup is claimed, preserve both roots and the DB for offline recovery.
export function preflight(home,root,supervisorPid){
  const r=roots(home);
  if(!fs.existsSync(r.current)&&!fs.existsSync(r.journal))return;
  return locked(r,()=>{
    if(active(r)!==root)throw Error("release_not_active");
    const j=journal(r);
    if(!j)return;
    if(j.phase==="recovery_required")throw Error("release_recovery_required");
    if(j.phase==="starting"||j.phase==="launching"){
      // A second launcher must not turn a still-running candidate into a failure.
      if(ownerAlive(j.pid))throw Error("release_startup_in_progress");
      writeJournal(r,{...j,phase:"recovery_required"});
      throw Error("release_recovery_required");
    }
    if(j.phase==="selected"){
      if(root===j.previous){writeJournal(r,{...j,phase:"interrupted"});return;}
      if(root!==j.candidate)throw Error("release_handoff_pointer_mismatch");
      try{verify(r,root,j.revision);}
      catch(error){
        if(j.previous){
          try{
            verify(r,j.previous,j.previousRevision);
            // Record intent first so interruption cannot permit a candidate start.
            writeJournal(r,{...j,phase:"recovery_required"});
            select(r,j.previous);
            writeJournal(r,{...j,phase:"rolled_back"});
            throw Error("release_rolled_back");
          }catch(rollback){if(rollback.message==="release_rolled_back")throw rollback;}
        }
        writeJournal(r,{...j,phase:"recovery_required"});
        throw Error("release_recovery_required");
      }
      if(!Number.isSafeInteger(supervisorPid)||supervisorPid<=0)throw Error("invalid_launch_owner");
      writeJournal(r,{...j,phase:"launching",pid:supervisorPid});
    }else if(root!==(j.phase==="ready"?j.candidate:j.previous))throw Error("release_handoff_pointer_mismatch");
  });
}
export function beginStartup(home,root,pid,parentPid){
  const r=roots(home);
  if(!fs.existsSync(r.current)&&!fs.existsSync(r.journal))return null;
  if(!Number.isSafeInteger(pid)||pid<=0)throw Error("invalid_startup_owner");
  return locked(r,()=>{
    if(active(r)!==root)throw Error("release_not_active");
    const j=journal(r);
    if(!j)return null;
    if(j.phase==="selected"||j.phase==="launching"){
      if(j.candidate!==root)throw Error("release_handoff_pointer_mismatch");
      if(j.phase==="launching"&&j.pid!==parentPid)throw Error("release_launch_owner_mismatch");
      verify(r,root,j.revision);
      writeJournal(r,{...j,phase:"starting",pid});
      return {operationId:j.operationId,remote:j.remote};
    }
    if(j.phase==="starting"||j.phase==="recovery_required")throw Error("release_recovery_required");
    if(root!==(j.phase==="ready"?j.candidate:j.previous))throw Error("release_handoff_pointer_mismatch");
    return null;
  });
}
export function confirmStartup(home,root,pid,operationId){
  const r=roots(home);
  return locked(r,()=>{
    const j=journal(r);
    if(!j||j.phase!=="starting"||j.pid!==pid||j.operationId!==operationId||
      active(r)!==root||j.candidate!==root||revisionAt(root)!==j.revision)
      throw Error("release_startup_conflict");
    writeJournal(r,{...j,phase:"ready"});
  });
}
// Supported invocations use the stable current CLI pointer. Old managed
// children inherit their pinned root in NEXUS_REPO_ROOT/PATH or use an
// absolute worker command. Check process arguments/environments and open
// files, twice around the filesystem scan. Never print the process data.
function releaseUnused(root){
  if(process.platform!=="darwin"||typeof process.getuid!=="function")return false;
  function unreferenced(){
    const observed=spawnSync("/bin/ps",["axeww","-o","uid=,pid=,command="],{
      encoding:"utf8",timeout:10000,maxBuffer:64*1024*1024,stdio:["ignore","pipe","pipe"]});
    if(observed.status!==0||observed.error||observed.signal||observed.stderr?.trim())return false;
    const snapshot=observed.stdout??"";
    // Search the entire untruncated snapshot, including environment values
    // and continued lines. Require observation of our own process as well.
    return !snapshot.includes(root)&&snapshot.split("\n").some(line=>{
      const match=/^\s*(\d+)\s+(\d+)(?:\s|$)/.exec(line);
      return match&&Number(match[2])===process.pid;
    });
  }
  try{
    if(!unreferenced())return false;
    const opened=spawnSync("/usr/sbin/lsof",["-nP","+D",root],{
      encoding:"utf8",timeout:20000,maxBuffer:8*1024*1024,stdio:["ignore","pipe","pipe"]});
    if(opened.status!==1||opened.signal||opened.error||opened.stdout?.trim()||opened.stderr?.trim())return false;
    return unreferenced();
  }catch{return false;}
}
export function pruneRetired(home,root,isUnused=releaseUnused){
  const r=roots(home);
  if(!fs.existsSync(r.journal))return {removed:0,retained:0};
  const snapshot=journal(r);
  if(!snapshot||snapshot.phase!=="ready"||snapshot.candidate!==root||active(r)!==root||!snapshot.retired.length)
    return {removed:0,retained:snapshot?.retired.length??0};
  let removed=0;
  // Observe use without holding the activation lock across expensive OS
  // inspection. Normal entry points cannot start from an already retired root.
  for(const entry of snapshot.retired){
    if(entry.root===root||entry.root===snapshot.previous)continue;
    try{
      const observed=fs.lstatSync(entry.root,{throwIfNoEntry:false});
      if(observed){
        verify(r,entry.root,entry.revision);
        if(!isUnused(entry.root))continue;
      }
      locked(r,()=>{
        const j=journal(r);
        if(!j||j.phase!=="ready"||j.operationId!==snapshot.operationId||
          active(r)!==root||j.candidate!==root||entry.root===root||entry.root===j.previous||
          !j.retired.some(item=>item.root===entry.root&&item.revision===entry.revision))return;
        const currentStat=fs.lstatSync(entry.root,{throwIfNoEntry:false});
        if(currentStat){
          if(!observed||currentStat.dev!==observed.dev||currentStat.ino!==observed.ino)return;
          verify(r,entry.root,entry.revision);
          fs.rmSync(entry.root,{recursive:true});
          syncDirectory(r.releases);removed++;
        }
        writeJournal(r,{...j,retired:j.retired.filter(item=>item.root!==entry.root)});
      });
    }catch{/* An unknown, modified, busy or unobservable root stays retained. */}
  }
  return {removed,retained:journal(r)?.retired.length??0};
}

function migrationFiles(root){
  const dir=path.join(root,"src/storage/migrations");
  return new Map(fs.readdirSync(dir).filter(name=>/^[0-9]{3}_.+\.sql$/.test(name)).sort()
    .map(name=>[name,fs.readFileSync(path.join(dir,name),"utf8")]));
}
function checkRecoveryDatabase(databasePath,target,other,rollback){
  if(!fs.existsSync(databasePath)){
    if(!rollback)return; // A first installation may have failed before opening its DB.
    throw Error("recovery_database_missing");
  }
  if(!fs.statSync(databasePath).isFile())throw Error("recovery_database_missing");
  const db=new DatabaseSync(databasePath,{readOnly:true});
  try{
    const integrity=db.prepare("PRAGMA quick_check").all();
    if(integrity.length!==1||Object.values(integrity[0])[0]!=="ok")throw Error("recovery_database_integrity_failed");
    const hasHistory=Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get());
    if(!hasHistory){
      if(!rollback&&!db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get())return;
      throw Error("recovery_schema_incompatible");
    }
    const applied=db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map(row=>row.name);
    const expected=migrationFiles(target);
    const ordered=[...expected.keys()];
    if(applied.length>ordered.length||applied.some((name,index)=>name!==ordered[index]))
      throw Error("recovery_schema_incompatible");
    // Rollback is permitted only for the exact old schema and unchanged
    // applied migration contents. No snapshot is ever automatically restored.
    if(rollback){
      const attempted=migrationFiles(other);
      if(applied.length!==expected.size||applied.some(name=>attempted.get(name)!==expected.get(name)))
        throw Error("recovery_schema_incompatible");
    }else if(other&&other!==target){
      const baseline=migrationFiles(other);
      if(applied.some(name=>baseline.has(name)&&baseline.get(name)!==expected.get(name)))
        throw Error("recovery_schema_incompatible");
    }
  }finally{db.close();}
}
export function recoveryStatus(home){
  const r=roots(home),j=journal(r);
  if(!j)return {phase:"unmanaged",revision:null,previousRevision:null,retired:0};
  return {phase:j.phase,revision:j.revision,previousRevision:j.previousRevision,
    selected:active(r)===j.candidate?"candidate":active(r)===j.previous?"previous":"unknown",
    retired:j.retired.length,activationLocked:Boolean(fs.lstatSync(path.join(r.base,"activation.lock"),{throwIfNoEntry:false}))};
}
// The caller selects the stopped installation and holds the same exclusive
// database owner lock as gateway startup. An operator retry gets a new local
// selection receipt; it is not a replay of the original remote request.
export function recover(home,action,databasePath,acquireOwner){
  if(!["retry","rollback"].includes(action))throw Error("invalid_recovery_action");
  const r=roots(home),owner=acquireOwner(databasePath);
  try{
    const initial=journal(r);
    const lock=path.join(r.base,"activation.lock");
    const lockOwner=staleLockOwner(lock);
    if(!initial||(!["selected","launching","starting","recovery_required"].includes(initial.phase)&&
      !(lockOwner!==null&&action==="retry"&&initial.phase==="ready")))throw Error("release_recovery_not_required");
    if(lockOwner!==null){
      if(ownerAlive(lockOwner))throw Error("release_activation_locked");
      // The exclusive DB owner serializes offline recoveries. The old
      // directory cannot be acquired while present; preserve its evidence.
      fs.renameSync(lock,path.join(r.base,"abandoned-lock-"+randomUUID()));
      syncDirectory(r.base);
    }
    return locked(r,()=>{
      const j=journal(r);
      if(lockOwner!==null&&action==="retry"&&j?.phase==="ready"&&active(r)===j.candidate){
        verify(r,j.candidate,j.revision);
        checkRecoveryDatabase(databasePath,j.candidate,j.candidate,false);
        return {phase:"ready",revision:j.revision,action:"unlock",requiresStart:true};
      }
      if(!j||!["selected","launching","starting","recovery_required"].includes(j.phase))
        throw Error("release_recovery_not_required");
      if(j.pid!==null&&j.pid!==undefined&&ownerAlive(j.pid))throw Error("release_startup_in_progress");
      const selected=active(r);
      if(selected!==j.candidate&&selected!==j.previous)throw Error("release_handoff_pointer_mismatch");
      const rollback=action==="rollback";
      if(rollback&&!j.previous)throw Error("release_previous_unavailable");
      const target=rollback?j.previous:j.candidate,revision=rollback?j.previousRevision:j.revision;
      verify(r,target,revision);
      checkRecoveryDatabase(databasePath,target,rollback?j.candidate:j.previous,rollback);
      // Retain the original operation record and DB. A subsequent startup
      // must produce its own readiness receipt even for an explicit retry.
      const evidence=path.join(r.base,"recovery-"+j.operationId+"-"+randomUUID()+".json");
      fs.writeFileSync(evidence,JSON.stringify(j)+"\n",{flag:"wx",mode:0o600});
      const fd=fs.openSync(evidence,"r");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      syncDirectory(r.base);
      const retired=new Map(j.retired.map(entry=>[entry.root,entry]));
      let previous=j.previous,previousRevision=j.previousRevision;
      if(rollback){
        // If the next-most-recent good release is still retained, preserve
        // it as the rollback target's previous good release.
        previous=null;previousRevision=null;
        for(const entry of [...retired.values()].reverse()){
          if(entry.failed||entry.root===target||entry.root===j.candidate)continue;
          try{verify(r,entry.root,entry.revision);}
          catch{continue;}
          previous=entry.root;previousRevision=entry.revision;break;
        }
        retired.set(j.candidate,{root:j.candidate,revision:j.revision,failed:true});
      }
      retired.delete(target);retired.delete(previous);
      const next={format:1,operationId:randomUUID(),remote:false,phase:"selected",
        previous,previousRevision,
        candidate:target,revision,pid:null,retired:[...retired.values()]};
      // Keep the original candidate/previous identities fenced until the
      // pointer is selected. A crash between selection and the new receipt
      // is recoverable by the same explicit operator command.
      writeJournal(r,{...j,phase:"recovery_required"});
      if(selected!==target)select(r,target);
      writeJournal(r,next);
      return {phase:next.phase,revision,action,requiresStart:true};
    });
  }finally{owner.close();}
}
async function recoverFromCli(home,action){
  const {resolveRuntimeEnv}=await import(pathToFileURL(path.join(source,"dist/src/config/runtime-env.js")).href);
  const {resolvePathLikeFromBase,defaultSqlitePath}=await import(pathToFileURL(path.join(source,"dist/src/config/paths.js")).href);
  const {acquireRuntimeOwner}=await import(pathToFileURL(path.join(source,"dist/src/storage/runtime-owner.js")).href);
  // Resolve the registered installation's config, not arbitrary shell overrides.
  const {envRaw}=resolveRuntimeEnv({NEXUS_HOME:home,HOME:process.env.HOME});
  const db=envRaw.SQLITE_PATH?.trim()?resolvePathLikeFromBase(envRaw.SQLITE_PATH,home):defaultSqlitePath(home);
  return recover(home,action,db,acquireRuntimeOwner);
}
async function main(){
  const [command,home,...args]=process.argv.slice(2);
  if(command==="prepare"&&home&&args.length>=1&&args.length<=2)console.log(prepare(home,args[0],args[1]));
  else if(command==="check"&&home&&args.length===2)verify(roots(home),...args);
  else if(command==="check-activation"&&home&&args.length===0)checkActivation(home);
  else if(command==="activate"&&home&&[3,4].includes(args.length))activate(home,...args);
  else if(command==="discard-prepared"&&home&&args.length===3)discardPrepared(home,...args);
  else if(command==="preflight"&&home&&args.length===2)preflight(home,args[0],Number(args[1]));
  else if(command==="begin-startup"&&home&&args.length===3)console.log(JSON.stringify(beginStartup(home,args[0],Number(args[1]),Number(args[2]))));
  else if(command==="confirm-startup"&&home&&args.length===3)confirmStartup(home,args[0],Number(args[1]),args[2]);
  else if(command==="prune"&&home&&args.length===1)console.log(JSON.stringify(pruneRetired(home,args[0])));
  else if(command==="recovery-status"&&home&&args.length===0)console.log(JSON.stringify(recoveryStatus(home)));
  else if(command==="recover"&&home&&args.length===1)console.log(JSON.stringify(await recoverFromCli(home,args[0])));
  else throw Error("Usage: runtime-release.mjs prepare HOME REV [local] | check HOME RELEASE REV | check-activation HOME | activate HOME RELEASE REV EXPECTED_ROOT [OPERATION] | discard-prepared HOME RELEASE REV OPERATION | preflight HOME ROOT SUPERVISOR_PID | begin-startup HOME ROOT PID PARENT_PID | confirm-startup HOME ROOT PID OPERATION | prune HOME ROOT | recovery-status HOME | recover HOME retry|rollback");
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
