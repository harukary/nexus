import fs from "node:fs";
import {execFile,spawn,type ChildProcess} from "node:child_process";
import {promisify} from "node:util";
import type {HostRepository,PowerIntent} from "../storage/host-repository.js";
import {safeChildEnvironment} from "../config/child-env.js";

export const POWER_HELPER="/Library/PrivilegedHelperTools/com.harukary.nexus-power";
const THERMAL_SERIOUS_MS=180_000;
const exec=promisify(execFile);
export class HostPowerError extends Error{
  constructor(readonly code:string,readonly statusCode=409){super(code);}
}
export type PowerObservation={
  batteryPercent:number|null;onAC:boolean;laptop:boolean;thermal:number;
  sleepDisabled:boolean|null;assertions:Array<{pid:number;kind:string}>;
};
export interface PowerLease{
  pid:number;
  pulse():void;
  release():Promise<void>;
  state():string;
}
export interface PowerOS{
  supported:boolean;
  observe():Promise<PowerObservation>;
  hold(display:boolean,serverPid:number):Promise<PowerLease>;
  closedLidAvailable():boolean;
  holdClosedLid(serverPid:number):Promise<PowerLease>;
}
const invoke=(file:string,args:string[])=>exec(file,args,{timeout:5000,maxBuffer:256*1024,env:{...safeChildEnvironment(),LANG:"C",LC_ALL:"C"}}).then(r=>r.stdout);
export function parseMacPower(battery:string,thermal:string,assertions:string,settings:string):PowerObservation{
  const power=/Now drawing from '(AC Power|Battery Power)'/.exec(battery);
  const internal=/InternalBattery[^\n]*?\b(\d{1,3})%/.exec(battery);
  const laptop=/InternalBattery/.test(battery);
  const thermalState=Number(thermal.trim());
  if(!power||!/^\s*[0-3]\s*$/.test(thermal)||!assertions.includes("Listed by owning process:")||
    (laptop&&(!internal||Number(internal[1])>100)))throw new Error("power_observation_unavailable");
  const disabled=/^\s*SleepDisabled\s+([01])\s*$/m.exec(settings);
  return {batteryPercent:internal?Number(internal[1]):null,onAC:power[1]==="AC Power",laptop,thermal:thermalState,
    sleepDisabled:disabled?disabled[1]==="1":null,
    assertions:[...assertions.matchAll(/^\s*pid (\d+)\([^\n]*?\):[^\n]*?\b(PreventUserIdleSystemSleep|NoIdleSleepAssertion|PreventSystemSleep|PreventUserIdleDisplaySleep)\b/gm)]
      .map(m=>({pid:Number(m[1]),kind:m[2]!}))};
}

function childLease(child:ChildProcess,kind:"ordinary"|"closed"):PowerLease{
  let ended=false,everEffective=false,reported=kind==="ordinary"?"starting":"authorizing";
  let line="";
  const finished=new Promise<void>(resolve=>{
    child.once("error",()=>{ended=true;reported="failed";resolve();});
    child.once("close",()=>{ended=true;
      if(!["external","released","recovery_required","denied","unavailable"].includes(reported))
        reported=kind==="closed"&&!everEffective?"local_authorization_required":"failed";
      resolve();
    });
  });
  child.stdin?.on("error",()=>{/* Observe exit; no unhandled EPIPE. */});
  if(kind==="closed")child.stdout?.on("data",chunk=>{
    line+=String(chunk);
    if(line.length>4096){line="";reported="failed";child.stdin?.end();return;}
    const parts=line.split("\n");line=parts.pop()??"";
    for(const part of parts){
      const state=part.trim();
      if(["effective","external","released","recovery_required","denied","unavailable"].includes(state)){
        if(state==="effective")everEffective=true;
        reported=state;
      }
    }
  });
  return {
    pid:child.pid??0,
    pulse(){if(kind==="closed"&&!ended&&child.stdin?.writable)child.stdin.write("K");},
    state:()=>kind==="ordinary"?(ended?"failed":"running"):reported,
    async release(){
      if(!ended){
        if(kind==="ordinary")child.kill("SIGTERM");
        else child.stdin?.end();
      }
      // Do not force-kill the privileged restoration owner.
      await Promise.race([finished,new Promise<void>(resolve=>{const timer=setTimeout(resolve,8000);timer.unref();})]);
      if(!ended)throw new Error("power_release_unconfirmed");
    }
  };
}
function trustedHelper(){
  try{
    const file=fs.lstatSync(POWER_HELPER),dir=fs.lstatSync("/Library/PrivilegedHelperTools");
    return file.isFile()&&file.nlink===1&&file.uid===0&&(file.mode&0o022)===0&&
      dir.isDirectory()&&dir.uid===0&&(dir.mode&0o022)===0;
  }catch{return false;}
}
export const macPowerOS:PowerOS={
  supported:process.platform==="darwin"&&fs.existsSync("/usr/bin/caffeinate"),
  async observe(){
    const [battery,thermal,assertions,settings]=await Promise.all([
      invoke("/usr/bin/pmset",["-g","batt"]),
      invoke("/usr/bin/osascript",["-l","JavaScript","-e",'ObjC.import("Foundation"); $.NSProcessInfo.processInfo.thermalState']),
      invoke("/usr/bin/pmset",["-g","assertions"]),invoke("/usr/bin/pmset",["-g"])
    ]);
    return parseMacPower(battery,thermal,assertions,settings);
  },
  async hold(display,serverPid){
    const child=spawn("/usr/bin/caffeinate",["-i","-s",...(display?["-d"]:[]),"-w",String(serverPid)],{stdio:"ignore",env:safeChildEnvironment()});
    return childLease(child,"ordinary");
  },
  closedLidAvailable:trustedHelper,
  async holdClosedLid(serverPid){
    if(!trustedHelper())throw new Error("local_authorization_required");
    const child=spawn("/usr/bin/sudo",["-n",POWER_HELPER],{stdio:["pipe","pipe","ignore"],env:{...safeChildEnvironment(),LANG:"C"}});
    const lease=childLease(child,"closed");
    child.stdin!.write(String(serverPid)+"\n");
    return lease;
  }
};

/** Own only our process handles. No PID killing, keyboard events, OS security
 * changes or writes to external assertions. Durable suspension requires resume. */
export class HostPowerController{
  private ordinary:PowerLease|null=null;
  private closed:PowerLease|null=null;
  private display=false;
  private observed:PowerObservation|null=null;
  private lastObservedAt:string|null=null;
  private seriousSince:number|null=null;
  private status="off";
  private closedState="off";
  private timer:ReturnType<typeof setInterval>|null=null;
  private work:Promise<unknown>=Promise.resolve();
  private stopped=true;
  constructor(private readonly repo:HostRepository,private readonly os:PowerOS=macPowerOS,private readonly now=()=>Date.now(),private readonly pid=process.pid){}
  view(){
    const config=this.repo.power(),observed=this.observed;
    const owned=this.ordinary?.pid??0;
    const has=(kind:string)=>Boolean(owned&&observed?.assertions.some(a=>a.pid===owned&&a.kind===kind));
    return {config,supported:!this.stopped&&this.os.supported,status:config.suspension?"suspended":this.status,
      closedLidStatus:this.closedState,closedLidSupported:Boolean(observed?.laptop&&this.os.closedLidAvailable()),
      effective:{idle:has("PreventUserIdleSystemSleep"),system:has("PreventSystemSleep"),display:has("PreventUserIdleDisplaySleep"),
        closedLid:this.closedState==="effective"&&observed?.sleepDisabled===true},
      external:{idle:Boolean(observed?.assertions.some(a=>a.pid!==owned&&["NoIdleSleepAssertion","PreventUserIdleSystemSleep","PreventSystemSleep"].includes(a.kind))),
        display:Boolean(observed?.assertions.some(a=>a.pid!==owned&&a.kind==="PreventUserIdleDisplaySleep")),
        closedLid:observed?.sleepDisabled===true&&this.closedState!=="effective"},
      observation:observed?{batteryPercent:observed.batteryPercent,onAC:observed.onAC,laptop:observed.laptop,thermal:observed.thermal,at:this.lastObservedAt}:null};
  }
  private serial<T>(operation:()=>Promise<T>):Promise<T>{
    const next=this.work.then(operation,operation);
    this.work=next.catch(()=>undefined);
    return next;
  }
  start(){
    if(!this.stopped)return;
    this.stopped=false;
    this.timer=setInterval(()=>void this.refresh().catch(()=>undefined),30_000);this.timer.unref();
    void this.refresh().catch(()=>undefined);
  }
  refresh(){return this.serial(()=>this.reconcile());}
  async stop(){
    this.stopped=true;if(this.timer){clearInterval(this.timer);this.timer=null;}
    await this.serial(async()=>{await this.release();});
  }
  configure(expectedRevision:number,intent:PowerIntent,resume=false){
    return this.serial(async()=>{
      if(this.stopped)throw new HostPowerError("power_unavailable");
      if(!intent.keepAwake&&(intent.displayAwake||intent.closedLid))throw new HostPowerError("keep_awake_required",400);
      if(intent.keepAwake&&!this.os.supported)throw new HostPowerError("power_unsupported");
      if(resume){
        const observation=await this.os.observe().catch(()=>null);
        if(!observation||(!observation.onAC&&(observation.batteryPercent===null||observation.batteryPercent<=20))||observation.thermal>=2)
          throw new HostPowerError("power_resume_unsafe");
        this.seriousSince=null;
      }
      if(!this.repo.setPower(expectedRevision,intent,resume))throw new HostPowerError("power_revision_conflict");
      if(intent.closedLid&&this.closed&&["denied","unavailable","local_authorization_required","external"].includes(this.closed.state()))await this.releaseClosed();
      await this.reconcile();
      return this.view();
    });
  }
  private async releaseClosed(){
    if(!this.closed)return;
    const lease=this.closed;
    await lease.release();
    this.closed=null;
    this.closedState=lease.state()==="recovery_required"?"recovery_required":"off";
  }
  private async release(){
    // Always release ordinary hold, even if privileged restoration is uncertain.
    const ordinary=this.ordinary;
    const results=await Promise.allSettled([this.releaseClosed(),(async()=>{
      if(ordinary){await ordinary.release();this.ordinary=null;}
    })()]);
    this.observed=null;
    if(results.some(result=>result.status==="rejected"))throw new Error("power_release_unconfirmed");
  }
  private async suspend(reason:string){
    this.repo.suspendPower(reason);
    try{await this.release();}catch{this.closedState="recovery_required";}
    this.status="suspended";
  }
  private async reconcile(){
    if(this.stopped)return;
    const desired=this.repo.power();
    if(!this.os.supported){this.status="unsupported";return;}
    if(!desired.keepAwake||desired.suspension){
      try{await this.release();}catch{this.closedState="recovery_required";this.repo.suspendPower("power_release_unconfirmed");}
      this.status=desired.suspension?"suspended":"off";
      // Read-only observation even when Off (never modify external holds).
      try{this.observed=await this.os.observe();this.lastObservedAt=new Date(this.now()).toISOString();}catch{this.observed=null;}
      return;
    }
    let observed:PowerObservation;
    try{observed=await this.os.observe();}
    catch{await this.suspend("power_observation_unavailable");return;}
    this.observed=observed;this.lastObservedAt=new Date(this.now()).toISOString();
    if(!observed.onAC&&(observed.batteryPercent===null||observed.batteryPercent<=20)){await this.suspend("low_battery");return;}
    if(observed.thermal>=2){
      this.seriousSince??=this.now();
      if(this.now()-this.seriousSince>=THERMAL_SERIOUS_MS){await this.suspend("thermal_pressure");return;}
    }else this.seriousSince=null;
    try{
      if(this.ordinary&&this.ordinary.state()==="failed"){await this.suspend("power_assertion_lost");return;}
      if(this.ordinary&&this.display!==desired.displayAwake){await this.ordinary.release();this.ordinary=null;}
      if(!this.ordinary){this.ordinary=await this.os.hold(desired.displayAwake,this.pid);this.display=desired.displayAwake;}
      if(!desired.closedLid){await this.releaseClosed();this.closedState="off";}
      else if(!observed.laptop){await this.releaseClosed();this.closedState="unsupported";}
      else if(this.closed){
        const status=this.closed.state();
        if(["failed","released","recovery_required"].includes(status)){await this.suspend("closed_lid_lease_lost");this.closedState="recovery_required";return;}
        this.closedState=status;
        if(status==="effective"&&observed.sleepDisabled!==true){await this.suspend("closed_lid_state_changed");return;}
        if(status==="effective"||status==="authorizing")this.closed.pulse();
      }else if(this.os.closedLidAvailable()){
        // The helper checks its durable recovery journal before claiming a lease.
        this.closed=await this.os.holdClosedLid(this.pid);this.closedState="authorizing";
      }else this.closedState=observed.sleepDisabled===true?"external":"local_authorization_required";
      // Re-read to distinguish configured intent from actual owned assertions.
      this.observed=await this.os.observe();this.lastObservedAt=new Date(this.now()).toISOString();
      const own=this.observed.assertions.filter(a=>a.pid===this.ordinary?.pid);
      this.status=own.some(a=>a.kind==="PreventUserIdleSystemSleep")&&
        (!desired.displayAwake||own.some(a=>a.kind==="PreventUserIdleDisplaySleep"))?"effective":"unconfirmed";
    }catch{await this.suspend("power_controller_failed");}
  }
}
