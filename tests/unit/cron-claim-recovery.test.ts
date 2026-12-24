import { expect, it, vi } from "vitest";
import { CronRuntime } from "../../src/runtime/cron-runtime.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { EventBus } from "../../src/core/event-bus.js";
import { applyTestMigrations } from "../helpers/migrations.js";

function setup(send: () => Promise<{threadId: string; turnId: string}>) {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  const runtime = new CronRuntime({ enabled: true, workspaceId: "default", store, eventBus: new EventBus(),
    tickMs: 1000, appServerClient: { sendUserMessage: send,
      resumeConversation: async () => ({ threadId: "session" }), waitUntilThreadIdle: async () => {},
      submitApproval: async () => {}, listModels: async () => ({ data: [], nextCursor: null }), close: async () => {}
    }, sendConversationMessage: send });
  const job = runtime.createJob({ name: "recover", enabled: true, schedule: { kind: "every", everySec: 60 },
    target: { kind: "conversation", conversationId: "cron" }, message: "work", deleteAfterRun: false });
  const tick = () => (runtime as unknown as {tick: () => Promise<void>}).tick();
  return { store, runtime, job, tick };
}

it("recovers a recent orphan claim after its lease expires following fast restart", async () => {
  const send = vi.fn(async () => ({ threadId: "session", turnId: "turn" }));
  const { store, runtime, job, tick } = setup(send);
  try {
    const claim=store.claimCronJobForManualRun(job.id)!;
    runtime.start();
    expect(store.getCronJob(job.id)?.running).toBe(true);
    store.migrate("UPDATE cron_jobs SET updated_at = datetime('now', '-120 seconds'), next_run_at_ms = 0");
    await tick();
    expect(send).not.toHaveBeenCalled();
    expect(store.getCronJob(job.id)).toMatchObject({running:false,enabled:false,lastStatus:"error"});
    expect(store.getCronRun("default",claim.runId)).toMatchObject({state:"interrupted",conversationId:null});
  } finally { runtime.stop(); store.close(); }
});

it("does not recover a long-running claim still owned by this runtime", async () => {
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  const send = vi.fn(async () => { await waiting; return { threadId: "session", turnId: "turn" }; });
  const { store, runtime, job, tick } = setup(send);
  try {
    await runtime.runJobNow(job.id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    store.migrate("UPDATE cron_jobs SET updated_at = datetime('now', '-120 seconds'), next_run_at_ms = 0");
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.getCronJob(job.id)?.running).toBe(true);
    finish();
    await vi.waitFor(() => expect(store.getCronJob(job.id)?.running).toBe(false));
  } finally { finish(); runtime.stop(); store.close(); }
});
