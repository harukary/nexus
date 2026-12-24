import type { DatabaseSync } from "node:sqlite";

export interface RuntimeSettingsRecord {
  model: string;
  approvalPolicy: string;
  webSearchMode: "disabled" | "cached" | "live";
  cwdPolicy: "restricted" | "unrestricted";
  updatedAt: string;
}

export class RuntimeSettingsRepository {
  constructor(private readonly db: DatabaseSync) {}

  getSettings(): RuntimeSettingsRecord {
    const row = this.db
      .prepare(
        `SELECT model,
                approval_policy,
                web_search_mode,
                cwd_policy,
                updated_at
         FROM runtime_settings WHERE id = 1`
      )
      .get() as
      | {
          model: string;
          approval_policy: string;
          web_search_mode: "disabled" | "cached" | "live";
          cwd_policy: "restricted" | "unrestricted";
          updated_at: string;
        }
      | undefined;

    if (!row) {
      throw new Error("runtime_settings row is missing");
    }

    return {
      model: row.model,
      approvalPolicy: row.approval_policy,
      webSearchMode: row.web_search_mode,
      cwdPolicy: row.cwd_policy,
      updatedAt: row.updated_at
    };
  }

  updateSettings(
    settings: Pick<
      RuntimeSettingsRecord,
      "model" | "approvalPolicy" | "webSearchMode" | "cwdPolicy"
    >
  ): RuntimeSettingsRecord {
    this.db
      .prepare(
        `UPDATE runtime_settings
         SET model = @model,
             approval_policy = @approvalPolicy,
             web_search_mode = @webSearchMode,
             cwd_policy = @cwdPolicy,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = 1`
      )
      .run({
        model: settings.model,
        approvalPolicy: settings.approvalPolicy,
        webSearchMode: settings.webSearchMode,
        cwdPolicy: settings.cwdPolicy,
      });

    return this.getSettings();
  }
}
