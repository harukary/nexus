import fs from "node:fs";

import type { AgentBackendPort } from "../backends/port.js";
import type { RuntimeConversationSender } from "../conversations/service.js";
import type { EventBus } from "../core/event-bus.js";
import { computeNextRunAtMs } from "./cron-schedule.js";
import type { SqliteStore } from "../storage/sqlite.js";

interface HeartbeatRuntimeDeps {
  enabled: boolean;
  intervalSec: number;
  scheduleKind?: "interval" | "daily";
  dailyHour?: number;
  dailyMinute?: number;
  timeZone?: string;
  workspaceId: string;
  conversationId: string;
  heartbeatPlanPath: string;
  runOnStartup: boolean;
  appServerClient: AgentBackendPort;
  sendConversationMessage?: RuntimeConversationSender;
  store: SqliteStore;
  eventBus: EventBus;
}

interface LoadedHeartbeatPlan {
  lines: string[];
  body: string;
  lineCount: number;
  charCount: number;
}

interface TickTargetPlan {
  conversationId: string;
  planBody: string;
}

export class HeartbeatRuntime {
  private timer: NodeJS.Timeout | null = null;
  private runToken: object | null = null;
  private closing = false;
  private inFlight: Promise<void> | null = null;
  private enabled: boolean;
  private intervalSec: number;
  private scheduleKind: "interval" | "daily";
  private dailyHour: number | undefined;
  private dailyMinute: number | undefined;
  private timeZone: string | undefined;
  private workspaceId: string;
  private conversationId: string;
  private runOnStartup: boolean;

  constructor(private readonly deps: HeartbeatRuntimeDeps) {
    this.enabled = deps.enabled;
    this.intervalSec = deps.intervalSec;
    this.scheduleKind = deps.scheduleKind ?? "interval";
    this.dailyHour = deps.dailyHour;
    this.dailyMinute = deps.dailyMinute;
    this.timeZone = deps.timeZone;
    this.workspaceId = deps.workspaceId;
    this.conversationId = deps.conversationId;
    this.runOnStartup = deps.runOnStartup;
  }

  status(): {
    enabled: boolean;
    running: boolean;
    intervalSec: number;
    intervalHour: number;
    scheduleKind: "interval" | "daily";
    dailyHour?: number;
    dailyMinute?: number;
    timeZone?: string;
    workspaceId: string;
    conversationId: string;
    runOnStartup: boolean;
  } {
    return {
      enabled: this.enabled,
      running: this.runToken !== null,
      intervalSec: this.intervalSec,
      intervalHour: Math.max(1, Math.round(this.intervalSec / 3600)),
      scheduleKind: this.scheduleKind,
      ...(this.dailyHour !== undefined ? { dailyHour: this.dailyHour } : {}),
      ...(this.dailyMinute !== undefined ? { dailyMinute: this.dailyMinute } : {}),
      ...(this.timeZone ? { timeZone: this.timeZone } : {}),
      workspaceId: this.workspaceId,
      conversationId: this.conversationId,
      runOnStartup: this.runOnStartup
    };
  }

  async start(input?: { runStartupTick?: boolean }): Promise<void> {
    if (this.closing || !this.enabled || this.runToken) {
      return;
    }

    const token = {};
    this.runToken = token;
    try {
      const runStartupTick = input?.runStartupTick ?? true;
      if (runStartupTick && this.runOnStartup) {
        await this.tick();
      }
      this.armNextTick(token);
    } catch (error) {
      if (this.runToken === token) this.runToken = null;
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.runToken = null;
    if (!this.timer) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
  }

  /** Unlike reconfiguration, final shutdown must not rearm or abandon a send. */
  async shutdown(): Promise<void> {
    this.closing = true;
    await this.stop();
    await this.inFlight;
  }

  updateConfig(input: {
    enabled: boolean;
    intervalSec: number;
    scheduleKind?: "interval" | "daily";
    dailyHour?: number;
    dailyMinute?: number;
    timeZone?: string;
    workspaceId: string;
    conversationId: string;
    runOnStartup: boolean;
  }): void {
    const version = (this.configVersion = (this.configVersion ?? 0) + 1);
    this.enabled = input.enabled;
    this.intervalSec = input.intervalSec;
    this.scheduleKind = input.scheduleKind ?? "interval";
    this.dailyHour = input.dailyHour;
    this.dailyMinute = input.dailyMinute;
    this.timeZone = input.timeZone;
    this.workspaceId = input.workspaceId;
    this.conversationId = input.conversationId;
    this.runOnStartup = input.runOnStartup;
    void this.stop();
    // Reconfigure should not be treated as process startup or overlap an in-flight tick.
    if (this.enabled) {
      if (this.inFlight) {
        const pending = this.inFlight;
        void pending.finally(() => {
          if (this.configVersion === version && !this.closing && this.enabled) {
            void this.start({ runStartupTick: false });
          }
        });
      } else {
        void this.start({ runStartupTick: false });
      }
    }
  }

  private armNextTick(token: object): void {
    if (!this.enabled || this.runToken !== token) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delayMs = this.resolveNextDelayMs(Date.now());
    this.timer = setTimeout(() => {
      if (this.runToken !== token) return;
      this.timer = null;
      void this.runScheduledTick(token).catch((error) => {
        // tick's error reporting can fail when its database is unavailable.
        console.warn(JSON.stringify({
          tag: "nexus.heartbeat_tick_failed",
          message: error instanceof Error ? error.message : String(error)
        }));
      });
    }, delayMs);
  }

  private resolveNextDelayMs(nowMs: number): number {
    if (this.scheduleKind !== "daily") {
      return this.intervalSec * 1000;
    }
    const nextRunAtMs = computeNextRunAtMs(
      {
        kind: "daily",
        hour: this.dailyHour ?? 0,
        minute: this.dailyMinute ?? 0,
        timeZone: this.timeZone ?? "UTC"
      },
      nowMs
    );
    return Math.max(1_000, nextRunAtMs - nowMs);
  }

  private async runScheduledTick(token: object): Promise<void> {
    try {
      await this.tick();
    } finally {
      this.armNextTick(token);
    }
  }

  private loadHeartbeatPlan(): LoadedHeartbeatPlan | null {
    if (!fs.existsSync(this.deps.heartbeatPlanPath)) {
      return null;
    }
    const raw = fs.readFileSync(this.deps.heartbeatPlanPath, "utf8");
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+$/g, ""))
      .filter((line) => {
        const trimmed = line.trim();
        return trimmed.length > 0 && !trimmed.startsWith("#");
      });
    if (lines.length === 0) {
      return null;
    }
    const body = lines.join("\n");
    return {
      lines,
      body,
      lineCount: lines.length,
      charCount: body.length
    };
  }

  private buildHeartbeatMessage(planBody: string): string {
    return [
      "Read HEARTBEAT.md tasks and follow them strictly.",
      "",
      "[HEARTBEAT_TASKS]",
      planBody
    ].join("\n");
  }

  private configVersion = 0;

  private resolveTickTargetPlans(plan: LoadedHeartbeatPlan, workspaceId: string, conversationId: string): TickTargetPlan[] {
    const normalized = conversationId.trim().toLowerCase();
    if (normalized === "auto" || normalized === "*") {
      this.deps.store.addEventLog({
        workspaceId,
        source: "system",
        eventType: "heartbeat.skipped",
        payloadJson: JSON.stringify({
          conversationId,
          reason: "heartbeat_target_auto_not_supported"
        })
      });
      this.deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "heartbeat_skipped" } });
      return [];
    }
    return [{ conversationId, planBody: plan.body }];
  }

  private rememberHeartbeatThreadBinding(input: {
    workspaceId: string;
    conversationId: string;
    threadId: string;
    turnId?: string;
  }): void {
    const preferred = this.deps.store.getPreferredBackendSession({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId
    });
    if (preferred?.backendKind === "codex" && preferred.backendSessionId === input.threadId) {
      this.deps.store.upsertConversationThread({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        threadId: input.threadId
      });
    } else {
      const legacy = this.deps.store.getConversationThread({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId
      });
      if (legacy?.threadId === input.threadId) {
        this.deps.store.deleteConversationThread({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId
        });
      }
    }

  }

  private async tick(): Promise<void> {
    if (this.closing || this.inFlight) return;
    this.inFlight = this.sendTick();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  private async sendTick(): Promise<void> {
    const tickId = Date.now();
    const workspaceId = this.workspaceId;
    const conversationId = this.conversationId;
    const version = this.configVersion;
    try {
      const plan = this.loadHeartbeatPlan();
      if (!plan) {
        this.deps.store.addEventLog({
          workspaceId,
          source: "system",
          eventType: "heartbeat.skipped",
          payloadJson: JSON.stringify({
            conversationId,
            reason: "heartbeat_plan_empty_or_missing",
            path: this.deps.heartbeatPlanPath
          })
        });
        this.deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "heartbeat_skipped" } });
        return;
      }
      this.deps.store.addEventLog({
        workspaceId,
        source: "system",
        eventType: "heartbeat.plan_loaded",
        payloadJson: JSON.stringify({
          conversationId,
          path: this.deps.heartbeatPlanPath,
          lineCount: plan.lineCount,
          charCount: plan.charCount
        })
      });
      this.deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "heartbeat_plan_loaded" } });
      const targetPlans = this.resolveTickTargetPlans(plan, workspaceId, conversationId);
      if (targetPlans.length === 0) {
        return;
      }

      for (const targetPlan of targetPlans) {
        if (this.closing || this.configVersion !== version) return;
        const targetConversationId = targetPlan.conversationId;
        const message = this.buildHeartbeatMessage(targetPlan.planBody);
        const sendHeartbeat = () => {
          // A periodic check is not a request to interrupt or defer user work.
          const input = {workspaceId,conversationId:targetConversationId,message,requireStart:true};
          return this.deps.sendConversationMessage
            ? this.deps.sendConversationMessage({...input,origin:"heartbeat",
                inputKey:`heartbeat:${tickId}:${targetConversationId}`})
            : this.deps.appServerClient.sendUserMessage({ ...input, origin: "heartbeat" });
        };
        try {
          const result=await sendHeartbeat();
          if (!this.deps.sendConversationMessage) {
            this.deps.store.recordConversationInput({
              workspaceId, conversationId: targetConversationId,
              inputKey: `heartbeat:${result.threadId}:${result.turnId}`, origin: "heartbeat",
              backendKind: null, backendSessionId: result.threadId, turnId: result.turnId
            });
          }
          this.rememberHeartbeatThreadBinding({
            workspaceId,
            conversationId: targetConversationId,
            threadId: result.threadId,
            turnId: result.turnId
          });
          this.deps.store.addEventLog({
            workspaceId,
            source: "system",
            eventType: "heartbeat.sent",
            payloadJson: JSON.stringify({
              configuredConversationId: conversationId,
              conversationId: targetConversationId,
              threadId: result.threadId,
              turnId: result.turnId
            })
          });
          this.deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "heartbeat_sent" } });
        } catch (error) {
          this.deps.store.addEventLog({
            workspaceId,
            source: "system",
            eventType: "heartbeat.failed",
            payloadJson: JSON.stringify({
              configuredConversationId: conversationId,
              conversationId: targetConversationId,
              message: error instanceof Error ? error.message : "unknown error"
            })
          });
          this.deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "heartbeat_failed" } });
        }
      }
    } catch (error) {
      this.deps.store.addEventLog({
        workspaceId,
        source: "system",
        eventType: "heartbeat.failed",
        payloadJson: JSON.stringify({
          conversationId,
          message: error instanceof Error ? error.message : "unknown error"
        })
      });
      this.deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "heartbeat_failed" } });
    }
  }
}
