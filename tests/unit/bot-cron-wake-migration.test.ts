import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { TEST_MIGRATIONS } from "../helpers/migrations.js";

it("keeps existing schedules and their runs unattributed when upgrading 062", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const at = TEST_MIGRATIONS.findIndex(m => m.name.startsWith("063_"));
    expect(TEST_MIGRATIONS[at - 1]?.name).toMatch(/^062_/);
    for (const migration of TEST_MIGRATIONS.slice(0, at)) db.exec(migration.sql);
    db.exec(`INSERT INTO cron_jobs(id,name,enabled,trigger_json,workspace_id,conversation_id,target_kind,
        message,delete_after_run,running,created_at,updated_at)
      VALUES('old','Resume',1,'{"kind":"schedule","schedule":{"kind":"at","atMs":100}}','default','work',
        'conversation','Resume',1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,started_at_ms,state,request_key)
      VALUES('run','default','old','Resume','scheduled','conversation',100,'preparing','old-key')`);
    db.exec(TEST_MIGRATIONS[at]!.sql);
    expect(db.prepare("SELECT id,work_actor_id FROM cron_jobs").all()).toEqual([{id:"old",work_actor_id:null}]);
    expect(db.prepare("SELECT request_key,work_actor_id FROM cron_runs").all()).toEqual([{request_key:"old-key",work_actor_id:null}]);
  } finally {
    db.close();
  }
});
