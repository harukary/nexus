import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { describe, expect, it } from "vitest";

import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-retention-worker-"));
  return path.join(dir, "nexus.sqlite3");
}

function runRetentionWorker(workerData: Record<string, number | string>) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const worker = new Worker(new URL("../../src/storage/retention-worker.ts", import.meta.url), {
      workerData,
      execArgv: ["--import", "tsx"]
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`retention worker exited with code ${code}`));
      }
    });
  });
}

describe("retention worker", () => {
  it("never VACUUMs the live runtime database after retention deletes", async () => {
    const dbPath = makeTempDb();
    const store = new SqliteStore(dbPath);
    applyTestMigrations(store);

    const values = Array.from({ length: 6 }, (_, index) =>
      `('default','conv','thread','turn-${index}','req-${index}','turn/completed', json_object('payload', printf('%0*d', 16384, 0)), datetime('now', '-40 days'))`
    ).join(",\n");

    store.migrate(`
INSERT INTO codex_backend_events (workspace_id, conversation_id, thread_id, turn_id, request_id, event_method, payload_json, created_at)
VALUES
${values};
INSERT INTO claude_backend_events (workspace_id, conversation_id, thread_id, turn_id, request_id, event_type, payload_json, created_at)
VALUES ('default','conv','thread','turn-claude','req-claude','backend.claude.turn_completed','{}', datetime('now', '-40 days'));
INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','conv');
INSERT INTO conversation_message_bodies(id,text) VALUES (1,'Durable input');
INSERT INTO conversation_messages(workspace_id,conversation_id,generation,backend_kind,backend_session_id,direction,kind,phase,item_key,body_id,created_at)
VALUES ('default','conv',0,'codex','thread','inbound','user','final','input:old',1,datetime('now','-40 days'));
    `.trim());
    store.close();

    const result = await runRetentionWorker({
      dbPath,
      eventLogDays: 30,
      backendEventDays: 30,
      eventLogMaxRows: 200000,
      codexBackendEventMaxRows: 500000,
      opencodeBackendEventMaxRows: 250000,
      claudeBackendEventMaxRows: 250000,
      autoVacuumMinDeletedRows: 1,
      autoVacuumMinIntervalMinutes: 720
    });

    expect(result.codexBackendEvents).toBe(6);
    expect(result.claudeBackendEvents).toBe(1);
    expect(result.vacuumAttempted).toBe(false);
    expect(result.vacuumCompleted).toBe(false);
    expect(result.vacuumSkippedReason).toBe("explicit_compact_required");
    expect(result.vacuumBytesBefore).toBeUndefined();
    expect(result.vacuumBytesAfter).toBeUndefined();
    const reopened = new SqliteStore(dbPath);
    try {
      expect(reopened.conversations.listMessages("default", "conv", 10).map(message => message.text)).toEqual(["Durable input"]);
    } finally {
      reopened.close();
    }
  });
});
