import {describe,it,expect,vi} from "vitest";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {applyTestMigrations} from "../helpers/migrations.js";
import {HostPowerController,parseMacPower,type PowerOS,type PowerObservation} from "../../src/runtime/host-power.js";
import {HostMaintenance,type BuildIdentity} from "../../src/runtime/host-maintenance.js";

const a="a".repeat(40),b="b".repeat(40);
const stamp=(revision:string):BuildIdentity=>({revision,version:"0.1.0",builtAt:"2026-12-05T00:00:00Z"});
function storeFixture(){
  const store=new SqliteStore(":memory:");applyTestMigrations(store);return store;
}
function powerFixture(){
  const store=storeFixture();
  let now=0;
  let state:PowerObservation={batteryPercent:80,onAC:true,laptop:true,thermal:0,sleepDisabled:false,assertions:[{pid:999,kind:"PreventUserIdleSystemSleep"}]};
  let serial=100,closedAvailable=false,closedState="effective";
  const releases:number[]=[];
  const hold=vi.fn(async(display:boolean)=>{
    const pid=++serial;
    state.assertions.push({pid,kind:"PreventUserIdleSystemSleep"},...(display?[{pid,kind:"PreventUserIdleDisplaySleep"}]:[]));
    return {pid,state:()=>"running",pulse:()=>{},release:async()=>{releases.push(pid);state.assertions=state.assertions.filter(a=>a.pid!==pid);}};
  });
  const holdClosedLid=vi.fn(async()=>{
    const pid=++serial;
    if(closedState==="effective")state.sleepDisabled=true;
    return {pid,state:()=>closedState,pulse:()=>{},release:async()=>{releases.push(pid);if(closedState==="effective")state.sleepDisabled=false;}};
  });
  const observe=vi.fn(async()=>structuredClone(state));
  const os:PowerOS={supported:true,observe,hold,holdClosedLid,closedLidAvailable:()=>closedAvailable};
  const controller=new HostPowerController(store.host,os,()=>now,321);
  controller.start();
  return {store,controller,hold,holdClosedLid,observe,releases,state,
    advance:(ms:number)=>{now+=ms;},enableHelper:()=>{closedAvailable=true;},setClosedState:(value:string)=>{closedState=value;}};
}
describe("host power leases",()=>{
  it("parses observed system and display assertions with actual battery and thermal state",()=>{
    expect(parseMacPower("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1) 80%; charging","2","Listed by owning process:\n pid 42(caffeinate): [x] PreventUserIdleSystemSleep named: \"caffeinate\""," SleepDisabled 0\n")).toMatchObject({batteryPercent:80,onAC:true,laptop:true,thermal:2,sleepDisabled:false,assertions:[{pid:42,kind:"PreventUserIdleSystemSleep"}]});
    expect(()=>parseMacPower("unknown","0","","")).toThrow();
  });
  it("defaults off, applies revisioned holds, leaves external assertions intact, and suspends on battery",async()=>{
    const f=powerFixture();
    try{
      await f.controller.refresh();
      expect(f.hold).not.toHaveBeenCalled();
      expect(f.controller.view().external.idle).toBe(true);
      await f.controller.configure(0,{keepAwake:true,displayAwake:false,closedLid:false});
      expect(f.hold).toHaveBeenCalledTimes(1);
      expect(f.controller.view().effective.idle).toBe(true);
      await expect(f.controller.configure(0,{keepAwake:false,displayAwake:false,closedLid:false})).rejects.toThrow("power_revision_conflict");
      await f.controller.configure(1,{keepAwake:true,displayAwake:true,closedLid:false});
      expect(f.releases).toHaveLength(1);
      expect(f.controller.view().effective.display).toBe(true);
      f.state.onAC=false;f.state.batteryPercent=20;
      await f.controller.refresh();
      expect(f.store.host.power().suspension).toBe("low_battery");
      expect(f.state.assertions).toEqual([{pid:999,kind:"PreventUserIdleSystemSleep"}]);
      const intent={keepAwake:true,displayAwake:true,closedLid:false};
      await expect(f.controller.configure(f.store.host.power().revision,intent,true)).rejects.toThrow("power_resume_unsafe");
      f.state.onAC=true;
      await f.controller.refresh();expect(f.hold).toHaveBeenCalledTimes(2);
      await f.controller.configure(f.store.host.power().revision,intent,true);
      expect(f.hold).toHaveBeenCalledTimes(3);
      expect(f.store.host.power().suspension).toBeNull();
    }finally{await f.controller.stop();f.store.close();}
  });
  it("suspends on sustained heat, not a transient sample",async()=>{
    const f=powerFixture();
    try{
      await f.controller.configure(0,{keepAwake:true,displayAwake:false,closedLid:false});
      f.state.thermal=2;await f.controller.refresh();
      f.advance(179999);await f.controller.refresh();expect(f.store.host.power().suspension).toBeNull();
      f.advance(1);await f.controller.refresh();expect(f.store.host.power().suspension).toBe("thermal_pressure");
    }finally{await f.controller.stop();f.store.close();}
  });
  it("reports external and unavailable closed-lid states without claiming a privileged mutation",async()=>{
    const f=powerFixture();
    try{
      f.state.sleepDisabled=true;
      await f.controller.configure(0,{keepAwake:true,displayAwake:false,closedLid:true});
      expect(f.controller.view().closedLidStatus).toBe("external");
      expect(f.holdClosedLid).not.toHaveBeenCalled();
      f.state.sleepDisabled=false;await f.controller.refresh();
      expect(f.controller.view().closedLidStatus).toBe("local_authorization_required");
      f.enableHelper();f.setClosedState("denied");
      await f.controller.refresh();await f.controller.refresh();
      expect(f.controller.view().closedLidStatus).toBe("denied");
      expect(f.controller.view().effective.idle).toBe(true);
      expect(f.holdClosedLid).toHaveBeenCalledTimes(1);
      f.setClosedState("effective");f.state.sleepDisabled=true;await f.controller.refresh();
      expect(f.controller.view().effective.closedLid).toBe(true);
      f.setClosedState("failed");await f.controller.refresh();
      expect(f.store.host.power().suspension).toBe("closed_lid_lease_lost");
      expect(f.controller.view().closedLidStatus).toBe("recovery_required");
    }finally{await f.controller.stop();f.store.close();}
  });
});
describe("revision-bound host update",()=>{
  function fixture(opts:{remoteVersion?:string;checkThrows?:Error;includeSameVersionFlag?:boolean}={}){
    const store=storeFixture();let enabled=false,remote=b,invalid=false,installed:BuildIdentity|null=null;
    const remoteVersion=opts.remoteVersion??"0.1.1";
    const preparedRoot="/fixture-home/runtime/releases/candidate";
    const activatePrepared=vi.fn(),discardPrepared=vi.fn();
    const approval=()=>({format:1,version:remoteVersion,revision:remote,platform:"darwin",arch:"arm64",nodeMajor:22,
      sha256:"d".repeat(64),size:100,tag:"v"+remoteVersion,releaseId:1,assetId:2,manifestAssetId:3,manifestSha256:"e".repeat(64)});
    const run=vi.fn(async(command:string,args:string[])=>{
      if(command==="node"&&args[0]==="scripts/runtime-package.mjs"){
        if(args[1]==="verify"&&invalid)throw Error("invalid package");
        if(args[1]==="check"){
          if(opts.checkThrows)throw opts.checkThrows;
          const allow=args.includes("--allow-same-version");
          if(remoteVersion==="0.1.0"&&!allow)return "null";
          if(remoteVersion==="0.1.0"&&remote===a)return "null";
          return JSON.stringify(opts.includeSameVersionFlag?{...approval(),sameVersion:true}:approval());
        }
        if(args[1]==="prepare-official"){
          if(args[3]!==JSON.stringify(approval()))throw Error("host_release_approval_changed");
          installed={...stamp(remote),version:remoteVersion};return preparedRoot;
        }
      }
      return "";
    });
    const service=new HostMaintenance({repo:store.host,repoRoot:"/fixture",nexusHome:"/fixture-home",restartSupported:true,identity:stamp(a),enabled:()=>enabled,run,managed:()=>true,packaged:()=>true,readPreparedIdentity:()=>installed,activatePrepared,discardPrepared});
    return {store,service,run,activatePrepared,discardPrepared,preparedRoot,approval,enable:()=>{enabled=true;},setRemote:(sha:string)=>{remote=sha;},setDirty:()=>{invalid=true;}};
  }
  it("requires local opt-in, exact checked revision and fresh runtime to establish completion",async()=>{
    const f=fixture();
    try{
      expect((await f.service.check()).updateAvailability).toBe("unsupported");expect(f.run).not.toHaveBeenCalled();
      f.enable();expect((await f.service.check()).availableRevision).toBe(b);
      expect(()=>f.service.begin(a,"c".repeat(40))).toThrow("host_update_precondition_failed");
      const op=f.service.begin(a,b);expect(f.store.host.maintenanceActive()).toBe(true);
      expect(op.state).toBe("building");
      expect(f.store.host.executionBlocked()).toBe(false);
      const release=await f.service.apply(op);expect(f.store.host.update()?.state).toBe("building");
      expect(f.store.host.executionBlocked()).toBe(false);
      f.service.startDrain(op);
      expect(f.store.host.executionBlocked()).toBe(true);
      f.service.readyToRestart(op);
      expect(f.store.host.update()?.state).toBe("restarting");
      expect(release).toEqual({root:f.preparedRoot,revision:b});
      expect(f.run).toHaveBeenCalledWith("node",["scripts/runtime-package.mjs","prepare-official","/fixture-home",JSON.stringify(f.approval()),op.operationId],10*60*1000);
      expect(f.run).toHaveBeenCalledWith("bash",["scripts/install-cli.sh","/fixture-home","preserve","preserve"],30000);
      expect(f.activatePrepared).not.toHaveBeenCalled();
      expect(f.run.mock.calls.some(([command,args])=>command==="git"&&args.includes("merge"))).toBe(false);
      f.service.activate(op,release);
      expect(f.activatePrepared).toHaveBeenCalledExactlyOnceWith(release);
      const restarted=new HostMaintenance({repo:f.store.host,repoRoot:"/fixture",nexusHome:"/fixture-home",restartSupported:true,identity:stamp(b),enabled:()=>true});
      expect(restarted.recover({requestId:op.operationId,operationKind:"update",scheduled:true})).toBe(true);
      expect(f.store.host.update()?.state).toBe("restarting");
      expect(f.store.host.executionBlocked()).toBe(true);
      restarted.completeStartup();
      expect(f.store.host.update()?.state).toBe("completed");expect(f.store.host.maintenanceActive()).toBe(false);
    }finally{f.store.close();}
  });
  it("rejects changed approval and invalid installed package without modifying current",async()=>{
    const f=fixture();
    try{
      f.enable();await f.service.check();const op=f.service.begin(a,b);f.setRemote("c".repeat(40));
      await expect(f.service.apply(op)).rejects.toThrow("host_release_approval_changed");
      f.service.fail(op.operationId,new Error("fixture"));
      expect(f.store.host.update()?.state).toBe("failed");
      expect(f.run.mock.calls.some(([command,args])=>command==="git"||command==="pnpm"||args.includes("merge"))).toBe(false);
      expect(f.activatePrepared).not.toHaveBeenCalled();
      f.setDirty();expect((await f.service.check()).updateAvailability).toBe("unsupported");
    }finally{f.store.close();}
  });
  it("discards only the failed operation's fresh unselected candidate",async()=>{
    const f=fixture();
    try{
      f.enable();await f.service.check();const op=f.service.begin(a,b);
      const release=await f.service.apply(op);
      expect(f.service.fail("other",Error("stale"))).toBeNull();
      expect(f.discardPrepared).not.toHaveBeenCalled();
      expect(f.service.fail(op.operationId,Error("drain failed"))).toBe(true);
      expect(f.discardPrepared).toHaveBeenCalledExactlyOnceWith(release,op.operationId);
      expect(f.service.fail(op.operationId,Error("duplicate"))).toBeNull();
      expect(f.store.host.update()?.state).toBe("failed");
    }finally{f.store.close();}
  });
  it("refuses in-place remote updates on an unmanaged checkout",async()=>{
    const store=storeFixture(),run=vi.fn(async()=>"");
    try{
      const service=new HostMaintenance({repo:store.host,repoRoot:"/fixture",nexusHome:"/fixture-home",restartSupported:true,identity:stamp(a),enabled:()=>true,managed:()=>false,run});
      expect(await service.check()).toMatchObject({restartSupported:true,updateSupported:false,updateReason:"runtime_release_required"});
      expect(run).not.toHaveBeenCalled();
    }finally{store.close();}
  });
  it("disables remote updates for a managed development source release",async()=>{
    const store=storeFixture(),run=vi.fn(async()=>"");
    try{
      const service=new HostMaintenance({repo:store.host,repoRoot:"/fixture",nexusHome:"/fixture-home",restartSupported:true,identity:stamp(a),enabled:()=>true,managed:()=>true,packaged:()=>false,run});
      expect(await service.check()).toMatchObject({restartSupported:true,updateSupported:false,updateReason:"published_release_required"});
      expect(run).not.toHaveBeenCalled();
    }finally{store.close();}
  });
  it("does not complete a matching build without correlated startup evidence",async()=>{
    const f=fixture();
    try{
      f.enable();await f.service.check();const op=f.service.begin(a,b);
      await f.service.apply(op);f.service.startDrain(op);f.service.readyToRestart(op);
      const restarted=new HostMaintenance({repo:f.store.host,repoRoot:"/fixture",nexusHome:"/fixture-home",restartSupported:true,identity:stamp(b),enabled:()=>true});
      expect(restarted.recover({requestId:"other",operationKind:"update",scheduled:true})).toBe(false);
      restarted.completeStartup();
      expect(f.store.host.update()?.state).toBe("interrupted");
    }finally{f.store.close();}
  });
  it("never replays an interrupted build",async()=>{
    const f=fixture();
    try{
      f.enable();await f.service.check();const op=f.service.begin(a,b);
      f.store.host.settleUpdate(op.operationId,"building");
      f.service.recover();expect(f.store.host.update()?.state).toBe("interrupted");
      expect(f.store.host.maintenanceActive()).toBe(false);
    }finally{f.store.close();}
  });
  it("supports opt-in same-version different-revision checks while refusing downgrades and identical revisions",async()=>{
    const sameDiff=fixture({remoteVersion:"0.1.0",includeSameVersionFlag:true});
    try{
      sameDiff.enable();
      expect(await sameDiff.service.check()).toMatchObject({updateAvailability:"current",availableRevision:a,sameVersion:false});
      expect(sameDiff.run).toHaveBeenCalledWith("node",["scripts/runtime-package.mjs","check","0.1.0"],90000);
      expect(await sameDiff.service.check({allowSameVersion:true,targetTag:"v0.1.0"})).toMatchObject({updateAvailability:"available",availableRevision:b,sameVersion:true});
      expect(sameDiff.run).toHaveBeenCalledWith("node",["scripts/runtime-package.mjs","check","0.1.0","--allow-same-version","--current-revision",a,"--target-tag","v0.1.0"],90000);
      const op=sameDiff.service.begin(a,b);
      await sameDiff.service.apply(op);
      expect(sameDiff.run).toHaveBeenCalledWith("node",["scripts/runtime-package.mjs","prepare-official","/fixture-home",JSON.stringify(sameDiff.approval()),op.operationId],10*60*1000);
    }finally{sameDiff.store.close();}
    const sameRev=fixture({remoteVersion:"0.1.0",includeSameVersionFlag:true});
    try{
      sameRev.enable();sameRev.setRemote(a);
      expect(await sameRev.service.check({allowSameVersion:true})).toMatchObject({updateAvailability:"current",availableRevision:a,sameVersion:false});
    }finally{sameRev.store.close();}
    const downgradePayload=fixture({remoteVersion:"0.0.9"});
    try{
      downgradePayload.enable();
      expect(await downgradePayload.service.check({allowSameVersion:true})).toMatchObject({updateAvailability:"unavailable",availableRevision:null,sameVersion:false,updateReason:"host_release_downgrade_refused"});
    }finally{downgradePayload.store.close();}
    const downgradeError=fixture({checkThrows:Object.assign(new Error("Command failed"),{stderr:"Error: host_release_downgrade_refused:0.1.0"})});
    try{
      downgradeError.enable();
      expect(await downgradeError.service.check({targetTag:"v0.0.9"})).toMatchObject({updateAvailability:"unavailable",availableRevision:null,sameVersion:false,updateReason:"host_release_downgrade_refused"});
      await expect(downgradeError.service.check({targetTag:"main"})).rejects.toThrow("invalid_host_release_tag");
    }finally{downgradeError.store.close();}
  });
  it("rejects incompatible concurrent update check options",async()=>{
    const store=storeFixture();
    let releaseCheck!:()=>void;
    const gate=new Promise<void>(resolve=>{releaseCheck=resolve;});
    const run=vi.fn(async(_cmd:string,args:string[])=>{
      if(args[1]==="check"){await gate;return "null";}
      return "";
    });
    const service=new HostMaintenance({repo:store.host,repoRoot:"/fixture",nexusHome:"/fixture-home",restartSupported:true,identity:stamp(a),enabled:()=>true,run,managed:()=>true,packaged:()=>true});
    try{
      const first=service.check();
      await Promise.resolve();
      await expect(service.check({allowSameVersion:true})).rejects.toThrow("host_update_check_in_progress");
      releaseCheck();
      await first;
    }finally{store.close();}
  });
});
