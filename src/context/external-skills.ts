import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { safeChildEnvironment } from "../config/secret-resolver.mjs";
import { normalizeProjectRemote, ProjectCreationError } from "../projects/project-remotes.js";
import { resolveProjectDirectory } from "../projects/project-directory.js";
import { isProtectedProjectPath, isProtectedWorkspaceWritePath, readRootFileBytes, resolveWorkspaceEntry } from "../projects/workspace-reader.js";
import { assertUserSkillNameAvailable, validateSkillDefinition } from "./skill-package-management.js";

const exec = promisify(execFile);
const nameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const relativeSchema = z.string().max(1024).refine(value =>
  value === "" || (!value.includes("\\") && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && !part.includes("\0"))));
export const skillSourceSchema = z.object({
  kind: z.enum(["git", "local"]), location: z.string().min(1).max(2048), directory: relativeSchema.default(""),
}).strict();
export const skillSelectionSchema = z.object({name:nameSchema, path:relativeSchema, digest:digestSchema}).strict();
const installedSchema = z.object({
  source:skillSourceSchema, path:relativeSchema, commit:z.string().regex(/^[a-f0-9]{40,64}$/).nullable(), digest:digestSchema,
}).strict();
export type SkillSource = z.infer<typeof skillSourceSchema>;
export type SkillSelection = z.infer<typeof skillSelectionSchema>;
export type InstalledSkill = z.infer<typeof installedSchema>;
type Roots = {commonRoot:string; userRoot:string; codexHome:string};
type SourcePolicy = {localRoots:string[]|null; remoteHosts:readonly string[]};
type PreviewItem = SkillSelection & {description:string; bytes:number; files:number};
type Snapshot = {item:PreviewItem; files:Map<string,{data:Buffer; executable:boolean}>};
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 2000;
const MAX_COLLECTION_BYTES = 128 * 1024 * 1024;
const MAX_PACKAGES = 100;

export class ExternalSkillError extends Error {
  constructor(public readonly code:string, public readonly statusCode=400) { super(code); }
}
function invalid(code:string):never { throw new ExternalSkillError(code); }
function isDirectory(dir:string) {
  const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
  return Boolean(stat?.isDirectory() && !stat.isSymbolicLink());
}
function ensureDirectory(dir:string) {
  if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
  if(!isDirectory(dir))invalid("skill_source_unsafe_directory");
}
function safeSubdirectory(root:string, relative:string) {
  if(!relative)return root;
  if(isProtectedProjectPath(relative))invalid("skill_source_protected_path");
  const entry=resolveWorkspaceEntry(root,relative);
  if(!entry.stat.isDirectory())invalid("skill_source_not_directory");
  return entry.fullPath;
}

async function withSource<T>(raw:SkillSource, policy:SourcePolicy, visit:(root:string,source:SkillSource,commit:string|null)=>T):Promise<T> {
  if(raw.kind==="local"){
    const location=resolveProjectDirectory(raw.location,policy.localRoots);
    if(isProtectedProjectPath(location))invalid("skill_source_protected_path");
    return visit(safeSubdirectory(location,raw.directory),{...raw,location},null);
  }
  const input=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw.location)?"https://github.com/"+raw.location:raw.location;
  let remote:string,folderName:string;
  try { ({remoteUrl:remote,folderName}=normalizeProjectRemote(input,policy.remoteHosts)); }
  catch(error){if(error instanceof ProjectCreationError)throw new ExternalSkillError(error.code,error.statusCode);throw error;}
  if(!remote.startsWith("https://"))invalid("skill_source_https_required");
  const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"nexus-skill-source-"));
  try{
    const gitEnv={...safeChildEnvironment(),GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_TERMINAL_PROMPT:"0",GIT_LFS_SKIP_SMUDGE:"1",GH_PROMPT_DISABLED:"1"};
    const opts={cwd:tmp,env:gitEnv,timeout:90_000,maxBuffer:1024*1024};
    const gitArgs=["-c","core.hooksPath=/dev/null","-c","protocol.file.allow=never","-c","protocol.ext.allow=never","-c","http.followRedirects=false"];
    if(new URL(remote).hostname==="github.com")gitArgs.push("-c","credential.helper=!gh auth git-credential");
    try{
      await exec("git",[...gitArgs,"clone","--depth=1","--no-tags","--no-recurse-submodules","--",remote,folderName],opts);
    }catch{throw new ExternalSkillError("skill_repository_unavailable",502);}
    const root=path.join(tmp,folderName);
    const commit=(await exec("git",["-C",root,"rev-parse","HEAD"],opts)).stdout.trim();
    if(!/^[a-f0-9]{40,64}$/.test(commit))invalid("skill_repository_revision_invalid");
    return visit(safeSubdirectory(root,raw.directory),{...raw,location:remote},commit);
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}

function inspectPackage(root:string, relative:string):Snapshot {
  const dir=safeSubdirectory(root,relative);
  const name=path.basename(dir);
  if(!nameSchema.safeParse(name).success||isProtectedWorkspaceWritePath(name,true))invalid("skill_name_invalid");
  const files=new Map<string,{data:Buffer; executable:boolean}>();
  let bytes=0;
  function walk(current:string,prefix:string){
    for(const entry of fs.readdirSync(current,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      const rel=prefix+entry.name;
      if(relative==="" && rel===".git" && entry.isDirectory())continue;
      if(entry.isSymbolicLink()||isProtectedWorkspaceWritePath(rel,entry.isDirectory())||
        (entry.name.toLowerCase()==="skill.md"&&rel!=="SKILL.md"))invalid("skill_package_unsafe_file");
      if(entry.isDirectory()){walk(path.join(current,entry.name),rel+"/");continue;}
      if(!entry.isFile()||files.size>=MAX_FILES)invalid("skill_package_limit");
      const {buffer}=readRootFileBytes(dir,rel,Math.min(MAX_FILE_BYTES,MAX_BYTES-bytes));
      bytes+=buffer.length;
      files.set(rel,{data:buffer,executable:Boolean(fs.lstatSync(path.join(dir,rel)).mode&0o111)});
    }
  }
  walk(dir,"");
  const definition=files.get("SKILL.md")?.data.toString("utf8");
  if(!definition)invalid("skill_definition_missing");
  try{validateSkillDefinition(name,definition);}catch{invalid("skill_definition_invalid");}
  const description=/^description:[ \t]*(.+)$/m.exec(definition)?.[1]?.slice(0,500)??"";
  const hash=createHash("sha256");
  for(const [rel,{data,executable}] of [...files].sort(([a],[b])=>a.localeCompare(b)))hash.update(JSON.stringify([rel,data.length,executable])).update(data);
  return {item:{name,path:relative,digest:hash.digest("hex"),description,bytes,files:files.size},files};
}
function discover(root:string):string[]{
  const found:string[]=[];
  let visited=0;
  function walk(dir:string,rel:string,depth:number){
    if(++visited>4096||depth>8||found.length>=MAX_PACKAGES)invalid("skill_collection_limit");
    const entry=fs.lstatSync(path.join(dir,"SKILL.md"),{throwIfNoEntry:false});
    if(entry){found.push(rel);return;}
    for(const item of fs.readdirSync(dir,{withFileTypes:true})){
      if(!item.isDirectory()||item.isSymbolicLink()||isProtectedWorkspaceWritePath(item.name,true)||
        (item.name.startsWith(".")&&![".agents",".claude",".codex"].includes(item.name)))continue;
      walk(path.join(dir,item.name),rel?rel+"/"+item.name:item.name,depth+1);
    }
  }
  walk(root,"",0);
  return found.sort();
}
export async function previewExternalSkills(source:SkillSource,policy:SourcePolicy){
  return withSource(source,policy,(root,normalized,commit)=>{
    const items:PreviewItem[]=[];
    const rejected:string[]=[];
    let total=0;
    for(const relative of discover(root)){
      let item:PreviewItem;
      try{item=inspectPackage(root,relative).item;}catch{rejected.push(relative);continue;}
      total+=item.bytes;
      if(total>MAX_COLLECTION_BYTES)invalid("skill_collection_limit");
      items.push(item);
    }
    return {source:normalized,commit,items,rejected};
  });
}
function sourceDir(userRoot:string){return path.join(userRoot,"config","installed-skills");}
function metadataPath(userRoot:string,name:string){return path.join(sourceDir(userRoot),nameSchema.parse(name)+".json");}
export function readInstalledSkill(userRoot:string,name:string):InstalledSkill|null{
  const directory=sourceDir(userRoot);
  if(!nameSchema.safeParse(name).success || !fs.existsSync(directory))return null;
  if(!isDirectory(userRoot)||!isDirectory(path.join(userRoot,"config"))||!isDirectory(directory))invalid("skill_source_unsafe_directory");
  const file=metadataPath(userRoot,name);
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024)invalid("skill_source_metadata_invalid");
  return installedSchema.parse(JSON.parse(fs.readFileSync(file,"utf8")));
}
function prepareRoots(userRoot:string){
  ensureDirectory(userRoot);
  ensureDirectory(path.join(userRoot,"skills"));
  ensureDirectory(path.join(userRoot,"config"));
  ensureDirectory(sourceDir(userRoot));
}
function writeSnapshot(stage:string,snapshot:Snapshot){
  fs.mkdirSync(stage);
  for(const [rel,{data,executable}] of snapshot.files){
    const dest=path.join(stage,rel);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.writeFileSync(dest,data,{mode:executable?0o700:0o600,flag:"wx"});
  }
}
function installedSnapshot(roots:Roots,name:string,expected:InstalledSkill){
  if(!isDirectory(roots.userRoot)||!isDirectory(path.join(roots.userRoot,"skills")))invalid("skill_source_unsafe_directory");
  const metadata=readInstalledSkill(roots.userRoot,name);
  if(!metadata||JSON.stringify(metadata)!==JSON.stringify(expected))throw new ExternalSkillError("skill_source_revision_conflict",409);
  const snapshot=inspectPackage(path.join(roots.userRoot,"skills"),name);
  if(snapshot.item.digest!==expected.digest)throw new ExternalSkillError("installed_skill_modified",409);
  return snapshot.item;
}
export async function applyExternalSkills(input:{
  source:SkillSource; commit:string|null; selections:SkillSelection[]; update?:InstalledSkill;
},roots:Roots,policy:SourcePolicy,checkRevision:()=>void){
  return withSource(input.source,policy,(root,source,commit)=>{
    if(commit!==input.commit)throw new ExternalSkillError("skill_source_revision_conflict",409);
    if(!input.selections.length||input.selections.length>MAX_PACKAGES||
      new Set(input.selections.map(s=>s.name)).size!==input.selections.length||
      (input.update&&input.selections.length!==1))invalid("skill_selection_invalid");
    const snapshots=input.selections.map(selection=>{
      const snapshot=inspectPackage(root,selection.path);
      if(snapshot.item.name!==selection.name||snapshot.item.digest!==selection.digest)throw new ExternalSkillError("skill_source_revision_conflict",409);
      return snapshot;
    });
    if(snapshots.reduce((sum,s)=>sum+s.item.bytes,0)>MAX_COLLECTION_BYTES)invalid("skill_collection_limit");
    checkRevision();
    prepareRoots(roots.userRoot);
    for(const snapshot of snapshots){
      const name=snapshot.item.name;
      if(input.update){
        if(JSON.stringify(source)!==JSON.stringify(input.update.source)||snapshot.item.path!==input.update.path)invalid("skill_source_changed");
        installedSnapshot(roots,name,input.update);
      }else{
        assertUserSkillNameAvailable(roots,name);
        if(readInstalledSkill(roots.userRoot,name)||fs.existsSync(path.join(roots.userRoot,"skills",name)))throw new ExternalSkillError("skill_name_conflict",409);
      }
    }
    const stage=fs.mkdtempSync(path.join(sourceDir(roots.userRoot),".stage-"));
    const committed:{name:string;oldPackage:boolean;oldMetadata:boolean;newPackage:boolean;newMetadata:boolean}[]=[];
    try{
      for(const snapshot of snapshots){
        const name=snapshot.item.name;
        const dest=path.join(roots.userRoot,"skills",name);
        const meta=metadataPath(roots.userRoot,name);
        const entry=path.join(stage,name);
        fs.mkdirSync(entry);
        const prepared=path.join(entry,"new");
        const newMeta=path.join(entry,"source.new.json");
        writeSnapshot(prepared,snapshot);
        const provenance:InstalledSkill={source,path:snapshot.item.path,commit,digest:snapshot.item.digest};
        fs.writeFileSync(newMeta,JSON.stringify(provenance,null,2)+"\n",{mode:0o600,flag:"wx"});
        const state={name,oldPackage:false,oldMetadata:false,newPackage:false,newMetadata:false};
        committed.push(state);
        if(input.update){fs.renameSync(dest,path.join(entry,"old"));state.oldPackage=true;fs.renameSync(meta,path.join(entry,"source.old.json"));state.oldMetadata=true;}
        fs.renameSync(prepared,dest);state.newPackage=true;
        fs.renameSync(newMeta,meta);state.newMetadata=true;
      }
    }catch(error){
      try{
        for(const s of committed.reverse()){
          const dest=path.join(roots.userRoot,"skills",s.name),meta=metadataPath(roots.userRoot,s.name),entry=path.join(stage,s.name);
          if(s.newMetadata)fs.renameSync(meta,path.join(entry,"source.new.json"));
          if(s.newPackage)fs.renameSync(dest,path.join(entry,"new"));
          if(s.oldMetadata)fs.renameSync(path.join(entry,"source.old.json"),meta);
          if(s.oldPackage)fs.renameSync(path.join(entry,"old"),dest);
        }
      }catch{throw new ExternalSkillError("skill_source_write_uncertain",503);}
      fs.rmSync(stage,{recursive:true,force:true});
      throw error;
    }
    fs.rmSync(stage,{recursive:true,force:true});
    return snapshots.map(s=>s.item.name);
  });
}
export function uninstallExternalSkill(roots:Roots,name:string,expected:InstalledSkill){
  installedSnapshot(roots,name,expected);
  const stage=fs.mkdtempSync(path.join(sourceDir(roots.userRoot),".remove-"));
  const dest=path.join(roots.userRoot,"skills",name),meta=metadataPath(roots.userRoot,name);
  fs.renameSync(dest,path.join(stage,"package"));
  try{fs.renameSync(meta,path.join(stage,"source.json"));}
  catch(error){fs.renameSync(path.join(stage,"package"),dest);throw error;}
  fs.rmSync(stage,{recursive:true,force:true});
}
