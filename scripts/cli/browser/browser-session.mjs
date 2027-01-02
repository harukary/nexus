import fs from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { z } from "zod";
import { safeChildEnvironment } from "../../../src/config/secret-resolver.mjs";
import { AGENT_BROWSER_VERSION, resolveAgentBrowser } from "./agent-browser-runtime.mjs";
import { ChromeProfiles, privateDir, withLock, validateProfileId } from "./chrome-profiles.mjs";
import { browserFail, BrowserError, browserSessionIdentity } from "./browser-scope.mjs";
import { safePageData, sanitizeBrowserResult } from "./browser-command.mjs";
import { artifactDestination, browserFileScope, confirmArtifact, resolveUploadFile, verifyUploadFile } from "./browser-files.mjs";

const targetSchema=z.string().regex(/^[0-9a-f]{32}$/i);
export const BROWSER_TAB_IDLE_MS=60*60_000;
const ownerId=z.string().min(1).max(200).regex(/^[^\s\x00-\x1f]+$/);
const scopeSchema=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("manual"),name:z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)}).strict(),
  z.object({kind:z.literal("thread"),workspaceId:z.literal("default"),conversationId:ownerId}).strict(),
  z.object({kind:z.literal("execution"),workspaceId:z.literal("default"),conversationId:ownerId,executionId:ownerId}).strict()
]);
const stateSchema=z.object({
  version:z.literal(1), session:z.string().regex(/^s[0-9a-f]{32}$/),
  daemonSession:z.string().regex(/^s[0-9a-f]{32}$/),
  profile:z.string().nullable(), domains:z.string().nullable(),
  phase:z.enum(["opening","ready","uncertain","closing"]),
  generation:z.string().uuid().nullable(), daemonPid:z.number().int().positive().nullable(),
  daemonStart:z.string().min(1).max(80).nullable(),
  pendingTarget:z.boolean(),idleClose:z.union([targetSchema,z.literal("session")]).optional(),
  // Old pre-cutover records without a scope are never automatically operated on.
  scope:scopeSchema.optional(),lastUsedAt:z.number().int().nonnegative().default(0),
  throttled:z.boolean().default(false),
  targets:z.array(targetSchema).max(33), active:targetSchema.nullable(),
  targetLastUsedAt:z.record(targetSchema,z.number().int().nonnegative()).optional()
}).strict().refine(s=>new Set(s.targets).size===s.targets.length&&(!s.active||s.targets.includes(s.active))&&
  (s.profile!==null||s.generation===null)&&(!s.profile||s.domains===null)&&
  Object.keys(s.targetLastUsedAt??{}).every(id=>s.targets.includes(id)));
const MAX_RESULT=768*1024;
const newDaemonSession=()=>"s"+randomUUID().replaceAll("-","");

/** The path inside another release of this installation, or null. */
function releaseRelative(actual,home){
  const releases=path.join(home,"runtime","releases")+path.sep;
  if(!actual.startsWith(releases))return null;
  return actual.slice(releases.length).split(path.sep).slice(1).join("/");
}
/** A daemon outlives a Nexus update, so it may run from an earlier release of
 * this installation. Accept that only for the same pinned package path. */
export function isPinnedExecutable(actual,executable,home){
  const pinned=fs.realpathSync(executable);
  if(actual===pinned)return true;
  const at=pinned.lastIndexOf(path.sep+"node_modules"+path.sep+".pnpm"+path.sep);
  return at>=0&&releaseRelative(actual,home)===pinned.slice(at+1);
}
/** The agent-browser version of a binary installed by any managed release. */
export function releaseAgentBrowserVersion(actual,home){
  const match=releaseRelative(actual,home)?.match(
    /^node_modules\/\.pnpm\/@agent-browser\+cli-([a-z0-9-]+)@(\d+\.\d+\.\d+)\/node_modules\/@agent-browser\/cli-\1\/bin\/agent-browser[a-z0-9.-]*$/);
  return match?.[2]??null;
}
/** OS identity of a process: the start binds a PID, so a reused PID differs. */
function processIdentity(pid){
  try{
    if(process.platform==="linux"){
      const stat=fs.readFileSync("/proc/"+pid+"/stat","utf8");
      const start=stat.slice(stat.lastIndexOf(")")+2).split(/\s+/)[19];
      const executable=fs.readlinkSync("/proc/"+pid+"/exe");
      return start?{start,executable}:null;
    }
    const ps=field=>spawnSync("/bin/ps",["-ww","-p",String(pid),"-o",field+"="],{
      env:{LC_ALL:"C",TZ:"UTC"},encoding:"utf8",timeout:3000,maxBuffer:4096
    });
    const start=ps("lstart"),comm=ps("comm");
    if(start.status!==0||comm.status!==0)return null;
    const identity={start:start.stdout.trim(),executable:comm.stdout.trim()};
    return identity.start&&identity.executable?identity:null;
  }catch{return null;}
}
/** Agent-browser's session info identifies the daemon. Bind that PID to its
 * OS start identity and the pinned executable, so a reused PID is not ownership. */
function daemonStart(pid,executable,home){
  try{
    const identity=processIdentity(pid);
    return identity&&isPinnedExecutable(fs.realpathSync(identity.executable),executable,home)?identity.start:null;
  }catch{return null;}
}

function readState(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||stat.nlink!==1||stat.size>65536)
    browserFail("BROWSER_STATE_INVALID","Invalid private session metadata.");
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const actual=fs.fstatSync(fd);
    if(!actual.isFile()||actual.ino!==stat.ino||actual.dev!==stat.dev||actual.size>65536)browserFail("BROWSER_STATE_INVALID","Session metadata changed.");
    try{return stateSchema.parse(JSON.parse(fs.readFileSync(fd,"utf8")));}
    catch{browserFail("BROWSER_STATE_INVALID","Invalid session metadata; no action was executed.");}
  }finally{fs.closeSync(fd);}
}
function targetActivity(state,now=Date.now()) {
  const previous=state.targetLastUsedAt??{};
  state.targetLastUsedAt=Object.fromEntries(state.targets.map(id=>[id,previous[id]??now]));
  return state.targetLastUsedAt;
}
function saveState(file,state) {
  targetActivity(state);
  const body=JSON.stringify(stateSchema.parse(state))+"\n";
  const temp=file+"."+randomUUID();
  const fd=fs.openSync(temp,"wx",0o600);
  try{
    try{fs.writeFileSync(fd,body);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(temp,file);
  }finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
}
function createConfig(file) {
  try{fs.writeFileSync(file,"{}\n",{flag:"wx",mode:0o600});}
  catch(e){if(e.code!=="EEXIST")throw e;}
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||stat.size!==3||fs.readFileSync(file,"utf8")!=="{}\n")
    browserFail("BROWSER_CONFIG_INVALID","Managed agent-browser configuration changed.");
}
function runNative(executable,args,stdin,timeout=90_000) {
  return new Promise((resolve,reject)=>{
    const child=execFile(executable,args,{
      env:safeChildEnvironment(),encoding:"utf8",timeout,maxBuffer:MAX_RESULT,windowsHide:true
    },(err,stdout)=>{
      if(err&&(err.killed||err.signal||typeof err.code!=="number")){
        reject(new BrowserError("BROWSER_OUTCOME_UNCERTAIN","The browser command did not return a confirmed result. Do not replay it."));return;
      }
      try{resolve(JSON.parse(stdout));}
      catch{reject(new BrowserError("BROWSER_OUTCOME_UNCERTAIN","The browser returned an unrecognized response. Do not replay the action."));}
    });
    child.stdin.on("error",()=>{});
    child.stdin.end(stdin);
  });
}
function errorFor(reply) {
  const code=typeof reply?.code==="string"&&/^[a-zA-Z0-9_-]{1,60}$/.test(reply.code)?reply.code:null;
  if(code==="tab_gone"||String(reply?.error??"").startsWith("tab_gone:"))
    return new BrowserError("tab_gone","The pinned target is gone. Use an explicit tab new or switch to another owned target.");
  // Upstream error messages can contain arbitrary page data and echoed inputs.
  return new BrowserError(code??"BROWSER_ACTION_FAILED","agent-browser rejected the operation. Inspect the owned tab and do not automatically replay a mutation.");
}
function safeTarget(value) {
  if(!targetSchema.safeParse(value).success)browserFail("BROWSER_TARGET_UNVERIFIED","The browser did not confirm a valid target identity.");
  return value;
}
function prepareSession(identity,create) {
  if(!["darwin","linux"].includes(process.platform))browserFail("BROWSER_PLATFORM_UNSUPPORTED","The managed Browser CLI currently supports macOS and Linux.");
  const root=path.join(identity.home,"browser");
  if(!privateDir(root,create))return null;
  const sessions=path.join(root,"sessions");
  if(!privateDir(sessions,create))return null;
  const dir=path.join(sessions,identity.session);
  if(!privateDir(dir,create))return null;
  return {dir,file:path.join(dir,"state.json"),config:path.join(dir,"agent-browser.json"),lock:path.join(dir,"session.lock")};
}

/** The daemon owns routing and refs. Nexus records only the daemon generation
 * and the explicit Target IDs created by this owner, not another CDP engine. */
export class BrowserSession {
  constructor(identity,options,scope) {
    this.identity=identity;
    this.options=options;
    this.scope=scope;
  }
  async execute(command,batchSteps,authorize) {
    const files=prepareSession(this.identity,command.cmd==="open");
    if(!files){
      if(command.cmd==="status"||command.cmd==="close")return {status:"absent",session:this.identity.session};
      browserFail("BROWSER_SESSION_MISSING","Open a page explicitly in this scope first.");
    }
    return withLock(files.lock,async()=>{
      this.files=files;
      await authorize?.();
      this.state=readState(files.file);
      if(this.state&&(this.state.session!==this.identity.session||this.state.profile!==this.options.profile||
        (this.state.scope&&browserSessionIdentity(this.identity.home,this.state.scope,this.state.profile).session!==this.identity.session)))
        browserFail("BROWSER_SCOPE_CONFLICT","Session metadata belongs to a different scope or profile.");
      if(this.state&&this.options.domains!==undefined&&this.options.domains!==this.state.domains)
        browserFail("BROWSER_DOMAIN_POLICY_CHANGED","Close the existing session before changing its domain policy.");
      if(!this.state&&command.cmd!=="open"){
        if(command.cmd==="status"||command.cmd==="close")return {status:"absent",session:this.identity.session};
        browserFail("BROWSER_SESSION_MISSING","Open a page explicitly in this scope first.");
      }
      if(this.state&&!this.state.scope&&command.cmd!=="status"&&command.cmd!=="close"){
        this.state.scope=this.scope;
        this.state.lastUsedAt=Date.now();
        this.save();
      }
      createConfig(files.config);
      this.executable=await resolveAgentBrowser();
      this.manager=this.options.profile?new ChromeProfiles(this.identity.home):null;
      if(command.cmd==="status")return this.status();
      if(command.cmd==="close")return this.close();
      if(!this.state)return this.open(command);
      const stale=this.staleDaemon();
      if(stale)browserFail("BROWSER_DAEMON_STALE","This session still runs agent-browser "+stale.version+"; this host uses "+AGENT_BROWSER_VERSION+". Run nexus browser close, then open again.");
      if(command.cmd==="recover")return this.recover();
      if(this.state.phase!=="ready")browserFail("BROWSER_OUTCOME_UNCERTAIN","The previous session operation is unconfirmed. Use recover to inspect an existing binding, or close explicitly.");
      await this.verifyRuntime();
      return this.operate(command,batchSteps);
    });
  }
  save(){saveState(this.files.file,this.state);}
  touch(target){
    if(target&&this.state.targets.includes(target))targetActivity(this.state)[target]=Date.now();
    this.state.lastUsedAt=Date.now();this.save();
  }
  async raw(args,{stdin,metadata=false}={}) {
    const globals=["--config",this.files.config,"--namespace",this.identity.namespace,"--session",this.state.daemonSession,"--json"];
    if(!metadata){
      globals.push("--content-boundaries","--max-output","20000","--no-auto-dialog","--idle-timeout","0","--no-auto-connect");
      if(this.state.domains)globals.push("--allowed-domains",this.state.domains);
      if(this.manager){
        if(!this.port)browserFail("BROWSER_SESSION_LOST","No verified Chrome connection is available.");
        globals.push("--cdp",String(this.port),"--pin-tab");
      }
    }
    const timeout=this.maintenanceDeadline?Math.min(10_000,this.maintenanceDeadline-Date.now()):90_000;
    if(timeout<=0)browserFail("BROWSER_MAINTENANCE_LIMIT","Maintenance reached its time budget; no further action was issued.");
    return runNative(this.executable,[...globals,...args],stdin,timeout);
  }
  async run(args,options) {
    const reply=await this.raw(args,options);
    if(reply?.success!==true||!reply.data||typeof reply.data!=="object")throw errorFor(reply);
    return reply.data;
  }
  async info(){
    const data=await this.run(["session","info"],{metadata:true});
    if(data.session!==this.state.daemonSession||data.namespace!==this.identity.namespace||typeof data.active!=="boolean")
      browserFail("BROWSER_SESSION_UNVERIFIED","agent-browser did not verify this session.");
    if(data.active&&(data.version!==AGENT_BROWSER_VERSION||!Number.isSafeInteger(data.pid)||data.pid<=0||data.runtime?.backgroundPid!==data.pid))
      browserFail("BROWSER_SESSION_UNVERIFIED","agent-browser daemon identity could not be verified.");
    if(data.active){
      data.start=daemonStart(data.pid,this.executable,this.identity.home);
      if(!data.start)browserFail("BROWSER_SESSION_UNVERIFIED","The daemon process identity could not be verified.");
    }
    return data;
  }
  matchesDaemon(info){
    return info.active&&info.pid===this.state.daemonPid&&info.start===this.state.daemonStart;
  }
  /** The recorded daemon, when an earlier release left it running another
   * agent-browser version. The current CLI must not talk to it. */
  staleDaemon(){
    if(!this.state?.daemonPid)return null;
    const identity=processIdentity(this.state.daemonPid);
    if(!identity||identity.start!==this.state.daemonStart)return null;
    const version=releaseAgentBrowserVersion(identity.executable,this.identity.home);
    if(!version||version===AGENT_BROWSER_VERSION)return null;
    return {version,executable:identity.executable,pid:this.state.daemonPid};
  }
  /** Stop a stale daemon with the binary which started it. Owned tabs in the
   * shared Chrome are then reconciled by the normal close path. */
  async retireStaleDaemon(){
    const stale=this.staleDaemon();
    if(!stale)return;
    if(!fs.existsSync(stale.executable))
      browserFail("BROWSER_DAEMON_STALE","The session daemon (PID "+stale.pid+", agent-browser "+stale.version+") belongs to a removed release. Quit that process, then close this session.");
    const current=this.executable;
    this.executable=stale.executable;
    try{
      const info=await this.run(["session","info"],{metadata:true});
      if(info.session!==this.state.daemonSession||info.namespace!==this.identity.namespace||info.pid!==stale.pid)
        browserFail("BROWSER_SESSION_UNVERIFIED","The earlier daemon did not verify this session. Nothing was closed.");
      await this.run(["close"],{metadata:true});
    }finally{this.executable=current;}
    for(let i=0;processIdentity(stale.pid)?.start===this.state.daemonStart;i++){
      if(i>=50)browserFail("BROWSER_SESSION_UNVERIFIED","The earlier session daemon did not exit.");
      await sleep(100);
    }
  }
  async status(){
    const stale=this.staleDaemon();
    if(stale)return {session:this.identity.session,profile:this.state.profile,status:"stale",daemonVersion:stale.version,expectedVersion:AGENT_BROWSER_VERSION,activeTarget:this.state.active,targetCount:this.state.targets.length,daemonActive:true,throttled:this.state.throttled};
    const data=await this.info();
    let status=this.state.phase;
    if(status==="ready"&&(!this.matchesDaemon(data)||data.runtime?.browserLaunched!==true))status="lost";
    if(status==="ready"&&this.manager){
      try{const lease=await this.manager.acquire(this.options.profile,this.identity.session);if(lease.generation!==this.state.generation)status="lost";}
      catch{status="lost";}
    }
    return {session:this.identity.session,profile:this.state.profile,status,activeTarget:this.state.active,targetCount:this.state.targets.length,daemonActive:data.active,throttled:this.state.throttled};
  }
  async verifyRuntime(){
    const data=await this.info();
    if(!this.matchesDaemon(data)||data.runtime?.browserLaunched!==true)
      browserFail("BROWSER_SESSION_LOST","The session daemon changed or stopped. Close or reconcile it before reopening.");
    if(this.manager){
      const lease=await this.manager.acquire(this.options.profile,this.identity.session);
      if(lease.generation!==this.state.generation)browserFail("BROWSER_SESSION_LOST","The managed Chrome generation changed.");
      this.port=lease.port;
    }
  }
  async tabs(){
    const data=await this.run(["tab","list"]);
    if(!Array.isArray(data.tabs))browserFail("BROWSER_TARGET_UNVERIFIED","Could not verify the current browser target.");
    return data.tabs;
  }
  owns(target){
    if(!this.state.targets.includes(target))browserFail("BROWSER_TARGET_FOREIGN","That target is not owned by this Browser session.");
  }
  async active(){
    const target=this.state.active;
    if(!target)browserFail("tab_gone","There is no bound target. Use tab new or switch to an owned target.");
    const tabs=await this.tabs();
    if(!tabs.some(t=>t.targetId===target))browserFail("tab_gone","The bound target is gone. Use tab new or switch to an owned target.");
    if(!tabs.some(t=>t.targetId===target&&t.active===true))browserFail("BROWSER_TARGET_UNVERIFIED","The active target does not match the owned binding.");
    return target;
  }
  async live(target){
    this.owns(target);
    await this.run(["tab","keep","live",target]);
  }
  async recordTarget(data){
    const target=safeTarget(data.targetId);
    if(!this.state.targets.includes(target)){
      if(this.state.targets.length>=32)browserFail("BROWSER_TARGET_LIMIT","Close an owned tab before creating another.");
      this.state.targets.push(target);
    }
    this.state.active=target;
    this.state.pendingTarget=false;
    this.save();
    await this.active();
    await this.live(target);
    return target;
  }
  async open(command){
    this.state={version:1,session:this.identity.session,daemonSession:newDaemonSession(),profile:this.options.profile,domains:this.options.domains??null,
      phase:"opening",generation:null,daemonPid:null,daemonStart:null,pendingTarget:false,
      scope:this.scope,lastUsedAt:Date.now(),throttled:false,targets:[],active:null};
    if((await this.info()).active)browserFail("BROWSER_SESSION_UNVERIFIED","A new daemon identity is already active. No browser action was executed.");
    this.save();
    if(this.manager){
      const lease=await this.manager.acquire(this.options.profile,this.identity.session,{start:true});
      this.state.generation=lease.generation;this.port=lease.port;this.save();
    }
    // Confirm ownership of a blank tab before any navigation, including in
    // the isolated anonymous browser. A page may create additional targets.
    this.state.pendingTarget=true;this.save();
    const initial=await this.run(["open","about:blank"]);
    const info=await this.info();
    if(!info.active||info.runtime?.browserLaunched!==true)browserFail("BROWSER_SESSION_UNVERIFIED","The browser session failed to start.");
    this.state.daemonPid=info.pid;
    this.state.daemonStart=info.start;
    await this.recordTarget(initial);
    const result=command.argv[1]==="about:blank"?initial:await this.run(command.argv);
    await this.active();await this.verifyRuntime();
    this.state.phase="ready";this.touch(this.state.active);
    return {session:this.identity.session,data:safePageData(command,result)};
  }
  async runBatch(batchSteps){
    // Attached Chrome uses upstream strict pinning and the native batch.
    // Anonymous Chrome can auto-select a page-created popup. Check the
    // binding between steps before allowing a further operation.
    if(this.manager){
      return this.raw(["batch","--bail","--omit-command"],{stdin:JSON.stringify(batchSteps.map(s=>s.argv))});
    }
    const steps=[];
    for(const [index,step] of batchSteps.entries()){
      await this.active();
      const reply=await this.raw(step.argv);
      await this.active();
      if(reply?.success!==true){
        steps.push({index,success:false,code:reply?.code,error:reply?.error});
        break;
      }
      steps.push({index,success:true,result:reply.data});
    }
    return steps;
  }
  async operate(command,batchSteps){
    const [cmd,op,arg,extra]=command.argv;
    if(cmd==="tab"&&op==="list"){
      const tabs=(await this.tabs()).filter(t=>this.state.targets.includes(t.targetId));
      await this.verifyRuntime();
      return {session:this.identity.session,data:{tabs:sanitizeBrowserResult(tabs)}};
    }
    // Mark the session active before sending any live command. The same lock
    // prevents maintenance from racing a long wait, batch or page mutation.
    this.state.throttled=false;this.state.lastUsedAt=Date.now();this.save();
    if(cmd==="tab"&&op==="new"&&this.state.targets.length>=32)
      browserFail("BROWSER_TARGET_LIMIT","Close an owned tab before creating another.");
    let tabTarget=null;
    if(cmd==="tab"&&op!=="new"){
      tabTarget=op==="close"?(arg??this.state.active):op==="keep"?(extra??this.state.active):op;
      if(!tabTarget)browserFail("tab_gone","There is no bound target.");
      this.owns(tabTarget);
      if(!(await this.tabs()).some(t=>t.targetId===tabTarget))browserFail("tab_gone","That owned target is gone.");
    }
    if(cmd!=="tab"){
      const target=await this.active();await this.live(target);
      if(cmd==="get"&&op==="value"){
        const values=[];
        for(const name of ["type","name","autocomplete"]){
          const attr=await this.run(["get","attr",arg,name]);
          values.push(String(attr.value??attr.attribute??"").toLowerCase());
        }
        if(values.some(v=>/password|hidden|secret|token|credential|api[-_]?key|one-time-code|cc-number|cc-csc/.test(v)||v==="file"))
          browserFail("BROWSER_SENSITIVE_VALUE","Do not read sensitive or hidden form values.");
      }
    }
    let fileTarget, uploadFiles;
    if(["screenshot","pdf","download","upload"].includes(cmd)){
      const dir=path.join(this.files.dir,"artifacts");
      privateDir(dir,true);
      if(cmd==="upload"){
        const candidates=command.argv.slice(2);
        const ownArtifact=raw=>path.isAbsolute(raw)&&path.relative(dir,raw)!==""&&!path.relative(dir,raw).startsWith(".."+path.sep)&&path.relative(dir,raw)!==".."&&!path.isAbsolute(path.relative(dir,raw));
        const scope=candidates.every(ownArtifact)?null:await browserFileScope(this.scope);
        uploadFiles=candidates.map(raw=>resolveUploadFile(raw,{scope,home:this.identity.home,artifactDir:dir,allowSensitive:this.options.allowSensitive}));
        for(const file of uploadFiles)verifyUploadFile(file);
      }else fileTarget=artifactDestination(dir,cmd==="download"?arg:command.argv.at(-1));
    }
    // A crash or timeout after this receipt is not a reason to replay a side effect.
    this.state.phase="uncertain";
    if(cmd==="tab"&&op==="new")this.state.pendingTarget=true;
    this.save();
    let data;
    try{
      if(cmd==="batch"){
        const steps=await this.runBatch(batchSteps);
        if(!Array.isArray(steps)||!steps.length||steps.length>batchSteps.length||steps.some((s,i)=>s.index!==i||typeof s.success!=="boolean"||(!s.success&&i!==steps.length-1))||
            (steps.every(s=>s.success)&&steps.length!==batchSteps.length))
          browserFail("BROWSER_OUTCOME_UNCERTAIN","Invalid batch receipt. Inspect the result before further actions.");
        await this.active();
        data={results:steps.map((step,i)=>step.success?{index:i,success:true,data:safePageData(batchSteps[i],step.result)}:
          {index:i,success:false,error:{code:errorFor(step).code,message:errorFor(step).message}})};
      }else if(cmd==="screenshot"||cmd==="pdf"||cmd==="download"){
        const saved=await this.run(cmd==="download"?["download",op,fileTarget]:[...command.argv.slice(0,-1),fileTarget]);
        await this.active();
        data=confirmArtifact(fileTarget);
        if(saved.annotations)data.annotations=saved.annotations;
      }else if(cmd==="upload"){
        await this.run(["upload",op,...uploadFiles.map(file=>file.path)]);
        await this.active();
        for(const file of uploadFiles)verifyUploadFile(file);
        data={applied:true,fileCount:uploadFiles.length,bytes:uploadFiles.reduce((sum,file)=>sum+file.bytes,0)};
      }else if(cmd==="tab"){
        if(op==="new"){
          const blank=await this.run(["tab","new","about:blank"]);
          await this.recordTarget(blank);
          data=arg&&arg!=="about:blank"?await this.run(["open",arg]):blank;
          await this.active();
        }else if(op==="close"){
          data=await this.run(["tab","close",tabTarget]);
          if(data.targetId!==tabTarget)browserFail("BROWSER_TARGET_UNVERIFIED","The closed target did not match the requested owned tab.");
          this.state.targets=this.state.targets.filter(t=>t!==tabTarget);
          if(this.state.active===tabTarget)this.state.active=null;
        }else if(op==="keep"){
          data=await this.run(["tab","keep",arg,tabTarget]);
        }else{
          data=await this.run(["tab",tabTarget]);
          this.state.active=tabTarget;await this.active();await this.live(tabTarget);
        }
      }else{
        data=await this.run(command.argv);
        await this.active();
        data=safePageData(command,data);
      }
      await this.verifyRuntime();
      this.state.phase="ready";
      this.touch(cmd==="tab"?(op==="close"?null:op==="new"?this.state.active:tabTarget):this.state.active);
      return {session:this.identity.session,data:sanitizeBrowserResult(data)};
    }catch(e){
      // A known upstream rejection is not an uncertain transport outcome.
      // Ownership and runtime failures remain unconfirmed.
      if(!this.state.pendingTarget&&e instanceof BrowserError&&["tab_gone","BROWSER_ACTION_FAILED","BROWSER_ARTIFACT_EXISTS","read_only","disabled","not_editable","malformed_value"].includes(e.code)){
        await this.verifyRuntime();
        this.state.phase="ready";
        this.touch(cmd==="tab"?(op==="close"||op==="new"?null:tabTarget):this.state.active);
      }
      throw e;
    }
  }
  /** Host maintenance only. This method is called under the exact session
   * lock and an authorized owner lifecycle decision. It never selects a
   * foreign target or replays a page operation. */
  async throttle(){
    await this.verifyRuntime();
    const tabs=await this.tabs();
    for(const target of this.state.targets){
      const tab=tabs.find(t=>t.targetId===target);
      if(tab&&tab.keep!=="throttled")await this.run(["tab","keep","throttled",target]);
    }
    await this.verifyRuntime();
    const observed=await this.tabs();
    if(observed.some(t=>this.state.targets.includes(t.targetId)&&t.keep!=="throttled"))
      browserFail("BROWSER_TARGET_UNVERIFIED","Owned tab throttling was not confirmed.");
    this.state.throttled=true;this.save();
  }
  /** Idle expiry is a target-local operation under the same owner lock as
   * page commands. It neither selects a replacement target nor replays work. */
  async expireTabs(ids){
    if(this.state.idleClose==="session"||(!this.state.idleClose&&ids.length===this.state.targets.length)){
      this.state.idleClose="session";this.state.phase="closing";this.save();
      await this.close();
      return true;
    }
    await this.verifyRuntime();
    for(const id of ids){
      this.owns(id);
      this.state.idleClose=id;this.state.phase="uncertain";this.save();
      if((await this.tabs()).some(tab=>tab.targetId===id)){
        const receipt=await this.run(["tab","close",id]);
        if(receipt.targetId!==id||(await this.tabs()).some(tab=>tab.targetId===id))
          browserFail("BROWSER_TARGET_UNVERIFIED","Idle target close could not be confirmed.");
      }
      this.state.targets=this.state.targets.filter(target=>target!==id);
      if(this.state.active===id)this.state.active=null;
      delete this.state.idleClose;
      this.state.phase="ready";this.save();
    }
    return false;
  }
  async recover(){
    if(this.state.pendingTarget)browserFail("BROWSER_OUTCOME_UNCERTAIN","A tab creation has an unconfirmed outcome. Inspect the dedicated Chrome instance; no unknown target will be adopted.");
    await this.verifyRuntime();
    const tabs=(await this.tabs()).filter(t=>this.state.targets.includes(t.targetId));
    // Read-back only: do not replay the previous action or adopt other targets.
    const active=tabs.find(t=>t.active===true);
    this.state.targets=this.state.targets.filter(id=>tabs.some(t=>t.targetId===id));
    // If the browser selected another target, do not adopt it. Clear the
    // binding and allow only explicit selection of a recorded target/new tab.
    if(!active||active.targetId!==this.state.active||!this.state.targets.includes(this.state.active))this.state.active=null;
    await this.verifyRuntime();
    delete this.state.idleClose;
    this.state.phase="ready";this.state.lastUsedAt=Date.now();this.save();
    return {session:this.identity.session,status:"recovered",data:{tabs:sanitizeBrowserResult(tabs),
      selectionRequired:this.state.active===null,outcome:"previous_action_not_replayed"}};
  }
  async close(){
    await this.retireStaleDaemon();
    let info=await this.info();
    this.state.phase="closing";this.save();
    if(this.manager){
      const generation=await this.manager.leaseGeneration(this.options.profile,this.identity.session);
      const profile=await this.manager.status(this.options.profile);
      if(generation&&this.state.generation&&generation!==this.state.generation)
        browserFail("BROWSER_SESSION_UNVERIFIED","The profile lease generation changed.");
      if(profile.status==="error"||profile.status==="unreachable"||profile.status==="starting")
        browserFail("BROWSER_SESSION_UNVERIFIED","The profile cannot be safely reconciled.");
      if(profile.status==="running"&&generation){
        if(this.state.pendingTarget)
          browserFail("BROWSER_SESSION_LOST","A target creation is unconfirmed. Quit the exact managed Chrome instance normally before releasing this lease.");
        const lease=await this.manager.acquire(this.options.profile,this.identity.session);
        this.port=lease.port;
        if(!info.active&&this.state.targets.length){
          // Explicit close may reconnect only for cleanup in the same verified
          // Chrome generation. Record the new pinned blank tab, then close
          // only the known owned target IDs. No interrupted page action runs.
          this.state.daemonSession=newDaemonSession();
          this.state.daemonPid=null;this.state.daemonStart=null;
          if((await this.info()).active)browserFail("BROWSER_SESSION_UNVERIFIED","A new cleanup daemon identity is already active.");
          this.state.pendingTarget=true;this.save();
          const initial=await this.run(["open","about:blank"]);
          info=await this.info();
          if(!info.active||info.runtime?.browserLaunched!==true)browserFail("BROWSER_SESSION_UNVERIFIED","Cleanup daemon could not be verified.");
          this.state.daemonPid=info.pid;this.state.daemonStart=info.start;
          const cleanup=safeTarget(initial.targetId);
          if(!this.state.targets.includes(cleanup))this.state.targets.push(cleanup);
          this.state.active=cleanup;this.state.pendingTarget=false;this.save();
          await this.active();
        }
        if(info.active&&!this.matchesDaemon(info))
          browserFail("BROWSER_SESSION_LOST","The shared Chrome is running but the daemon identity changed. No unverified daemon will be closed.");
        if(!info.active&&this.state.targets.length)browserFail("BROWSER_SESSION_LOST","Owned targets could not be reconciled.");
        const tabs=info.active?await this.tabs():[];
        for(const target of this.state.targets){
          if(!tabs.some(t=>t.targetId===target))continue;
          const result=await this.run(["tab","close",target]);
          if(result.targetId!==target)browserFail("BROWSER_TARGET_UNVERIFIED","Target cleanup was not confirmed.");
        }
        if(info.active&&(await this.tabs()).some(t=>this.state.targets.includes(t.targetId)))
          browserFail("BROWSER_TARGET_UNVERIFIED","Owned targets remain after cleanup.");
      }
      if(info.active){
        if(!this.matchesDaemon(info))browserFail("BROWSER_SESSION_UNVERIFIED","Refusing to close an unverified session daemon.");
        await this.run(["close"],{metadata:true});
        if((await this.info()).active)browserFail("BROWSER_SESSION_UNVERIFIED","Session close was not confirmed.");
      }
      if(generation)await this.manager.release(this.options.profile,this.identity.session,generation);
    }else if(info.active){
      if(!this.matchesDaemon(info))browserFail("BROWSER_SESSION_UNVERIFIED","Refusing to close an unverified session daemon.");
      await this.run(["close"],{metadata:true});
      if((await this.info()).active)browserFail("BROWSER_SESSION_UNVERIFIED","Session close was not confirmed.");
    }
    fs.unlinkSync(this.files.file);
    return {session:this.identity.session,status:"closed"};
  }
}

/** Local host-only maintenance; no new database, browser service or public
 * arbitrary session selection. The server supplies a decision using the
 * authoritative Thread/Task state. Cursor and bounded batches ensure fairness.
 * Keep artifacts and unconfirmed ownership; never infer an orphan from age. */
export async function maintainBrowserSessions(nexusHome,{after="",limit=8,idleMs=30_000,expireMs=BROWSER_TAB_IDLE_MS,withOwner,shouldContinue=()=>true}){
  const result={after:"",visited:0,throttled:0,closed:0,failures:0};
  const home=fs.realpathSync(nexusHome);
  const root=path.join(home,"browser"),sessions=path.join(root,"sessions");
  if(!privateDir(root)||!privateDir(sessions))return result;
  const names=fs.readdirSync(sessions).filter(name=>/^s[0-9a-f]{32}$/.test(name)&&name>after).sort();
  for(const name of names.slice(0,limit)){
    if(!shouldContinue())break;
    result.after=name;result.visited++;
    try{
      const identity={home,session:name};
      const files=prepareSession(identity,false);
      if(!files||!fs.lstatSync(files.file,{throwIfNoEntry:false}))continue;
      await withLock(files.lock,async()=>{
        const state=readState(files.file);
        if(!state?.scope||state.pendingTarget)return;
        const expiredTarget=state.phase==="uncertain"&&state.idleClose&&state.targets.includes(state.idleClose)?state.idleClose:null;
        const expiredSession=state.phase==="closing"&&state.idleClose==="session";
        if(state.phase!=="ready"&&!expiredTarget&&!expiredSession)return;
        if(state.profile)validateProfileId(state.profile);
        const verified=browserSessionIdentity(home,state.scope,state.profile);
        if(verified.session!==name||state.session!==name)browserFail("BROWSER_SCOPE_CONFLICT","Stored owner does not match this session.");
        const now=Date.now();
        // Legacy records lack reliable per-target activity. Migrate under the
        // owner lock with a full grace period, without changing session age.
        if(!state.targetLastUsedAt||state.targets.some(id=>state.targetLastUsedAt[id]===undefined))saveState(files.file,state);
        const due=state.targets.filter(id=>state.targetLastUsedAt[id]<=now-expireMs);
        const emptyExpired=state.targets.length===0&&state.lastUsedAt>0&&state.lastUsedAt<=now-expireMs;
        const makeSession=async()=>{
          const session=new BrowserSession(verified,{profile:state.profile,confirm:false,unsafe:false,allowSensitive:false},state.scope);
          session.files=files;session.state=state;session.maintenanceDeadline=Date.now()+20_000;
          createConfig(files.config);
          session.executable=await resolveAgentBrowser();
          session.manager=state.profile?new ChromeProfiles(home):null;
          return session;
        };
        // Unlike Thread-level throttling, tab expiry follows the browser's
        // own activity clock, even when another target or Thread is active.
        // The session lock excludes any in-flight browser command.
        if(expiredTarget||expiredSession||due.length||emptyExpired){
          if(!shouldContinue())return;
          if(await (await makeSession()).expireTabs(expiredTarget?[expiredTarget]:due))result.closed++;
          return;
        }
        if(state.scope.kind==="manual"||state.lastUsedAt>now-idleMs)return;
        await withOwner(state.scope,state.throttled,async disposition=>{
          if(!shouldContinue()||disposition==="retain"||(disposition==="throttle"&&state.throttled))return;
          if(disposition!=="close"&&disposition!=="throttle")browserFail("BROWSER_MAINTENANCE_INVALID","Unknown maintenance disposition.");
          const session=await makeSession();
          if(disposition==="close"){await session.close();result.closed++;}
          else {await session.throttle();result.throttled++;}
        });
      },{wait:false});
    }catch(error){
      if(error?.code!=="PROFILE_BUSY")result.failures++;
    }
  }
  if(names.length<=limit)result.after="";
  return result;
}
