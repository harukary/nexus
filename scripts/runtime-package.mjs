#!/usr/bin/env node
// One platform-specific Host artifact. The acquisition path is also usable as
// a standalone bootstrap, without a Git checkout or a TypeScript compiler.
// Third-party packages are not redistributed: staging installs the locked
// production dependencies from the package registry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {Readable,Transform} from "node:stream";
import {pipeline} from "node:stream/promises";

const REPO="harukary/nexus";
const API="https://api.github.com/repos/"+REPO+"/releases";
const ASSET="nexus-host-darwin-arm64";
const VERSION=/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const TAG=/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const REV=/^[0-9a-f]{40}$/;
const DIGEST=/^[0-9a-f]{64}$/;
const OPERATION=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ARCHIVE=512*1024*1024;
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const FILE="runtime-package.json";
const runtimeFiles=["bin/nexus","bin/nexusctl","scripts/run-gateway-launchd.sh","scripts/install.sh","node_modules/.bin/tsx"];
const compiledRuntimeScripts=["load-runtime-env.js"];
export const COMPILED_INSTALLER_HELPERS=Object.freeze([
  "config-cli.js","check-browser-dependency.js","migrate-context-layout.js","sync-shared-context.js",
]);
const trackedRoots=["bin","src","scripts","global","schemas","templates","docs","package.json","pnpm-lock.yaml",".pnpmfile.cjs","tsconfig.json","env.sample","LICENSE","THIRD_PARTY_NOTICES.md"];
const fail=code=>{throw Error(code);};
const positive=n=>Number.isSafeInteger(n)&&n>0;
const json=file=>JSON.parse(fs.readFileSync(file,"utf8"));
const run=(cwd,cmd,args)=>execFileSync(cmd,args,{cwd,stdio:["ignore",2,2]});
const git=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
const nodeMajor=()=>Number(process.versions.node.split(".")[0]);
const MIN_NODE_VERSION="22.13.0";
const PINNED_PNPM="pnpm@10.6.1";
export function compareVersions(a,b){
  const parse=v=>{
    const m=String(v).trim().replace(/^v/,"").match(/^(\d+)\.(\d+)\.(\d+)/);
    return m?[Number(m[1]),Number(m[2]),Number(m[3])]:null;
  };
  const pa=parse(a),pb=parse(b);
  if(!pa||!pb)return null;
  for(let i=0;i<3;i++){if(pa[i]!==pb[i])return pa[i]>pb[i]?1:-1;}
  return 0;
}
function assertPlatform(identity){
  if(identity.platform!==process.platform||identity.arch!==process.arch)fail("host_package_platform_mismatch");
  if(identity.minNodeVersion){
    const cmp=compareVersions(process.versions.node,identity.minNodeVersion);
    if(cmp===null||cmp<0)fail("host_package_platform_mismatch");
    return;
  }
  if(identity.nodeMajor!==nodeMajor())fail("host_package_platform_mismatch");
}
export function packageIdentity(value){
  if(!value||value.format!==1||!VERSION.test(value.version??"")||!REV.test(value.revision??"")||
     value.platform!=="darwin"||value.arch!=="arm64"||!Number.isSafeInteger(value.nodeMajor)||value.nodeMajor<22)
    fail("invalid_host_package_identity");
  if(value.minNodeVersion!==undefined&&compareVersions(value.minNodeVersion,"22.0.0")===null)
    fail("invalid_host_package_identity");
  const {format,version,revision,platform,arch,nodeMajor,minNodeVersion}=value;
  return minNodeVersion!==undefined?{format,version,revision,platform,arch,nodeMajor,minNodeVersion}:{format,version,revision,platform,arch,nodeMajor};
}
export function packageDescriptor(value){
  const identity=packageIdentity(value);
  if(!DIGEST.test(value.sha256??"")||!positive(value.size)||value.size>MAX_ARCHIVE)fail("invalid_host_package_descriptor");
  return {...identity,sha256:value.sha256,size:value.size};
}
function approval(value){
  const descriptor=packageDescriptor(value);
  if(value.tag!=="v"+descriptor.version||!positive(value.releaseId)||!positive(value.assetId)||
    !positive(value.manifestAssetId)||!DIGEST.test(value.manifestSha256??""))
    fail("invalid_host_release_approval");
  return {...descriptor,tag:value.tag,releaseId:value.releaseId,assetId:value.assetId,
    manifestAssetId:value.manifestAssetId,manifestSha256:value.manifestSha256};
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function verifyPackagedRoot(root,revision){
  const identity=packageIdentity(json(path.join(root,FILE)));
  assertPlatform(identity);
  const stamp=json(path.join(root,"dist/runtime-build.json"));
  if(identity.revision!==revision||stamp.revision!==revision||stamp.version!==identity.version||
     json(path.join(root,"package.json")).version!==identity.version)fail("host_package_identity_mismatch");
  for(const file of runtimeFiles)fs.accessSync(path.join(root,file),fs.constants.X_OK);
  fs.accessSync(path.join(root,"dist/src/server/index.js"),fs.constants.R_OK);
  for(const file of compiledRuntimeScripts){
    const loader=path.join(root,"dist/scripts",file);
    if(!fs.existsSync(loader)||!fs.statSync(loader).isFile())fail("host_package_runtime_script_missing:"+file);
    fs.accessSync(loader,fs.constants.R_OK);
  }
  fs.accessSync(path.join(root,"src/storage/migrations"),fs.constants.R_OK);
  return identity;
}
export function verifyTree(root){
  const real=fs.realpathSync(root);
  function walk(dir){
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const file=path.join(dir,entry.name);
      if(entry.isSymbolicLink()){
        const target=fs.readlinkSync(file);
        if(path.isAbsolute(target))fail("host_package_external_symlink");
        const resolved=fs.realpathSync(file);
        if(resolved!==real&&!resolved.startsWith(real+path.sep))fail("host_package_external_symlink");
      }else if(entry.isDirectory())walk(file);
      else if(!entry.isFile())fail("host_package_unsupported_file");
    }
  }
  walk(real);
}
export async function digestFile(file){
  const hash=createHash("sha256");let size=0;
  for await(const chunk of fs.createReadStream(file)){size+=chunk.length;hash.update(chunk);}
  return {sha256:hash.digest("hex"),size};
}
function validateArchivePaths(archive){
  // macOS bsdtar additionally rejects traversal through symlinks and parent
  // components during extraction (never use -P or insecure extraction flags).
  const listing=execFileSync("/usr/bin/tar",["-tzf",archive],{encoding:"utf8",maxBuffer:32*1024*1024});
  for(const raw of listing.split("\n")){
    if(!raw)continue;
    if(path.posix.isAbsolute(raw)||raw.split("/").includes("..")||raw.includes("\\"))fail("host_package_unsafe_archive_path");
  }
}
function hasUsablePnpm(){
  try{
    const out=execFileSync("pnpm",["--version"],{encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim();
    const m=out.match(/^(\d+)\./);
    return Boolean(m&&Number(m[1])>=10);
  }catch{return false;}
}
function installDependencies(dir){
  if(fs.lstatSync(path.join(dir,"node_modules"),{throwIfNoEntry:false}))fail("host_package_contains_dependencies");
  const installArgs=["install","--prod","--frozen-lockfile","--ignore-workspace","--package-import-method=copy"];
  try{
    if(hasUsablePnpm())run(dir,"pnpm",installArgs);
    else run(dir,"npm",["exec","--yes",PINNED_PNPM,"--",...installArgs]);
  }catch{fail("host_package_dependency_install_failed");}
}
export async function stagePackage(home,archive,input,operationId=null){
  if(operationId!==null&&!OPERATION.test(operationId))fail("invalid_release_operation");
  const descriptor=packageDescriptor(input);assertPlatform(descriptor);
  const actual=await digestFile(archive);
  if(!same(actual,{sha256:descriptor.sha256,size:descriptor.size}))fail("host_package_digest_mismatch");
  validateArchivePaths(archive);
  const base=path.join(fs.realpathSync(home),"runtime/releases");
  fs.mkdirSync(base,{recursive:true,mode:0o700});
  if(fs.realpathSync(base)!==base)fail("invalid_release_directory");
  const dir=fs.mkdtempSync(path.join(base,descriptor.revision.slice(0,12)+"-"));
  try{
    run(dir,"/usr/bin/tar",["-xzf",path.resolve(archive),"--no-same-owner","--no-same-permissions","-C",dir]);
    verifyTree(dir);
    if(!same(packageIdentity(json(path.join(dir,FILE))),packageIdentity(descriptor)))fail("host_package_identity_mismatch");
    installDependencies(dir);
    verifyTree(dir);
    if(!same(verifyPackagedRoot(dir,descriptor.revision),packageIdentity(descriptor)))fail("host_package_identity_mismatch");
    // A remote update owns this fresh, never-selected candidate. The marker
    // is consumed before activation and can never authorize deleting a
    // previously selected release.
    const marker=path.join(dir,".nexus-prepared.json");
    if(fs.lstatSync(marker,{throwIfNoEntry:false}))fail("host_package_contains_local_marker");
    if(operationId!==null)fs.writeFileSync(marker,JSON.stringify({operationId,revision:descriptor.revision})+"\n",{flag:"wx",mode:0o600});
    return dir;
  }catch(error){fs.rmSync(dir,{recursive:true,force:true});throw error;}
}
function asset(release,name){
  const entries=Array.isArray(release.assets)?release.assets.filter(a=>a.name===name):[];
  const a=entries[0];
  if(entries.length!==1||!positive(a.id)||a.state!=="uploaded"||!positive(a.size)||
     !/^sha256:[0-9a-f]{64}$/.test(a.digest??"")||
     a.browser_download_url!=="https://github.com/"+REPO+"/releases/download/"+release.tag_name+"/"+name)
    fail("invalid_host_release_asset");
  return a;
}
async function downloadResponse(url,timeout=30000){
  // No Authorization or host configuration is sent. Follow only HTTPS
  // redirects to GitHub's release asset origins.
  for(let n=0;n<5;n++){
    const u=new URL(url);
    if(u.protocol!=="https:"||u.username||u.password||
      !["api.github.com","github.com","release-assets.githubusercontent.com","objects.githubusercontent.com"].includes(u.hostname))
      fail("host_release_download_origin");
    const response=await fetch(u,{redirect:"manual",signal:AbortSignal.timeout(timeout),headers:{Accept:"application/octet-stream"}});
    if([301,302,303,307,308].includes(response.status)){
      const location=response.headers.get("location");await response.body?.cancel();
      if(!location)fail("host_release_download_redirect");
      url=new URL(location,u).href;continue;
    }
    if(!response.ok){await response.body?.cancel();fail("host_release_download_failed");}
    return response;
  }
  fail("host_release_download_redirect");
}
async function smallAsset(a){
  if(a.size>65536)fail("host_release_manifest_too_large");
  const response=await downloadResponse(a.browser_download_url);
  const chunks=[];let length=0;
  for await(const chunk of response.body){length+=chunk.length;if(length>a.size)fail("host_release_manifest_size");chunks.push(Buffer.from(chunk));}
  const bytes=Buffer.concat(chunks);
  if(bytes.length!==a.size||"sha256:"+createHash("sha256").update(bytes).digest("hex")!==a.digest)
    fail("host_release_manifest_digest");
  return JSON.parse(bytes.toString("utf8"));
}
// Read before installing: a mismatching Node.js cannot even resolve the release.
export async function requiredNodeRequirement(){
  const url="https://github.com/"+REPO+"/releases/latest/download/"+ASSET+".json";
  const response=await downloadResponse(url);
  const value=await response.json();
  if(typeof value.minNodeVersion==="string"&&compareVersions(value.minNodeVersion,"22.0.0")!==null)
    return "min:"+value.minNodeVersion;
  if(!Number.isSafeInteger(value.nodeMajor))fail("invalid_host_package_identity");
  return "exact:"+value.nodeMajor;
}
export async function requiredNodeMajor(){
  const url="https://github.com/"+REPO+"/releases/latest/download/"+ASSET+".json";
  const response=await downloadResponse(url);
  const value=await response.json();
  if(!Number.isSafeInteger(value.nodeMajor))fail("invalid_host_package_identity");
  return value.nodeMajor;
}
export async function resolveOfficialRelease(tag=null){
  if(tag!==null&&!TAG.test(tag))fail("invalid_host_release_tag");
  const response=await fetch(API+(tag?"/tags/"+tag:"/latest"),{
    redirect:"error",signal:AbortSignal.timeout(30000),headers:{Accept:"application/vnd.github+json"}
  });
  if(!response.ok)fail("stable_release_unavailable");
  const release=await response.json();
  if(release.draft!==false||release.prerelease!==false||release.immutable!==true||!positive(release.id)||
    typeof release.tag_name!=="string"||!VERSION.test(release.tag_name.slice(1))||!release.tag_name.startsWith("v")||
    (tag&&tag!==release.tag_name))fail("host_release_not_immutable_stable");
  const archive=asset(release,ASSET+".tar.gz"),manifest=asset(release,ASSET+".json");
  const descriptor=packageDescriptor(await smallAsset(manifest));
  assertPlatform(descriptor);
  if(descriptor.size!==archive.size||"sha256:"+descriptor.sha256!==archive.digest||"v"+descriptor.version!==release.tag_name)
    fail("host_release_manifest_mismatch");
  return approval({...descriptor,tag:release.tag_name,releaseId:release.id,assetId:archive.id,
    manifestAssetId:manifest.id,manifestSha256:manifest.digest.slice(7)});
}
export function isNewerVersion(candidate,current){
  if(!VERSION.test(candidate)||!VERSION.test(current))fail("invalid_host_version");
  const a=candidate.split(".").map(Number),b=current.split(".").map(Number);
  for(let i=0;i<3;i++){if(a[i]!==b[i])return a[i]>b[i];}
  return false;
}
export function parseCheckArgs(args){
  if(args.length<1)fail("invalid_host_check_args");
  const currentVersion=args[0];
  let allowSameVersion=false,currentRevision=null,targetTag=null;
  const seen=new Set();
  for(let i=1;i<args.length;i++){
    const flag=args[i];
    if(seen.has(flag))fail("invalid_host_check_args");
    seen.add(flag);
    if(flag==="--allow-same-version")allowSameVersion=true;
    else if(flag==="--current-revision"&&i+1<args.length)currentRevision=args[++i];
    else if(flag==="--target-tag"&&i+1<args.length)targetTag=args[++i];
    else fail("invalid_host_check_args");
  }
  if(!VERSION.test(currentVersion??""))fail("invalid_host_version");
  if(currentRevision!==null&&!REV.test(currentRevision))fail("invalid_host_revision");
  if(targetTag!==null&&!TAG.test(targetTag))fail("invalid_host_release_tag");
  if(allowSameVersion&&!currentRevision)fail("current_revision_required");
  if(targetTag!==null&&isNewerVersion(currentVersion,targetTag.slice(1)))fail("host_release_downgrade_refused:"+currentVersion);
  return {currentVersion,allowSameVersion,currentRevision,targetTag};
}
export function evaluateOfficialRelease(release,currentVersion,{allowSameVersion=false,currentRevision=null,targetTag=null}={}){
  if(!VERSION.test(currentVersion??""))fail("invalid_host_version");
  if(currentRevision!==null&&!REV.test(currentRevision))fail("invalid_host_revision");
  if(targetTag!==null&&!TAG.test(targetTag))fail("invalid_host_release_tag");
  if(isNewerVersion(release.version,currentVersion))return release;
  if(isNewerVersion(currentVersion,release.version)){
    if(allowSameVersion||targetTag!==null)fail("host_release_downgrade_refused:"+currentVersion);
    return null;
  }
  if(!allowSameVersion)return null;
  if(!currentRevision)fail("current_revision_required");
  if(release.revision===currentRevision)return null;
  return {...release,sameVersion:true};
}
export async function prepareOfficial(home,input,operationId=null){
  const approved=approval(input);
  const observed=await resolveOfficialRelease(approved.tag);
  if(!same(approved,observed))fail("host_release_approval_changed");
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-download-"));
  try{
    const file=path.join(temp,ASSET+".tar.gz");
    const response=await downloadResponse("https://github.com/"+REPO+"/releases/download/"+approved.tag+"/"+ASSET+".tar.gz",300000);
    let bytes=0;
    const bounded=new Transform({transform(chunk,_encoding,done){
      bytes+=chunk.length;
      if(bytes>approved.size)done(Error("host_package_size_mismatch"));else done(null,chunk);
    }});
    await pipeline(Readable.fromWeb(response.body),bounded,fs.createWriteStream(file,{flags:"wx",mode:0o600}));
    return await stagePackage(home,file,approved,operationId);
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
export function copyPackagedRuntimeScripts(built,payload){
  fs.mkdirSync(path.join(payload,"dist/scripts"),{recursive:true});
  // New archives include the installer helper; archived versions retain their
  // own compatible installer and are still readable by verifyPackagedRoot.
  for(const file of [...compiledRuntimeScripts,...COMPILED_INSTALLER_HELPERS])
    fs.copyFileSync(path.join(built,"dist/scripts",file),path.join(payload,"dist/scripts",file));
}
export async function pack(output,root=ROOT){
  if(process.platform!=="darwin"||process.arch!=="arm64"||nodeMajor()<22)fail("unsupported_host_package_builder");
  const revision=git(root,"rev-parse","HEAD");
  if(git(root,"status","--porcelain=v1","--untracked-files=normal"))fail("host_package_source_not_clean");
  const out=path.resolve(output);fs.mkdirSync(out,{recursive:true});
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-pack-"));
  try{
    const {prepare}=await import("./runtime-release.mjs");
    const home=path.join(temp,"build");fs.mkdirSync(home);
    const built=prepare(home,revision,"local",root);
    const payload=path.join(temp,"payload");fs.mkdirSync(payload);
    const tracked=path.join(temp,"tracked.tar");
    run(built,"git",["archive","--format=tar","--output="+tracked,revision,...trackedRoots]);
    run(payload,"/usr/bin/tar",["-xf",tracked,"-C",payload]);
    fs.mkdirSync(path.join(payload,"dist"));
    fs.cpSync(path.join(built,"dist/src"),path.join(payload,"dist/src"),{recursive:true});
    copyPackagedRuntimeScripts(built,payload);
    fs.copyFileSync(path.join(built,"dist/runtime-build.json"),path.join(payload,"dist/runtime-build.json"));
    const identity=packageIdentity({format:1,version:json(path.join(payload,"package.json")).version,revision,
      platform:process.platform,arch:process.arch,nodeMajor:nodeMajor(),minNodeVersion:MIN_NODE_VERSION});
    fs.writeFileSync(path.join(payload,FILE),JSON.stringify(identity)+"\n");
    run(payload,"pnpm",["install","--prod","--frozen-lockfile","--package-import-method=copy"]);
    verifyTree(payload);verifyPackagedRoot(payload,revision);
    run(payload,process.execPath,["--input-type=module","-e","await import('fastify'); await import('tsx'); await import('node:sqlite')"]);
    // The install above only proves the locked dependencies load.
    fs.rmSync(path.join(payload,"node_modules"),{recursive:true,force:true});
    const archive=path.join(temp,ASSET+".tar.gz");
    run(payload,"/usr/bin/tar",["-czf",archive,"-C",payload,"."]);
    const descriptor=packageDescriptor({...identity,...await digestFile(archive)});
    const destination=path.join(out,ASSET+".tar.gz");
    fs.copyFileSync(archive,destination);
    fs.writeFileSync(path.join(out,ASSET+".json"),JSON.stringify(descriptor,null,2)+"\n");
    return {archive:destination,...descriptor};
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
export async function installOfficial(home,release,install){
  const current=path.join(home,"runtime","current");
  const selected=fs.lstatSync(current,{throwIfNoEntry:false});
  if(selected&&!fs.existsSync(path.join(current,"package.json")))fail("invalid_active_release_pointer");
  const installed=selected?json(path.join(current,"package.json")).version:null;
  // Going back is only allowed through release recovery, which checks the database.
  if(installed&&isNewerVersion(installed,release.version))fail("host_release_downgrade_refused:"+installed);
  const created=fs.mkdirSync(home,{recursive:true,mode:0o700})!==undefined;
  try{
    await install();
  }catch(error){
    // Nothing was selected yet, so a home made by this run can be removed and the install retried.
    if(created&&!fs.lstatSync(current,{throwIfNoEntry:false}))fs.rmSync(home,{recursive:true,force:true});
    throw error;
  }
}
async function main(){
  const [cmd,...args]=process.argv.slice(2);
  if(cmd==="pack"&&args.length<=1)console.log(JSON.stringify(await pack(args[0]??path.join(ROOT,"tmp/host-package"))));
  else if(cmd==="required-node"&&!args.length)console.log(await requiredNodeMajor());
  else if(cmd==="required-node-requirement"&&!args.length)console.log(await requiredNodeRequirement());
  else if(cmd==="verify"&&args.length===2)console.log(JSON.stringify(verifyPackagedRoot(args[0],args[1])));
  else if(cmd==="stage"&&args.length===3)console.log(await stagePackage(args[0],args[1],json(args[2])));
  else if(cmd==="check"&&args.length>=1){
    const opts=parseCheckArgs(args);
    const release=await resolveOfficialRelease(opts.targetTag);
    console.log(JSON.stringify(evaluateOfficialRelease(release,opts.currentVersion,opts)));
  }else if(cmd==="prepare-official"&&args.length===3)console.log(await prepareOfficial(args[0],JSON.parse(args[1]),args[2]));
  else if(cmd==="install"&&args.length>=1){
    const home=path.resolve(args[0]);
    const release=await resolveOfficialRelease();
    await installOfficial(home,release,async()=>{
      const candidate=await prepareOfficial(home,release);
      run(candidate,"bash",[path.join(candidate,"scripts/install.sh"),...args.slice(1),"--home",home,"--release-root",candidate]);
    });
  }else fail("Usage: runtime-package.mjs pack [OUT] | verify ROOT REV | stage HOME ARCHIVE DESCRIPTOR | check VERSION [--allow-same-version --current-revision SHA] [--target-tag vX.Y.Z] | prepare-official HOME APPROVAL OPERATION | install HOME [INSTALL OPTIONS] | required-node");
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  // Allow module evaluation to finish before pack imports runtime-release.
  main().catch(error=>{console.error(error);process.exitCode=1;});
}
