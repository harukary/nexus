import { afterEach, describe, expect, it } from "vitest";

import { createTestStore } from "../../helpers/createTestStore.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";
import type { CronJobSchedule, CronJobTarget } from "../../../src/storage/types.js";

function addJob(
  store: SqliteStore,
  overrides: Partial<{
    id: string;
    name: string;
    enabled: boolean;
    schedule: CronJobSchedule;
    conversationId: string;
    target: CronJobTarget;
    message: string;
    deleteAfterRun: boolean;
    nextRunAtMs: number;
  }> = {}
): string {
  const id = overrides.id ?? "job-1";
  store.addCronJob({
    id,
    name: overrides.name ?? "test job",
    enabled: overrides.enabled ?? true,
    schedule: overrides.schedule ?? { kind: "every", everySec: 60 },
    workspaceId: "default",
    target: overrides.target ?? { kind: "conversation", conversationId: overrides.conversationId ?? "conv_1" },
    message: overrides.message ?? "ping",
    deleteAfterRun: overrides.deleteAfterRun ?? false,
    ...(overrides.nextRunAtMs !== undefined ? { nextRunAtMs: overrides.nextRunAtMs } : {})
  });
  return id;
}

describe("CronRepository (via SqliteStore facade)", () => {
  const stores: SqliteStore[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  function setup(): SqliteStore {
    const store = createTestStore();
    stores.push(store);
    return store;
  }

  describe("addCronJob + getCronJob", () => {
    it("persists a job with every schedule and returns it via getCronJob", () => {
      const store = setup();
      addJob(store, { id: "job-1", schedule: { kind: "every", everySec: 120 } });
      const got = store.getCronJob("job-1");
      expect(got).toMatchObject({
        id: "job-1",
        name: "test job",
        enabled: true,
        message: "ping",
        running: false,
        deleteAfterRun: false,
        schedule: { kind: "every", everySec: 120 }
      });
      expect(got?.lastRunAtMs).toBeUndefined();
    });

    it("returns null for unknown id", () => {
      const store = setup();
      expect(store.getCronJob("missing")).toBeNull();
    });

    it("persists a daily schedule with hour/minute/timezone round-trip", () => {
      const store = setup();
      addJob(store, {
        id: "job-daily",
        schedule: {
          kind: "daily",
          hour: 9,
          minute: 30,
          timeZone: "Asia/Tokyo"
        }
      });
      const got = store.getCronJob("job-daily");
      expect(got?.schedule).toEqual({
        kind: "daily",
        hour: 9,
        minute: 30,
        timeZone: "Asia/Tokyo"
      });
    });

    it("round-trips native target modes", () => {
      const store = setup();
      addJob(store, { id: "dedicated", target: { kind: "dedicated" } });
      addJob(store, { id: "per-run", target: { kind: "new_each_run" } });
      expect(store.getCronJob("dedicated")).toMatchObject({ target: { kind: "dedicated" }, conversationId: "conv_dedicated" });
      expect(store.getCronJob("per-run")).toMatchObject({ target: { kind: "new_each_run" }, conversationId: null });
      expect(store.countCronJobsForConversation("default", "conv_dedicated")).toBe(1);
    });
  });

  describe("listCronJobs", () => {
    it("excludes disabled jobs by default; includeDisabled=true returns them all", () => {
      const store = setup();
      addJob(store, { id: "j-on-1", enabled: true });
      addJob(store, { id: "j-off-1", enabled: false });
      addJob(store, { id: "j-on-2", enabled: true });

      const defaultList = store.listCronJobs();
      expect(defaultList.map((row) => row.id).sort()).toEqual(["j-on-1", "j-on-2"]);

      const allList = store.listCronJobs({ includeDisabled: true });
      expect(allList.map((row) => row.id).sort()).toEqual(["j-off-1", "j-on-1", "j-on-2"]);
    });

    it("orders by nextRunAtMs ASC with null pushed to the end", () => {
      const store = setup();
      addJob(store, { id: "j-no-next" });
      addJob(store, { id: "j-late", nextRunAtMs: 5_000 });
      addJob(store, { id: "j-soon", nextRunAtMs: 1_000 });

      const list = store.listCronJobs();
      expect(list.map((row) => row.id)).toEqual(["j-soon", "j-late", "j-no-next"]);
    });

    it("respects the limit", () => {
      const store = setup();
      for (let i = 0; i < 5; i += 1) {
        addJob(store, { id: `j-${i}` });
      }
      expect(store.listCronJobs({ limit: 2 }).length).toBe(2);
    });
  });

  describe("updateCronJob", () => {
    it("replaces fields and returns true; rerunning works while not running", () => {
      const store = setup();
      addJob(store, { id: "job-1", message: "old", schedule: { kind: "every", everySec: 60 } });
      const ok = store.updateCronJob({
        id: "job-1",
        name: "renamed",
        enabled: false,
        schedule: { kind: "every", everySec: 300 },
        target: { kind: "conversation", conversationId: "dm:1" },
        message: "new",
        deleteAfterRun: true
      });
      expect(ok).toBe(true);
      const got = store.getCronJob("job-1");
      expect(got).toMatchObject({
        name: "renamed",
        enabled: false,
        message: "new",
        deleteAfterRun: true,
        schedule: { kind: "every", everySec: 300 }
      });
    });

    it("returns false when the job is currently running", () => {
      const store = setup();
      addJob(store, { id: "job-1", nextRunAtMs: 1 });
      const claimed = store.claimCronJobForManualRun("job-1");
      expect(claimed).not.toBeNull();
      const ok = store.updateCronJob({
        id: "job-1",
        name: "x",
        enabled: true,
        schedule: { kind: "every", everySec: 60 },
        target: { kind: "conversation", conversationId: "dm:1" },
        message: "x",
        deleteAfterRun: false
      });
      expect(ok).toBe(false);
    });
  });

  describe("removeCronJob", () => {
    it("returns not_found for unknown id", () => {
      const store = setup();
      expect(store.removeCronJob("missing")).toBe("not_found");
    });

    it("returns removed for an idle job", () => {
      const store = setup();
      addJob(store, { id: "job-1" });
      expect(store.removeCronJob("job-1")).toBe("removed");
      expect(store.getCronJob("job-1")).toBeNull();
    });

    it("returns already_running when the job is in flight", () => {
      const store = setup();
      addJob(store, { id: "job-1", nextRunAtMs: 1 });
      store.claimCronJobForManualRun("job-1");
      expect(store.removeCronJob("job-1")).toBe("already_running");
      // Row is still there.
      expect(store.getCronJob("job-1")).not.toBeNull();
    });
  });

  describe("claim + finish lifecycle", () => {
    it("claimDueCronJobs picks rows with next_run_at_ms <= now and flips running=true", () => {
      const store = setup();
      addJob(store, { id: "j-due-1", nextRunAtMs: 100 });
      addJob(store, { id: "j-due-2", conversationId:"conv_2", nextRunAtMs: 200 });
      addJob(store, { id: "j-future", nextRunAtMs: 10_000 });
      addJob(store, { id: "j-no-next" });

      const claimed = store.claimDueCronJobs(500, 10);
      const ids = claimed.map((row) => row.id).sort();
      expect(ids).toEqual(["j-due-1", "j-due-2"]);
      expect(claimed.every((row) => row.running)).toBe(true);

      // Future + no-next stay running=false.
      expect(store.getCronJob("j-future")?.running).toBe(false);
      expect(store.getCronJob("j-no-next")?.running).toBe(false);
    });

    it("claimDueCronJobs respects the limit and orders ASC by next_run_at_ms", () => {
      const store = setup();
      addJob(store, { id: "j-c", conversationId:"conv_3", nextRunAtMs: 30 });
      addJob(store, { id: "j-a", nextRunAtMs: 10 });
      addJob(store, { id: "j-b", conversationId:"conv_2", nextRunAtMs: 20 });

      const claimed = store.claimDueCronJobs(100, 2);
      expect(claimed.map((row) => row.id)).toEqual(["j-a", "j-b"]);
    });

    it("serializes fixed targets before LIMIT, including ties and claims still preparing", () => {
      const store=setup();
      addJob(store,{id:"b",nextRunAtMs:10});
      addJob(store,{id:"a",nextRunAtMs:10});
      addJob(store,{id:"paused",enabled:false,nextRunAtMs:5});
      addJob(store,{id:"other",conversationId:"conv_2",nextRunAtMs:20});
      expect(store.claimDueCronJobs(50,2).map(job=>job.id)).toEqual(["a","other"]);
      expect(store.claimDueCronJobs(60,2)).toEqual([]);
      expect(store.getCronJob("b")).toMatchObject({running:false,nextRunAtMs:10});
    });

    it("leaves scheduled work due while a human send is reserved or uncertain",()=>{
      const store=setup();
      const identity={workspaceId:"default",conversationId:"conv_1",actorId:"fixture",requestId:"human"};
      store.conversations.ensure("default","conv_1");
      addJob(store,{nextRunAtMs:5});
      store.conversations.reserveSend({...identity,requestHash:"request"});
      expect(store.claimDueCronJobs(10,1)).toEqual([]);
      store.conversations.markSendUncertain(identity);
      expect(store.claimDueCronJobs(20,1)).toEqual([]);
      expect(store.getCronJob("job-1")).toMatchObject({nextRunAtMs:5,running:false});
      expect(store.listCronRuns({workspaceId:"default",limit:10})).toEqual([]);
    });

    it.each(["accepted","uncertain"] as const)("does not retry a busy callback with a %s receipt",status=>{
      const store=setup();
      const ws="default",conversationId="conv_1";
      store.conversations.ensure(ws,conversationId);
      addJob(store,{nextRunAtMs:5,schedule:{kind:"at",atMs:5}});
      const job=store.claimDueCronJobs(10,1)[0]!;
      store.beginCronDispatch(ws,job.runId,conversationId);
      const identity={workspaceId:ws,conversationId,actorId:"legacy:cron",requestId:job.requestKey};
      store.conversations.reserveSend({...identity,requestHash:"scheduled"});
      if(status==="accepted")store.conversations.acceptedSend({...identity,origin:"cron",inputKey:job.requestKey,
        text:"scheduled",backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start"});
      else store.conversations.markSendUncertain(identity);
      expect(store.finishCronJob({id:job.id,runId:job.runId,outcome:"failed",deferBusy:true,
        finishedAtMs:11,reschedule:job})).toMatchObject({updated:true,outcome:status});
      expect(store.getCronJob(job.id)?.enabled).toBe(false);
      expect(store.claimDueCronJobs(20,1)).toEqual([]);
    });

    it("claimCronJobForManualRun flips running=true and returns the job; second claim returns null", () => {
      const store = setup();
      addJob(store, { id: "job-1" });
      const first = store.claimCronJobForManualRun("job-1");
      expect(first?.running).toBe(true);
      const second = store.claimCronJobForManualRun("job-1");
      expect(second).toBeNull();
    });

    it("finishCronJob (status=ok) clears running and records last_status/duration", () => {
      const store = setup();
      addJob(store, { id: "job-1" });
      const claim=store.claimCronJobForManualRun("job-1")!;
      store.beginCronDispatch("default",claim.runId,"conv_1");
      const result=store.finishCronJob({
        id:"job-1",runId:claim.runId,outcome:"accepted",
        finishedAtMs:claim.claimedAtMs+250,nextRunAtMs:claim.claimedAtMs+2000
      });
      expect(result).toEqual({ removed: false, updated: true, outcome: "accepted" });
      const got = store.getCronJob("job-1");
      expect(got?.running).toBe(false);
      expect(got?.lastStatus).toBe("ok");
      expect(got?.lastDurationMs).toBe(250);
      expect(got?.lastRunAtMs).toBe(claim.claimedAtMs+250);
      expect(got?.nextRunAtMs).toBe(claim.claimedAtMs+2000);
    });

    it("finishCronJob (disable=true) sets enabled=false", () => {
      const store = setup();
      addJob(store, { id: "job-1" });
      const claim=store.claimCronJobForManualRun("job-1")!;
      store.beginCronDispatch("default",claim.runId,"conv_1");
      store.finishCronJob({
        id:"job-1",runId:claim.runId,outcome:"accepted",finishedAtMs:Date.now(),disable:true
      });
      expect(store.getCronJob("job-1")?.enabled).toBe(false);
    });

    it("finishCronJob (remove=true) deletes the row", () => {
      const store = setup();
      addJob(store, { id: "job-1" });
      const claim=store.claimCronJobForManualRun("job-1")!;
      store.beginCronDispatch("default",claim.runId,"conv_1");
      const result=store.finishCronJob({
        id:"job-1",runId:claim.runId,outcome:"accepted",finishedAtMs:Date.now(),remove:true
      });
      expect(result).toEqual({ removed: true, updated: true, outcome: "accepted" });
      expect(store.getCronJob("job-1")).toBeNull();
    });

    it.each(["accepted","failed","skipped"] as const)("keeps the due occurrence after a %s manual run",outcome=>{
      const store=setup();
      addJob(store,{id:"due",nextRunAtMs:100,schedule:{kind:"every",everySec:600}});
      const claim=store.claimCronJobForManualRun("due")!;
      if(outcome==="accepted")store.beginCronDispatch("default",claim.runId,"conv_1");
      store.finishCronJob({id:claim.id,runId:claim.runId,finishedAtMs:Date.now(),outcome,reschedule:claim});
      expect(store.getCronJob(claim.id)).toMatchObject({running:false,enabled:true,nextRunAtMs:100});
      expect(store.claimDueCronJobs(101,1)).toHaveLength(1);
    });

    it("settles schedule timing and its result from the exact persisted receipt",()=>{
      const store=setup();
      addJob(store,{id:"received",schedule:{kind:"every",everySec:600}});
      const draft=store.claimCronJobForManualRun("received")!;
      const identity={workspaceId:"default",conversationId:"scheduled-thread",actorId:"legacy:cron",requestId:draft.requestKey};
      store.beginCronDispatch("default",draft.runId,identity.conversationId);
      store.conversations.reserveSend({...identity,requestHash:"scheduled-input",input:{text:"Task",fileRefs:[],artifactIds:[]}});
      store.conversations.acceptedSend({...identity,origin:"cron",inputKey:draft.requestKey,text:"Task",
        backendKind:"codex",backendSessionId:"native",turnId:"accepted",mode:"start"});
      const finishedAtMs=draft.claimedAtMs+100;
      expect(store.finishCronJob({id:draft.id,runId:draft.runId,outcome:"failed",finishedAtMs,
        reasonCode:"callback_failed",reschedule:{...draft,resetInterval:true}})).toEqual({updated:true,removed:false,outcome:"accepted"});
      expect(store.getCronJob(draft.id)).toMatchObject({enabled:true,lastStatus:"ok",nextRunAtMs:finishedAtMs+600000});
      expect(store.getCronRun("default",draft.runId)).toMatchObject({state:"accepted",reasonCode:null});
    });

    it("recoverStaleRunningCronJobs(0) flips long-running rows back to idle with last_status=error", () => {
      const store = setup();
      addJob(store, { id: "job-1" });
      store.claimCronJobForManualRun("job-1");
      const recovered = store.recoverStaleRunningCronJobs(0);
      expect(recovered).toEqual(["job-1"]);
      const got = store.getCronJob("job-1");
      expect(got?.running).toBe(false);
      expect(got?.lastStatus).toBe("error");
      expect(got?.lastError).toBe("stale running state recovered");
    });
  });

});
