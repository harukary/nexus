import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFile,execFileSync} from "node:child_process";
import {promisify} from "node:util";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {safeChildEnvironment} from "../config/child-env.js";
import type {HostRepository,HostUpdate} from "../storage/host-repository.js";
import type {RestartStartupOperation} from "./restart-activity.js";

const SHA=/^[a-f0-9]{40}$/;
const VERSION=/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const TAG=/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const exec=promisify(execFile);
const ACTIVE=new Set(["draining","building","restarting"]);
const identitySchema=z.object({version:z.string().min(1),revision:z.string().regex(SHA).nullable(),builtAt:z.string().datetime()}).strict();
export type BuildIdentity=z.infer<typeof identitySchema>;
const approvalSchema=z.object({
  format:z.literal(1),version:z.string().regex(/^\d+\.\d+\.\d+$/),revision:z.string().regex(SHA),
  platform:z.literal("darwin"),arch:z.literal("arm64"),nodeMajor:z.number().int().min(22),
  sha256:z.string().regex(/^[0-9a-f]{64}$/),size:z.number().int().positive(),
  tag:z.string(),releaseId:z.number().int().positive(),assetId:z.number().int().positive(),
  manifestAssetId:z.number().int().positive(),manifestSha256:z.string().regex(/^[0-9a-f]{64}$/)
}).strict();
const checkResultSchema=approvalSchema.extend({sameVersion:z.boolean().optional()}).strict();
type ReleaseApproval=z.infer<typeof approvalSchema>;
export type HostUpdateCheckOptions={allowSameVersion?:boolean|undefined;targetTag?:string|undefined};
function compareSemver(a:string,b:string):number|null{
  if(!VERSION.test(a)||!VERSION.test(b))return null;
  const pa=a.split(".").map(Number),pb=b.split(".").map(Number);
  for(let i=0;i<3;i++){
    const x=pa[i]!,y=pb[i]!;
    if(x!==y)return x>y?1:-1;
  }
  return 0;
}
export class HostMaintenanceError extends Error{
  constructor(readonly code:string,readonly statusCode=409){super(code);}
}
export function readBuildIdentity(repoRoot:string):BuildIdentity|null{
  try{
    // Do not read a previous build's manifest when running source (tsx).
    const here=fileURLToPath(import.meta.url);
    if(path.resolve(here)!==path.resolve(repoRoot,"dist/src/runtime/host-maintenance.js"))return null;
    return readBuiltManifest(repoRoot);
  }catch{return null;}
}
function readBuiltManifest(root:string):BuildIdentity|null{
  try{return identitySchema.parse(JSON.parse(fs.readFileSync(path.join(root,"dist/runtime-build.json"),"utf8")));}
  catch{return null;}
}
type Runner=(command:string,args:string[],timeout:number)=>Promise<string>;
type PreparedRelease={root:string;revision:string};
export function managedRuntimeRoot(nexusHome:string,repoRoot:string):boolean{
  try{
    const home=fs.realpathSync(nexusHome),base=path.join(home,"runtime");
    const active=path.join(base,"current"),releases=path.join(base,"releases");
    return fs.lstatSync(active).isSymbolicLink()&&fs.realpathSync(releases)===releases&&
      fs.realpathSync(active)===repoRoot&&path.dirname(repoRoot)===releases;
  }catch{return false;}
}
export class HostMaintenance{
  private checked:{state:"available"|"current"|"unavailable"|"unsupported";revision:string|null;reason:string|null;checkedAt:string;approval:ReleaseApproval|null;sameVersion:boolean}|null=null;
  private checking:{key:string;promise:Promise<unknown>}|null=null;
  private prepared:{operationId:string;release:PreparedRelease}|null=null;
  private readonly runner:Runner;
  constructor(private readonly deps:{repo:HostRepository;repoRoot:string;nexusHome:string;restartSupported:boolean;identity:BuildIdentity|null;enabled:()=>boolean;run?:Runner;managed?:()=>boolean;packaged?:()=>boolean;readPreparedIdentity?:(root:string)=>BuildIdentity|null;activatePrepared?:(release:PreparedRelease)=>void;discardPrepared?:(release:PreparedRelease,operationId:string)=>void}){
    this.runner=deps.run??(async(command,args,timeout)=>(await exec(command,args,{cwd:deps.repoRoot,env:{...safeChildEnvironment(),GIT_TERMINAL_PROMPT:"0",CI:"true"},
      timeout,maxBuffer:512*1024})).stdout.trim());
  }
  private pendingStartup: string|null=null;
  recover(startup:RestartStartupOperation|null=null){
    const op=this.deps.repo.update();
    if(!op||!ACTIVE.has(op.state))return false;
    const matches=op.state==="restarting"&&startup?.operationKind==="update"&&
      startup.scheduled&&startup.requestId===op.operationId&&this.deps.identity?.revision===op.targetRevision;
    if(!matches){
      this.deps.repo.settleUpdate(op.operationId,"interrupted","host_update_interrupted");
      return false;
    }
    // Binding is not readiness. Keep the durable execution barrier until
    // this particular startup has initialized its owned services.
    this.pendingStartup=op.operationId;
    return true;
  }
  completeStartup(){
    if(!this.pendingStartup)return;
    const op=this.deps.repo.update();
    if(op?.operationId!==this.pendingStartup||op.state!=="restarting"||
      this.deps.identity?.revision!==op.targetRevision)throw new HostMaintenanceError("update_startup_conflict");
    this.deps.repo.settleUpdate(op.operationId,"completed");
    this.pendingStartup=null;
  }
  active(){const op=this.deps.repo.update();return Boolean(op&&ACTIVE.has(op.state));}
  private managed(){return this.deps.managed?.()??managedRuntimeRoot(this.deps.nexusHome,this.deps.repoRoot);}
  private packaged(){return this.deps.packaged?.()??fs.existsSync(path.join(this.deps.repoRoot,"runtime-package.json"));}
  view(){
    const restartSupported=this.deps.restartSupported;
    const optedIn=this.deps.enabled(),managed=this.managed(),packaged=this.packaged();
    const enabled=restartSupported&&optedIn&&managed&&packaged,revision=this.deps.identity?.revision??null;
    const check=this.checked;
    const fresh=check&&Date.now()-Date.parse(check.checkedAt)<5*60_000;
    return {revision,builtAt:this.deps.identity?.builtAt??null,versionSource:this.deps.identity?"build":"source_manifest",
      restartSupported,updateSupported:Boolean(enabled&&revision),checking:Boolean(this.checking),
      updateAvailability:!enabled||!revision?"unsupported":fresh?check.state:"unchecked",
      availableRevision:fresh?check.revision:null,
      sameVersion:Boolean(fresh&&check.state==="available"&&check.sameVersion),
      updateReason:!restartSupported?"restart_supervisor_unavailable":!optedIn?"local_update_opt_in_required":!managed?"runtime_release_required":!packaged?"published_release_required":!revision?"unverified_runtime_build":fresh?check.reason:null,
      checkedAt:check?.checkedAt??null,operation:this.deps.repo.update()};
  }
  private async preflight(expected:string){
    if(!this.deps.restartSupported)throw new HostMaintenanceError("restart_supervisor_unavailable");
    if(!this.deps.enabled())throw new HostMaintenanceError("local_update_opt_in_required");
    if(!this.managed())throw new HostMaintenanceError("runtime_release_required");
    if(!this.packaged())throw new HostMaintenanceError("published_release_required");
    if(!this.deps.identity?.revision||this.deps.identity.revision!==expected)throw new HostMaintenanceError("runtime_revision_conflict");
    try{
      await this.runner("node",["scripts/runtime-package.mjs","verify",this.deps.repoRoot,expected],15000);
    }catch{throw new HostMaintenanceError("installed_package_invalid");}
  }
  async check(options:HostUpdateCheckOptions={}){
    if(this.active())throw new HostMaintenanceError("host_update_in_progress");
    const allowSameVersion=options.allowSameVersion===true;
    const targetTag=options.targetTag??null;
    if(targetTag!==null&&!TAG.test(targetTag))throw new HostMaintenanceError("invalid_host_release_tag",400);
    const key=JSON.stringify({allowSameVersion,targetTag});
    if(this.checking){
      if(this.checking.key!==key)throw new HostMaintenanceError("host_update_check_in_progress");
      await this.checking.promise;return this.view();
    }
    const work=(async()=>{
      const current=this.deps.identity?.revision??null;
      const result=(state:NonNullable<typeof this.checked>["state"],revision:string|null,reason:string|null,approval:ReleaseApproval|null=null,sameVersion=false)=>{
        this.checked={state,revision,reason,checkedAt:new Date().toISOString(),approval,sameVersion};
      };
      if(!this.view().updateSupported||!current){result("unsupported",null,"installation_unsupported");return;}
      try{
        await this.preflight(current);
        const args=["scripts/runtime-package.mjs","check",this.deps.identity!.version];
        if(allowSameVersion)args.push("--allow-same-version","--current-revision",current);
        if(targetTag!==null)args.push("--target-tag",targetTag);
        const output=await this.runner("node",args,90000);
        const parsed=checkResultSchema.nullable().parse(JSON.parse(output));
        if(!parsed||parsed.revision===current){result("current",current,null);return;}
        const {sameVersion:_ignored,...approved}=parsed;
        const cmp=compareSemver(approved.version,this.deps.identity!.version);
        if(cmp===null){result("unavailable",null,"update_check_failed");return;}
        if(cmp<0){result("unavailable",null,"host_release_downgrade_refused");return;}
        if(cmp===0){
          if(!allowSameVersion){result("current",current,null);return;}
          result("available",approved.revision,null,approved,true);
          return;
        }
        result("available",approved.revision,null,approved,false);
      }catch(error){
        const detail=error instanceof Error?`${error.message}\n${String((error as {stderr?:unknown}).stderr??"")}`:String(error);
        if(error instanceof HostMaintenanceError)result("unsupported",null,error.code);
        else if(detail.includes("host_release_downgrade_refused"))result("unavailable",null,"host_release_downgrade_refused");
        else result("unavailable",null,"update_check_failed");
      }
    })();
    this.checking={key,promise:work};
    try{await work;}finally{this.checking=null;}
    return this.view();
  }
  begin(expected:string,target:string):HostUpdate{
    const view=this.view();
    if(this.active()||this.checking)throw new HostMaintenanceError("host_update_in_progress");
    if(!view.updateSupported||view.updateAvailability!=="available"||view.revision!==expected||
      view.availableRevision!==target||!SHA.test(expected)||!SHA.test(target)||expected===target)
      throw new HostMaintenanceError("host_update_precondition_failed");
    return this.deps.repo.beginUpdate({operationId:randomUUID(),sourceRevision:expected,targetRevision:target});
  }
  private assertPhase(op:HostUpdate,state:HostUpdate["state"]){
    const current=this.deps.repo.update();
    if(current?.operationId!==op.operationId||current.state!==state)throw new HostMaintenanceError("update_operation_conflict");
  }
  async apply(op:HostUpdate):Promise<PreparedRelease>{
    this.assertPhase(op,"building");
    await this.preflight(op.sourceRevision);
    const check=this.checked;
    const fresh=check&&Date.now()-Date.parse(check.checkedAt)<5*60_000;
    const approved=fresh?check.approval:null;
    if(!approved||approved.revision!==op.targetRevision)throw new HostMaintenanceError("update_target_changed");
    // Re-fetch the immutable release, require the exact approved asset IDs
    // and digest, and expand the verified prebuilt artifact outside current.
    const root=await this.runner("node",["scripts/runtime-package.mjs","prepare-official",this.deps.nexusHome,JSON.stringify(approved),op.operationId],10*60*1000);
    if(!path.isAbsolute(root))throw new HostMaintenanceError("update_build_identity_mismatch");
    const release={root,revision:op.targetRevision};
    this.prepared={operationId:op.operationId,release};
    if((this.deps.readPreparedIdentity?this.deps.readPreparedIdentity(root):readBuiltManifest(root))?.revision!==op.targetRevision)
      throw new HostMaintenanceError("update_build_identity_mismatch");
    await this.preflight(op.sourceRevision);
    // Both wrappers point to the existing active pointer, not the candidate.
    await this.runner("bash",["scripts/install-cli.sh",this.deps.nexusHome,"preserve","preserve"],30000);
    this.assertPhase(op,"building");
    return release;
  }
  startDrain(op:HostUpdate){
    this.assertPhase(op,"building");
    this.deps.repo.settleUpdate(op.operationId,"draining");
  }
  readyToRestart(op:HostUpdate){
    this.assertPhase(op,"draining");
    this.deps.repo.settleUpdate(op.operationId,"restarting");
  }
  activate(op:HostUpdate,release:PreparedRelease){
    const current=this.deps.repo.update();
    if(current?.operationId!==op.operationId||current.state!=="restarting"||release.revision!==op.targetRevision||!this.managed())
      throw new HostMaintenanceError("update_activation_conflict");
    if(this.deps.activatePrepared)this.deps.activatePrepared(release);
    else execFileSync(process.execPath,["scripts/runtime-release.mjs","activate",this.deps.nexusHome,release.root,release.revision,this.deps.repoRoot,op.operationId],{
      cwd:this.deps.repoRoot,env:safeChildEnvironment(),timeout:15000,stdio:["ignore","pipe","pipe"]});
    this.prepared=null;
  }
  fail(operationId:string,error:unknown){
    let candidateDiscarded:boolean|null=null;
    if(this.prepared?.operationId===operationId){
      const {release}=this.prepared;
      this.prepared=null;
      try{
        if(this.deps.discardPrepared)this.deps.discardPrepared(release,operationId);
        else execFileSync(process.execPath,["scripts/runtime-release.mjs","discard-prepared",this.deps.nexusHome,release.root,release.revision,operationId],{
          cwd:this.deps.repoRoot,env:safeChildEnvironment(),timeout:15000,stdio:["ignore","pipe","pipe"]});
        candidateDiscarded=true;
      }catch{candidateDiscarded=false;}
    }
    const current=this.deps.repo.update();
    const code=error instanceof HostMaintenanceError?error.code:current?.state==="building"?"host_update_prepare_failed":"host_update_failed";
    this.deps.repo.settleUpdate(operationId,"failed",code);
    return candidateDiscarded;
  }
}
