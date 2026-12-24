import type { DatabaseSync } from "node:sqlite";

import type { AutomationSettings, HeartbeatSettings } from "./types.js";

export class RuntimeControlRepository {
  constructor(private readonly db: DatabaseSync) {}

  getAutomationSettings(): AutomationSettings {
    const row = this.db
      .prepare(
        `SELECT cron_enabled AS cronEnabled,
                cron_tick_sec AS cronTickSec,
                updated_at AS updatedAt
         FROM automation_settings
         WHERE id = 1`
      )
      .get() as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error("automation_settings row is missing");
    }
    return {
      cronEnabled: Number(row.cronEnabled) === 1,
      cronTickSec: Number(row.cronTickSec),
      updatedAt: String(row.updatedAt)
    };
  }

  updateAutomationSettings(input: { cronEnabled: boolean; cronTickSec: number }): AutomationSettings {
    this.db
      .prepare(
        `UPDATE automation_settings
         SET cron_enabled = @cronEnabled,
             cron_tick_sec = @cronTickSec,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = 1`
      )
      .run({
        cronEnabled: input.cronEnabled ? 1 : 0,
        cronTickSec: input.cronTickSec
      });
    return this.getAutomationSettings();
  }

  getHeartbeatSettings(): HeartbeatSettings {
    const row = this.db
      .prepare(
        `SELECT enabled,
                interval_sec AS intervalSec,
                schedule_kind AS scheduleKind,
                schedule_timezone AS scheduleTimezone,
                schedule_hour AS scheduleHour,
                schedule_minute AS scheduleMinute,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                run_on_startup AS runOnStartup,
                updated_at AS updatedAt
         FROM heartbeat_settings
         WHERE id = 1`
      )
      .get() as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error("heartbeat_settings row is missing");
    }
    return {
      enabled: Number(row.enabled) === 1,
      intervalHour: Math.max(1, Math.round(Number(row.intervalSec) / 3600)),
      scheduleKind: String(row.scheduleKind ?? "interval") === "daily" ? "daily" : "interval",
      ...(row.scheduleHour !== null && row.scheduleHour !== undefined ? { dailyHour: Number(row.scheduleHour) } : {}),
      ...(row.scheduleMinute !== null && row.scheduleMinute !== undefined ? { dailyMinute: Number(row.scheduleMinute) } : {}),
      ...(row.scheduleTimezone ? { timeZone: String(row.scheduleTimezone) } : {}),
      workspaceId: String(row.workspaceId),
      conversationId: String(row.conversationId),
      runOnStartup: Number(row.runOnStartup) === 1,
      updatedAt: String(row.updatedAt)
    };
  }

  updateHeartbeatSettings(input: {
    enabled: boolean;
    intervalHour: number;
    scheduleKind?: "interval" | "daily";
    dailyHour?: number;
    dailyMinute?: number;
    timeZone?: string;
    workspaceId: string;
    conversationId: string;
    runOnStartup: boolean;
  }): HeartbeatSettings {
    const intervalSec = Math.max(3600, Math.round(input.intervalHour) * 3600);
    const scheduleKind = input.scheduleKind ?? "interval";
    this.db
      .prepare(
        `UPDATE heartbeat_settings
         SET enabled = @enabled,
             interval_sec = @intervalSec,
             schedule_kind = @scheduleKind,
             schedule_timezone = @scheduleTimezone,
             schedule_hour = @scheduleHour,
             schedule_minute = @scheduleMinute,
             workspace_id = @workspaceId,
             conversation_id = @conversationId,
             run_on_startup = @runOnStartup,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = 1`
      )
      .run({
        enabled: input.enabled ? 1 : 0,
        intervalSec,
        scheduleKind,
        scheduleTimezone: scheduleKind === "daily" ? (input.timeZone ?? "UTC") : null,
        scheduleHour: scheduleKind === "daily" ? input.dailyHour ?? null : null,
        scheduleMinute: scheduleKind === "daily" ? input.dailyMinute ?? null : null,
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        runOnStartup: input.runOnStartup ? 1 : 0
      });
    return this.getHeartbeatSettings();
  }

}
