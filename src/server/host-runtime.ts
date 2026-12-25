import type { BotWakeRuntime } from "../bots/wake-runtime.js";
import type { InputQueue } from "../conversations/input-queue.js";
import type { BrowserMaintenance } from "../runtime/browser-maintenance.js";
import type { CloudHostLink } from "../runtime/cloud-host-link.js";
import type { CronRuntime } from "../runtime/cron-runtime.js";
import type { HeartbeatRuntime } from "../runtime/heartbeat-runtime.js";
import type { HostMaintenance } from "../runtime/host-maintenance.js";
import type { RestartStartupOperation } from "../runtime/restart-activity.js";
import type { HostPowerController } from "../runtime/host-power.js";

interface HostServices {
  maintenance: Pick<HostMaintenance, "recover"|"completeStartup">;
  power?: Pick<HostPowerController, "start" | "stop">;
  queue: Pick<InputQueue, "start" | "stop">;
  browser: Pick<BrowserMaintenance, "tick" | "stop">;
  pollTasks: () => Promise<void>;
  cloud?: Pick<CloudHostLink, "start" | "stop">;
  heartbeat?: Pick<HeartbeatRuntime, "start" | "shutdown">;
  cron?: Pick<CronRuntime, "start" | "shutdown">;
  bots?: Pick<BotWakeRuntime, "start" | "stop">;
}

/** One listener lifetime. Construction and Fastify plugin registration are inert.
 * The process owner starts us after binding; preClose drains before port handoff. */
export class HostRuntime {
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private poll: Promise<void> | null = null;
  private active = false;
  private confirmingUpdate = false;

  constructor(private readonly services: HostServices) {}

  get accepting(): boolean { return this.active&&!this.confirmingUpdate; }

  start(operation:RestartStartupOperation|null=null,confirmRelease?:()=>void): Promise<void> {
    if (this.stopping) return Promise.reject(new Error("host_runtime_closed"));
    return this.starting ??= this.activate(operation,confirmRelease);
  }

  private async activate(operation:RestartStartupOperation|null,confirmRelease?:()=>void): Promise<void> {
    const { maintenance, cloud, power, queue, browser, heartbeat, cron } = this.services;
    this.confirmingUpdate=maintenance.recover(operation)||Boolean(confirmRelease);
    cloud?.start();
    power?.start();
    this.active = true;
    queue.start();
    if(!this.confirmingUpdate)this.pollOnce();
    this.timer = setInterval(() => {
      if(this.confirmingUpdate)return;
      this.pollOnce();
      void browser.tick().catch(() => console.warn("nexus.browser_tick_failed"));
    }, 2_000);
    // Candidate startup must not dispatch its startup heartbeat before
    // confirming the update. Ordinary startup preserves the existing tick.
    await heartbeat?.start(this.confirmingUpdate?{runStartupTick:false}:undefined);
    if (this.active) {
      cron?.start();
      confirmRelease?.();
      maintenance.completeStartup();
      const wasConfirming=this.confirmingUpdate;
      this.confirmingUpdate=false;
      if(wasConfirming)this.pollOnce();
      this.services.bots?.start();
    }
  }

  private pollOnce(): void {
    // Retain the actual in-flight pass, not the reconciler's busy no-op.
    this.poll ??= this.services.pollTasks()
      .catch(() => console.warn("nexus.task_poll_failed"))
      .finally(() => { this.poll = null; });
  }

  stop(): Promise<void> {
    return this.stopping ??= this.drain();
  }

  private async drain(): Promise<void> {
    this.active = false;
    if (this.timer) clearInterval(this.timer);
    if (!this.starting) return;
    const { cron, heartbeat, cloud, browser, queue, power } = this.services;
    const result = await Promise.allSettled([
      this.starting.catch(() => { /* Startup errors belong to the caller of start. */ }),
      cron?.shutdown(), heartbeat?.shutdown(), this.poll,
      browser.stop(), queue.stop(), power?.stop(), cloud?.stop(), this.services.bots?.stop()
    ]);
    const failures = result.flatMap(item => item.status === "rejected" ? [item.reason] : []);
    if (failures.length) throw new AggregateError(failures, "host_runtime_drain_failed");
  }
}
