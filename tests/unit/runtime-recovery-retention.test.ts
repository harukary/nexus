import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
import {describe,it,expect} from "vitest";
import {acquireRuntimeOwner} from "../../src/storage/runtime-owner.js";

const script=new URL("../../scripts/runtime-release.mjs",import.meta.url).href;
const release=await import(script);
const firstMigration="001_initial.sql";
const secondMigration="002_new.sql";
const initialSql="CREATE TABLE records(value TEXT);";
const nextSql="ALTER TABLE records ADD COLUMN extra TEXT;";

function fixture(){
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-retention-")));
  const releases=path.join(home,"runtime/releases"),database=path.join(home,"database.sqlite3");
  fs.mkdirSync(releases,{recursive:true});
  const journal=path.join(home,"runtime/handoff.json"),current=path.join(home,"runtime/current");
  const read=()=>JSON.parse(fs.readFileSync(journal,"utf8"));
  const make=(letter:string,migrations:Record<string,string>={[firstMigration]:initialSql})=>{
    const revision=letter.repeat(40),root=path.join(releases,revision.slice(0,12)+"-fixture");
    fs.mkdirSync(root);
    const write=(name:string,value:string,mode=0o600)=>{
      const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value,{mode});
    };
    // A real clean Git checkout makes fixtures independent of build platform.
    fs.writeFileSync(path.join(root,".gitignore"),"dist/\n");
    for(const name of ["bin/nexus","bin/nexusctl","scripts/run-gateway-launchd.sh"])write(name,"#!/bin/sh\n",0o700);
    for(const [name,sql] of Object.entries(migrations))write("src/storage/migrations/"+name,sql);
    execFileSync("git",["-C",root,"init","-q"]);
    execFileSync("git",["-C",root,"add","."]);
    execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture "+letter]);
    const actual=execFileSync("git",["-C",root,"rev-parse","HEAD"],{encoding:"utf8"}).trim();
    write("dist/runtime-build.json",JSON.stringify({revision:actual}));
    return {root,revision:actual};
  };
  const select=(next:{root:string;revision:string})=>release.activate(home,next.root,next.revision,
    fs.existsSync(current)?fs.realpathSync(current):"-");
  const ready=(next:{root:string;revision:string})=>{
    release.preflight(home,next.root,process.pid);
    const claim=release.beginStartup(home,next.root,process.pid,process.pid);
    release.confirmStartup(home,next.root,process.pid,claim.operationId);
  };
  const failed=(next:{root:string;revision:string})=>{
    // The launcher really exits before the next preflight observes its PID.
    execFileSync(process.execPath,["--input-type=module","-e",
      "import * as r from "+JSON.stringify(script)+"; r.preflight(process.argv[1],process.argv[2],process.pid)",home,next.root],
      {stdio:"ignore"});
    expect(()=>release.preflight(home,next.root,process.pid)).toThrow("release_recovery_required");
    expect(read().phase).toBe("recovery_required");
  };
  const initDb=()=>{
    const db=new DatabaseSync(database);
    db.exec("CREATE TABLE schema_migrations(name TEXT PRIMARY KEY);"+initialSql);
    db.prepare("INSERT INTO schema_migrations VALUES (?)").run(firstMigration);
    db.exec("INSERT INTO records VALUES ('preserve me')");
    db.close();
  };
  const values=()=>{
    const db=new DatabaseSync(database,{readOnly:true});
    try{return db.prepare("SELECT value FROM records").all().map(row=>row.value);}finally{db.close();}
  };
  return {home,releases,database,journal,current,read,make,select,ready,failed,initDb,values,close:()=>fs.rmSync(home,{recursive:true,force:true})};
}
describe("runtime recovery and retention",()=>{
  it("records only previously selected older roots and protects current, previous and unknown roots",()=>{
    const f=fixture();
    try{
      const a=f.make("a"),b=f.make("b"),c=f.make("c"),unknown=f.make("d");
      f.select(a);f.ready(a);f.select(b);f.ready(b);f.select(c);
      expect(f.read().retired).toEqual([a]);
      expect(release.pruneRetired(f.home,c.root,()=>true)).toEqual({removed:0,retained:1});
      f.ready(c);
      expect(release.pruneRetired(f.home,c.root,()=>false)).toEqual({removed:0,retained:1});
      expect(fs.existsSync(a.root)).toBe(true);
      expect(release.pruneRetired(f.home,c.root,()=>true)).toEqual({removed:1,retained:0});
      expect(fs.existsSync(a.root)).toBe(false);
      for(const kept of [b,c,unknown])expect(fs.existsSync(kept.root)).toBe(true);
      expect(f.read().previous).toBe(b.root);
      expect(release.pruneRetired(f.home,c.root,()=>true)).toEqual({removed:0,retained:0});
    }finally{f.close();}
  });
  it("never deletes a modified recorded root or races a newer selection",()=>{
    const f=fixture();
    try{
      const a=f.make("a"),b=f.make("b"),c=f.make("c"),d=f.make("d");
      f.select(a);f.ready(a);f.select(b);f.ready(b);f.select(c);f.ready(c);
      expect(release.pruneRetired(f.home,c.root,()=>{
        f.select(d);return true;
      })).toMatchObject({removed:0});
      expect(fs.existsSync(a.root)).toBe(true);
      f.ready(d);
      fs.writeFileSync(path.join(a.root,"unexpected"),"modified");
      expect(release.pruneRetired(f.home,d.root,()=>true)).toEqual({removed:1,retained:1});
      expect(fs.existsSync(a.root)).toBe(true);
      expect(fs.existsSync(b.root)).toBe(false);
      expect(fs.existsSync(c.root)).toBe(true);
    }finally{f.close();}
  });
  it("permits an explicitly confirmed same-schema rollback with the current database intact",()=>{
    const f=fixture();
    try{
      const a=f.make("a"),b=f.make("b",{[firstMigration]:initialSql,[secondMigration]:nextSql});
      f.initDb();f.select(a);f.ready(a);f.select(b);f.failed(b);
      const previous=f.read().operationId;
      const owner=acquireRuntimeOwner(f.database);
      try{expect(()=>release.recover(f.home,"rollback",f.database,acquireRuntimeOwner)).toThrow("runtime_database_already_owned");}
      finally{owner.close();}
      expect(release.recover(f.home,"rollback",f.database,acquireRuntimeOwner)).toMatchObject({phase:"selected",revision:a.revision,requiresStart:true});
      expect(f.read().operationId).not.toBe(previous);
      expect(f.read().remote).toBe(false);
      expect(fs.realpathSync(f.current)).toBe(a.root);
      expect(f.values()).toEqual(["preserve me"]);
      f.ready(a);
      expect(release.recoveryStatus(f.home)).toMatchObject({phase:"ready",selected:"candidate"});
      expect(release.pruneRetired(f.home,a.root,()=>false)).toMatchObject({removed:0});
    }finally{f.close();}
  });
  it("rejects rollback after a new migration, permits retry without restoring the database",()=>{
    const f=fixture();
    try{
      const a=f.make("a"),b=f.make("b",{[firstMigration]:initialSql,[secondMigration]:nextSql});
      f.initDb();f.select(a);f.ready(a);f.select(b);f.failed(b);
      const db=new DatabaseSync(f.database);
      db.exec(nextSql);
      db.prepare("INSERT INTO schema_migrations VALUES (?)").run(secondMigration);
      db.prepare("INSERT INTO records(value,extra) VALUES (?,?)").run("new data","new schema");
      db.close();
      expect(()=>release.recover(f.home,"rollback",f.database,acquireRuntimeOwner)).toThrow("recovery_schema_incompatible");
      expect(f.read().phase).toBe("recovery_required");
      expect(fs.realpathSync(f.current)).toBe(b.root);
      expect(release.recover(f.home,"retry",f.database,acquireRuntimeOwner)).toMatchObject({phase:"selected",revision:b.revision});
      expect(f.values()).toEqual(["preserve me","new data"]);
      f.ready(b);
      expect(f.read().phase).toBe("ready");
    }finally{f.close();}
  });
  it("refuses rollback when an applied migration's content differs",()=>{
    const f=fixture();
    try{
      const a=f.make("a"),b=f.make("b",{[firstMigration]:initialSql+"\n-- changed"});
      f.initDb();f.select(a);f.ready(a);f.select(b);f.failed(b);
      expect(()=>release.recover(f.home,"rollback",f.database,acquireRuntimeOwner)).toThrow("recovery_schema_incompatible");
      expect(()=>release.recover(f.home,"retry",f.database,acquireRuntimeOwner)).toThrow("recovery_schema_incompatible");
      expect(f.read().phase).toBe("recovery_required");
    }finally{f.close();}
  });
  it("can retry first-install failure and recover a dead atomic activation owner",()=>{
    const f=fixture();
    try{
      const a=f.make("a");
      f.select(a);f.failed(a);
      const lock=path.join(f.home,"runtime/activation.lock");
      execFileSync(process.execPath,["-e",
        'require("fs").symlinkSync("owner-"+process.pid+"-11111111-1111-4111-8111-111111111111",process.argv[1])',lock]);
      expect(release.recoveryStatus(f.home).activationLocked).toBe(true);
      expect(release.recover(f.home,"retry",f.database,acquireRuntimeOwner)).toMatchObject({phase:"selected"});
      expect(release.recoveryStatus(f.home).activationLocked).toBe(false);
      expect(fs.existsSync(f.database)).toBe(false);
      f.ready(a);
    }finally{f.close();}
  });
  it("keeps a live activation lock and rejects live startup claims",()=>{
    const f=fixture();
    try{
      const a=f.make("a");
      f.initDb();f.select(a);release.preflight(f.home,a.root,process.pid);
      expect(()=>release.recover(f.home,"retry",f.database,acquireRuntimeOwner)).toThrow("release_startup_in_progress");
      const lock=path.join(f.home,"runtime/activation.lock");
      fs.symlinkSync("owner-"+process.pid+"-11111111-1111-4111-8111-111111111111",lock);
      expect(()=>release.recover(f.home,"retry",f.database,acquireRuntimeOwner)).toThrow("release_activation_locked");
      expect(fs.lstatSync(lock).isSymbolicLink()).toBe(true);
    }finally{f.close();}
  });
  it("does not treat a running process with a retired root in its environment as unused",async()=>{
    if(process.platform!=="darwin")return;
    const f=fixture();
    const a=f.make("a"),b=f.make("b"),c=f.make("c");
    const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{env:{...process.env,NEXUS_REPO_ROOT:a.root},stdio:"ignore"});
    try{
      await new Promise<void>((resolve,reject)=>{child.once("spawn",resolve);child.once("error",reject);});
      f.select(a);f.ready(a);f.select(b);f.ready(b);f.select(c);f.ready(c);
      expect(release.pruneRetired(f.home,c.root)).toEqual({removed:0,retained:1});
      expect(fs.existsSync(a.root)).toBe(true);
    }finally{
      const closed=new Promise<void>(resolve=>child.once("close",()=>resolve()));
      child.kill();await closed;f.close();
    }
  },30000);
});