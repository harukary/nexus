import type {AgentBackendPort} from "../backends/port.js";
import {readAntigravityUsage,readClaudeUsage} from "../backends/usage-readers.js";
import type {Env} from "../config/env.js";
import {codexUsageWindows} from "../backends/usage-service.js";
import type {CloudOutboxRepository} from "../storage/cloud-outbox-repository.js";

/** Matches the default remaining usage at which Goals stop continuing. */
const LOW_REMAINING_PERCENT=10;
const MIN_INTERVAL_MS=5*60_000;
const ALERTED_INTERVAL_MS=10*60_000;

type Level="ok"|"low"|"exhausted";
export type UsageSample={usedPercent:number};

export function usageLevel(windows:UsageSample[]):Level {
  const remaining=Math.min(...windows.map(window=>100-window.usedPercent));
  return remaining<=0?"exhausted":remaining<=LOW_REMAINING_PERCENT?"low":"ok";
}

/** Reads quota only while notifications are enabled: after new turn activity,
 * and periodically while an alert is open so recovery is noticed. */
export class UsageAlertMonitor {
  private timer:NodeJS.Timeout|null=null;
  private pending:Promise<void>|null=null;
  private readonly checked=new Map<string,{at:number;activity:string|null}>();
  constructor(private readonly outbox:CloudOutboxRepository,
    private readonly readers:Record<string,()=>Promise<UsageSample[]>>,
    private readonly now:()=>number=Date.now) {}
  start():void {
    if(this.timer)return;
    this.timer=setInterval(()=>{
      this.pending??=this.tick().catch(()=>{/* Alerts must not interrupt Core. */}).finally(()=>{this.pending=null;});
    },60_000);
    this.timer.unref();
  }
  async stop():Promise<void>{
    if(this.timer)clearInterval(this.timer);
    this.timer=null;
    await this.pending;
  }
  async tick():Promise<void>{
    if(!this.outbox.enabled())return;
    for(const [backend,read] of Object.entries(this.readers)){
      const previous=this.outbox.usageLevel(backend),last=this.checked.get(backend);
      const activity=this.outbox.latestTurnActivity(backend),now=this.now();
      const due=previous!=="ok"?!last||now-last.at>=ALERTED_INTERVAL_MS:
        activity!==null&&(!last||(activity!==last.activity&&now-last.at>=MIN_INTERVAL_MS));
      if(!due)continue;
      this.checked.set(backend,{at:now,activity});
      let windows:UsageSample[];
      // A failed read is not evidence that usage changed.
      try{windows=await read();}catch{continue;}
      if(!windows.length)continue;
      const level=usageLevel(windows);
      // Falling from exhausted to low is not yet a recovery.
      if(level===previous||(previous==="exhausted"&&level==="low"))continue;
      this.outbox.recordUsage(backend,level,level==="ok"?"usage.recovered":level==="low"?"usage.low":"usage.exhausted",now);
    }
  }
}

/** OpenCode reports token statistics only, so it has no limit to watch. */
export function createUsageAlerts(input:{outbox:CloudOutboxRepository;env:Env;agent:AgentBackendPort;
  enabled:{codex:boolean;claude:boolean;antigravity:boolean}}):UsageAlertMonitor {
  const {env,agent}=input,readers:Record<string,()=>Promise<UsageSample[]>>={};
  if(input.enabled.codex)readers.codex=async()=>codexUsageWindows(await agent.readAccountRateLimits!())
    .flatMap(window=>window.usedPercent===null?[]:[{usedPercent:window.usedPercent}]);
  if(input.enabled.claude)readers.claude=async()=>{
    const usage=await readClaudeUsage({command:env.CLAUDE_COMMAND,home:env.CLAUDE_HOME});
    return [usage.session,usage.week].filter(window=>window!==null);
  };
  if(input.enabled.antigravity)readers.antigravity=async()=>{
    const usage=await readAntigravityUsage({command:env.ANTIGRAVITY_COMMAND,nexusHome:env.NEXUS_HOME});
    return usage.groups.flatMap(group=>group.buckets).filter(bucket=>!bucket.disabled)
      .map(bucket=>({usedPercent:(1-bucket.remainingFraction)*100}));
  };
  return new UsageAlertMonitor(input.outbox,readers);
}
