import path from "node:path";
import {pathToFileURL} from "node:url";
import type {AgentBackendPort} from "../backends/port.js";
import type {SqliteStore} from "../storage/sqlite.js";
import type {ConversationService} from "../conversations/service.js";
import {observeThreadNativeIdle} from "../conversations/native-idle.js";
import type {BrowserScope} from "../../scripts/cli/browser/browser-scope.mjs";
import type {BrowserDisposition,BrowserMaintenanceOptions,BrowserMaintenanceResult} from "../../scripts/cli/browser/browser-session.mjs";

type OwnerDeps={store:SqliteStore;workspaceId:string;service:ConversationService;agent:Pick<AgentBackendPort,"getThreadRunState"|"listPendingQuestions"|"getCapabilities">};
type Apply=(disposition:BrowserDisposition)=>Promise<void>;

/** Decisions come from the durable execution owner, not elapsed time alone.
 * The browser's per-session lock is already held. For reversible Thread idle
 * work, take the same Thread lock as dispatch and recheck the observed head.
 * Terminal task receipts and deleted-Thread tombstones are irreversible. */
export function createBrowserOwnerPolicy(deps:OwnerDeps){
  const {store,workspaceId,service,agent}=deps;
  const repo=store.conversations,queue=store.conversationQueue;
  return async(scope:BrowserScope,throttled:boolean,apply:Apply):Promise<void>=>{
    if(scope.kind==="manual"||scope.workspaceId!==workspaceId)return;
    const id=scope.conversationId;
    if(scope.kind==="execution"){
      const task=store.getTask(scope.executionId);
      if(task?.workspaceId===workspaceId&&task.conversationId===id&&
          task.finishedAt&&["succeeded","failed"].includes(task.status)){
        await apply("close");
      }
      return;
    }
    if(repo.isDeleted(workspaceId,id)){await apply("close");return;}
    if(throttled)return;
    const idleCandidate=()=>{
      const thread=repo.get(workspaceId,id);
      if(!thread||repo.requiresRecovery(workspaceId,id)||queue.busy({workspaceId,conversationId:id},thread.generation))return null;
      const last=queue.latestTurn({workspaceId,conversationId:id},thread.generation);
      // No terminal evidence is not a terminal state. Archived Threads have
      // passed the archive guard and can keep their tabs, but not live work.
      if(last?!["completed","failed","interrupted"].includes(last.status):!thread.archivedAt)return null;
      return {thread,last};
    };
    const candidate=idleCandidate();
    if(!candidate)return;
    if(!await observeThreadNativeIdle(store,agent,candidate.thread))return;
    await service.tryWithThreadLock(id,async()=>{
      const current=idleCandidate();
      if(!current||current.thread.generation!==candidate.thread.generation||
        current.thread.executionHeadBackend!==candidate.thread.executionHeadBackend||
        current.thread.executionHeadSessionId!==candidate.thread.executionHeadSessionId||
        JSON.stringify(current.last)!==JSON.stringify(candidate.last))return;
      await apply("throttle");
    });
  };
}

/** A bounded pass on the existing host task reconciliation tick. No separate
 * timer, process supervisor or browser-specific persistence service. */
export class BrowserMaintenance {
  private cursor="";
  private nextSweep=0;
  private stopped=false;
  private inFlight:Promise<void>|null=null;
  private readonly withOwner:BrowserMaintenanceOptions["withOwner"];
  constructor(private readonly deps:OwnerDeps&{
    nexusHome:string;repoRoot:string;enabled:()=>boolean;
    onFailure:(count:number)=>void;
    sweep?:(home:string,options:BrowserMaintenanceOptions)=>Promise<BrowserMaintenanceResult>;
  }){
    this.withOwner=createBrowserOwnerPolicy(deps);
  }
  tick(now=Date.now()):Promise<void>{
    if(this.stopped||this.inFlight||now<this.nextSweep||!this.deps.enabled())return Promise.resolve();
    this.nextSweep=now+30_000;
    const run=async()=>{
      try{
        // Use the installed source module (the CLI is not transpiled into dist).
        const sweep=this.deps.sweep??(await import(pathToFileURL(path.join(this.deps.repoRoot,"scripts","cli","browser","browser-session.mjs")).href) as typeof import("../../scripts/cli/browser/browser-session.mjs")).maintainBrowserSessions;
        const result=await sweep(this.deps.nexusHome,{
          after:this.cursor,withOwner:this.withOwner,
          shouldContinue:()=>!this.stopped&&this.deps.enabled()
        });
        this.cursor=result.after;
        if(result.failures)this.deps.onFailure(result.failures);
      }catch{this.deps.onFailure(1);}
    };
    const job=run().finally(()=>{this.inFlight=null;});
    this.inFlight=job;
    return job;
  }
  async stop(){
    this.stopped=true;
    await this.inFlight;
  }
}
