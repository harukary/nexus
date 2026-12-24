import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, it } from "vitest";

it.each(["heartbeat", "scheduled-cron", "manual-cron"])("contains %s background errors even when DB reporting fails", (mode) => {
  // Run actual timers in a child: an uncaught background rejection must fail the
  // test through the child's exit status rather than crash the Vitest worker.
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { CronRuntime } from './src/runtime/cron-runtime.ts';
    import { HeartbeatRuntime } from './src/runtime/heartbeat-runtime.ts';
    import { SqliteStore } from './src/storage/sqlite.ts';
    import { EventBus } from './src/core/event-bus.ts';
    import { applyTestMigrations } from './tests/helpers/migrations.ts';
    const mode = ${JSON.stringify(mode)};
    const store = new SqliteStore(':memory:');
    applyTestMigrations(store);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-timer-errors-'));
    const keepAlive = setTimeout(() => { throw new Error('runtime did not recover'); }, 2000);
    let sends = 0;
    let resolveSent;
    const sent = new Promise((resolve) => { resolveSent = resolve; });
    let runtime;
    const client = { sendUserMessage: async () => {
      sends++;
      void runtime.stop();
      resolveSent();
      return { threadId: 'thread', turnId: 'turn' };
    } };
    const deps = { enabled: true, workspaceId: 'default', store, eventBus: new EventBus(), appServerClient: client };
    const log = store.addEventLog.bind(store);
    try {
      if (mode === 'heartbeat') {
        const plan = path.join(root, 'HEARTBEAT.md');
        fs.writeFileSync(plan, 'do work');
        runtime = new HeartbeatRuntime({ ...deps, intervalSec: .01, runOnStartup: false,
          conversationId: 'heartbeat', heartbeatPlanPath: plan });
        let failures = 2;
        store.addEventLog = (input) => { if (failures-- > 0) throw new Error('database is locked'); return log(input); };
        await runtime.start();
      } else {
        runtime = new CronRuntime({ ...deps, tickMs: 10, sendConversationMessage: client.sendUserMessage });
        const createJob = (name) => runtime.createJob({ name, enabled: true, schedule: { kind: 'every', everySec: 60 },
          target: { kind: 'conversation', conversationId: 'cron' }, message: 'do work', deleteAfterRun: false });
        const job = createJob('first');
        if (mode === 'scheduled-cron') {
          store.migrate('UPDATE cron_jobs SET next_run_at_ms = 0');
          const claim = store.claimDueCronJobs.bind(store);
          let failClaim = true;
          store.claimDueCronJobs = (...args) => { if (failClaim) { failClaim = false; throw new Error('claim database is locked'); } return claim(...args); };
          store.addEventLog = (input) => { if (input.eventType === 'cron.tick_failed') throw new Error('database is locked'); return log(input); };
          runtime.start();
        } else {
          const second = createJob('second');
          let failures = 2;
          store.addEventLog = (input) => { if (failures-- > 0) throw new Error('database is locked'); return log(input); };
          await runtime.runJobNow(job.id);
          await new Promise(setImmediate);
          if (runtime.activeClaims.size !== 0) throw new Error('failed manual claim retained');
          await runtime.runJobNow(second.id);
        }
      }
      await sent;
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (runtime.status().running) throw new Error('stopped owner rearmed timer');
      if (sends !== 1) throw new Error('unexpected repeated send: ' + sends);
      console.log(JSON.stringify({ sends, running: runtime.status().running }));
    } finally { await runtime?.stop(); clearTimeout(keepAlive); store.close(); fs.rmSync(root, { recursive: true, force: true }); }
  `], { cwd: path.resolve(import.meta.dirname, "../.."), encoding: "utf8", timeout: 5000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain(mode === "heartbeat" ? "nexus.heartbeat_tick_failed" : "nexus.cron_tick_failed");
  expect(JSON.parse(result.stdout.trim())).toEqual({ sends: 1, running: false });
});
