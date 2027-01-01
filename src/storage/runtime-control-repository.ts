import type { DatabaseSync } from "node:sqlite";

import type { AutomationSettings } from "./types.js";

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
}
