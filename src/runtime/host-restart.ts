import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import type {MaintenanceKind} from "./restart-activity.js";
import {loadNexusConfig} from "../config/product-config.js";
import type {Env} from "../config/env.js";
import {APP_WORKSPACE_ID as WORKSPACE_ID} from "../config/workspace.js";
import type {SqliteStore} from "../storage/sqlite.js";
import type {AgentBackendPort} from "../backends/port.js";
import type {CronRuntime} from "./cron-runtime.js";
import type {HeartbeatRuntime} from "./heartbeat-runtime.js";
import {HostMaintenance,HostMaintenanceError,readBuildIdentity} from "./host-maintenance.js";
import {BackendSessionUnavailableError} from "../backends/send-error.js";

export const DEFAULT_RESTART_DRAIN_TIMEOUT_MS = 5 * 60 * 1000;

const SQLITE_SIDECAR_SUFFIXES = [
  { key: "dbBytes", suffix: "" },
  { key: "walBytes", suffix: "-wal" },
  { key: "shmBytes", suffix: "-shm" }
] as const;


export class RestartDrainFailure extends Error{
  constructor(readonly statusCode:number,readonly responseBody:Record<string,unknown>){
    super(typeof responseBody.error==="string"?responseBody.error:"restart_drain_failed");
  }
}

export function createHostRestart(deps:{
  store:SqliteStore;env:Env;repoRoot:string;processStartedAt:string;
  appServerClient:AgentBackendPort;
  providerMaintenanceActive:()=>boolean;
  // Supplied only by a runtime whose supervisor will replace it after shutdown.
  restartScheduler?:(input:{requestId:string;operationKind:MaintenanceKind;activate?:()=>void})=>Promise<void>;
  getAppServerHealth?:()=>{processStarted:boolean;busy?:boolean};
  cronRuntime?:CronRuntime;heartbeatRuntime?:HeartbeatRuntime;
  logSystemEvent:(eventType:string,action:string,payload:Record<string,unknown>)=>void;
}){
  const {logSystemEvent}=deps;
  const currentRestartOwner=()=>({ownerPid:process.pid,ownerStartedAt:deps.processStartedAt});
  const buildIdentity=readBuildIdentity(deps.repoRoot);
  const serverVersion = buildIdentity?.version??(() => {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(deps.repoRoot, "package.json"), "utf8")) as {version?:unknown};
      return typeof manifest.version === "string" ? manifest.version : "unknown";
    } catch { return "unknown"; }
  })();
  const hostMaintenance=new HostMaintenance({repo:deps.store.host,repoRoot:deps.repoRoot,identity:buildIdentity,
    nexusHome:deps.env.NEXUS_HOME,restartSupported:Boolean(deps.restartScheduler),
    enabled:()=>Boolean(loadNexusConfig({nexusHome:deps.env.NEXUS_HOME}).config?.server.allowRemoteUpdate)});

  const repo=deps.store.host;
  const begin=(requestId:string,state:"draining"|"restarting",timeoutMs:number)=>{
    const now=Date.now();
    return repo.updateRestartRuntimeState({state,requestId,...currentRestartOwner(),
      startedAt:new Date(now).toISOString(),deadlineAt:new Date(now+timeoutMs).toISOString(),bumpGeneration:true});
  };
  const current=(requestId:string)=>{
    const state=repo.refreshRestartRuntimeState();
    if(state.requestId!==requestId||!(state.state==="draining"||state.state==="restarting"))
      throw new RestartDrainFailure(409,{error:"restart_operation_no_longer_active"});
    return state;
  };
  const markRestarting=(requestId:string,timeoutMs:number)=>{
    current(requestId);
    const now=Date.now();
    return repo.updateRestartRuntimeState({state:"restarting",requestId,...currentRestartOwner(),
      startedAt:new Date(now).toISOString(),deadlineAt:new Date(now+timeoutMs).toISOString()});
  };
  const markFailed=(requestId:string,reason:string)=>{
    const state=repo.getRestartRuntimeState();
    if(state.requestId!==requestId||!(state.state==="draining"||state.state==="restarting"))return false;
    repo.updateRestartRuntimeState({state:"failed",requestId,...currentRestartOwner(),failureReason:reason});
    return true;
  };
  const assertAvailable=()=>{
    if(repo.maintenanceActive())throw new RestartDrainFailure(409,{error:"restart_in_progress"});
    if(deps.providerMaintenanceActive())throw new RestartDrainFailure(409,{error:"provider_maintenance_in_progress"});
  };

  const assertRestartSupported=()=>{
    if(!deps.restartScheduler)throw new RestartDrainFailure(409,{error:"restart_supervisor_unavailable"});
  };

  const scheduleDaemonRestart = async (input: {
    requestId: string;
    operationKind: MaintenanceKind;
    activate?:()=>void;
  }): Promise<void> => {
    current(input.requestId);
    if (deps.providerMaintenanceActive()) throw new Error("provider_maintenance_in_progress");
    // The running process requests its own graceful shutdown. Never execute a
    // command from a checkout that may have changed since this process started.
    if (!deps.restartScheduler) throw new Error("restart_supervisor_unavailable");
    logSystemEvent("system.restart_scheduled","system_restart_scheduled",{
      requestId:input.requestId,operationKind:input.operationKind,ownerPid:process.pid
    });
    await deps.restartScheduler(input);
  };

  const drainForApprovedRestart = async (requestId:string,timeoutMs:number): Promise<{
    status: "ready";
    timeoutMs: number;
    sessionCount: number;
    threadCount: number;
    runningThreadCount: number;
  }> => {
    const deadline=Date.parse(current(requestId).deadlineAt!);
    const fail = (reason: string, statusCode = 409): never => {
      markFailed(requestId,reason);
      logSystemEvent("system.restart_drain_failed","system_restart_drain_failed",{reason,timeoutMs});
      throw new RestartDrainFailure(statusCode,{error:reason});
    };
    const remaining = (): number => {
      const ms=deadline-Date.now();
      if(ms<=0)fail("restart_drain_busy");
      return ms;
    };
    // All Nexus dispatches reserve a durable send before native admission.
    // Drain that work, tasks and scheduled jobs rather than reopening every
    // historical session. A lost completion is not a license to prune history.
    while(deps.store.host.activeExecution()){
      await new Promise(resolve=>setTimeout(resolve,Math.min(250,remaining())));
    }
    // Unknown turns and uncertain sends retain their recovery boundary.
    // Check their bound native sessions only; idleness does not prove receipt.
    const candidates=deps.store.host.restartCandidates(WORKSPACE_ID);
    let runningThreadCount=0;
    const withinDeadline=async <T>(work:()=>Promise<T>):Promise<T>=>{
      const timeout=remaining();
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        return await Promise.race([work(),new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>reject(new Error("restart_drain_busy")),timeout);
        })]);
      }finally{if(timer)clearTimeout(timer);}
    };
    for(const candidate of candidates){
      const ref={threadId:candidate.backendSessionId,workspaceId:WORKSPACE_ID,backend:candidate.backendKind};
      let running=true;
      try{
        if(deps.appServerClient.getThreadRunState){
          const state=await withinDeadline(()=>deps.appServerClient.getThreadRunState!(ref));
          running=state.running||state.compacting===true;
        }
      }catch(error){
        // Only an explicit missing native session is safe to skip. A failed
        // transport/authentication probe is not evidence of idleness.
        if(error instanceof BackendSessionUnavailableError||error instanceof Error&&/(thread not found|thread not loaded|no rollout found for thread id)/i.test(error.message))continue;
        fail(error instanceof Error&&error.message==="restart_drain_busy"?"restart_drain_busy":"restart_drain_probe_failed",Date.now()>=deadline?409:503);
      }
      if(!running)continue;
      runningThreadCount++;
      try{
        await withinDeadline(()=>deps.appServerClient.waitUntilThreadIdle({...ref,timeoutMs:remaining()}));
      }catch{fail("restart_drain_busy");}
    }
    // Recheck durable state after native observation (events can arrive while
    // a previously unknown turn is being observed).
    while(deps.store.host.activeExecution()){
      await new Promise(resolve=>setTimeout(resolve,Math.min(250,remaining())));
    }
    remaining();
    current(requestId);
    const result={status:"ready" as const,timeoutMs,sessionCount:candidates.length,threadCount:candidates.length,runningThreadCount};
    logSystemEvent("system.restart_drain_completed","system_restart_drain_completed",result);
    return result;
  };


  // Persist admission synchronously before returning the receipt. The owner
  // alone can continue or settle that operation; expired callbacks cannot
  // clear or schedule a different request.
  const requestRestart=({force,actorId}:{force:boolean;actorId:string})=>{
    assertRestartSupported();
    assertAvailable();
    const requestId=randomUUID();
    const timeoutMs=DEFAULT_RESTART_DRAIN_TIMEOUT_MS;
    begin(requestId,force?"restarting":"draining",timeoutMs);
    logSystemEvent("system.restart_requested_mobile","system_restart_requested_mobile",{requestId,actor:actorId,force});
    void (async()=>{
      if(!force){
        await drainForApprovedRestart(requestId,timeoutMs);
        markRestarting(requestId,timeoutMs);
      }
      await scheduleDaemonRestart({requestId,operationKind:"restart"});
    })().catch(error=>{
      const reason=error instanceof Error?error.message:"unknown error";
      markFailed(requestId,reason);
      logSystemEvent("system.restart_mobile_failed","system_restart_mobile_failed",{requestId,operationKind:"restart",reason});
    });
    return {status:"requested" as const,requestId};
  };

  const requestUpdate=(expectedRevision:string,targetRevision:string)=>{
    assertRestartSupported();
    assertAvailable();
    const operation=hostMaintenance.begin(expectedRevision,targetRevision);
    const requestId=operation.operationId,timeoutMs=DEFAULT_RESTART_DRAIN_TIMEOUT_MS;
    logSystemEvent("system.update_requested","system_update_requested",{requestId,operationKind:"update"});
    void (async()=>{
      const release=await hostMaintenance.apply(operation);
      // The preparation reservation excluded competing maintenance without
      // affecting admission. Close admission synchronously only now.
      if(deps.providerMaintenanceActive())throw new Error("provider_maintenance_in_progress");
      hostMaintenance.startDrain(operation);
      begin(requestId,"draining",timeoutMs);
      await drainForApprovedRestart(requestId,timeoutMs);
      hostMaintenance.readyToRestart(operation);
      markRestarting(requestId,timeoutMs);
      await scheduleDaemonRestart({requestId,operationKind:"update",activate:()=>hostMaintenance.activate(operation,release)});
    })().catch(error=>{
      const reason=error instanceof RestartDrainFailure?error.message:"host_update_failed";
      markFailed(requestId,reason);
      const candidateDiscarded=hostMaintenance.fail(requestId,error instanceof RestartDrainFailure
        ?new HostMaintenanceError(reason,error.statusCode):error);
      logSystemEvent("system.update_failed","system_update_failed",{requestId,operationKind:"update",reason,candidateDiscarded});
    });
    return operation;
  };

  const directDrain=async(timeoutMs=DEFAULT_RESTART_DRAIN_TIMEOUT_MS)=>{
    assertAvailable();
    const requestId="drain:"+randomUUID();
    begin(requestId,"draining",timeoutMs);
    try{
      const result=await drainForApprovedRestart(requestId,timeoutMs);
      current(requestId);
      repo.updateRestartRuntimeState({state:"idle",...currentRestartOwner(),failureReason:"direct_restart_drain_completed"});
      return result;
    }catch(error){
      markFailed(requestId,error instanceof Error?error.message:"unknown error");
      throw error;
    }
  };
  const buildHealthPayload = () => {
    const storage = {
      sqlitePath: deps.env.SQLITE_PATH,
      ...Object.fromEntries(
        SQLITE_SIDECAR_SUFFIXES.flatMap(({ key, suffix }) => {
          try {
            const stat = fs.statSync(`${deps.env.SQLITE_PATH}${suffix}`);
            return [[key, stat.size]];
          } catch {
            return [];
          }
        })
      )
    };
    const appServer = deps.getAppServerHealth?.() ?? { processStarted: true };
    const pendingApprovals = {
      pending: deps.store.countPendingApprovalsByStatus("pending"),
      timingOut: deps.store.countPendingApprovalsByStatus("timing_out"),
      forwarding: deps.store.countPendingApprovalsByStatus("forwarding")
    };
    const automation = deps.cronRuntime ? deps.cronRuntime.status() : { enabled: false, running: false, jobs: { total: 0, enabled: 0 } };
    const heartbeat = deps.heartbeatRuntime
      ? deps.heartbeatRuntime.status()
      : {
          enabled: false,
          running: false,
          scheduleKind: "interval" as const,
          intervalHour: 1,
          workspaceId: "default",
          conversationId: "heartbeat-main",
          runOnStartup: false
        };
    const restart = repo.refreshRestartRuntimeState();
    return {
      ok: appServer.processStarted,
      appServer,
      pendingApprovals,
      automation,
      heartbeat,
      storage,
      restart
    };
  };

  // Unauthenticated health is an allowlist: liveness and server identity only.
  // Operational detail stays on the authenticated GET /api/health.
  const buildPublicHealthPayload = () => {
    const ok = deps.getAppServerHealth?.().processStarted ?? true;
    return {
      status: ok ? "ok" : "degraded",
      ok,
      serverId: deps.store.devices.getOrCreateServerId(),
      apiVersion: "1"
    };
  };

  return {hostMaintenance,serverVersion,requestRestart,requestUpdate,directDrain,buildHealthPayload,buildPublicHealthPayload};
}
