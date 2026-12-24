import { afterEach, describe, expect, it } from "vitest";

import { createTestStore } from "../../helpers/createTestStore.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";

describe("RuntimeControlRepository (via SqliteStore facade)", () => {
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

  describe("host restart runtime state", () => {
    it("initial state is idle with generation=0", () => {
      const store = setup();
      const state = store.host.getRestartRuntimeState();
      expect(state.state).toBe("idle");
      expect(state.generation).toBe(0);
      expect(state.requestId).toBeUndefined();
    });

    it("updateRestartRuntimeState replaces all fields and returns the new row", () => {
      const store = setup();
      const next = store.host.updateRestartRuntimeState({
        state: "draining",
        requestId: "req-1",
        ownerPid: 12345,
        ownerStartedAt: "2026-01-01T00:00:00Z",
        startedAt: "2026-01-01T00:00:01Z",
        deadlineAt: "2026-01-01T00:05:00Z",
        failureReason: null
      });
      expect(next.state).toBe("draining");
      expect(next.requestId).toBe("req-1");
      expect(next.ownerPid).toBe(12345);
      expect(next.deadlineAt).toBe("2026-01-01T00:05:00Z");
    });

    it("bumpGeneration=true increments generation; default keeps it", () => {
      const store = setup();
      const a = store.host.updateRestartRuntimeState({ state: "draining", bumpGeneration: true });
      expect(a.generation).toBe(1);
      const b = store.host.updateRestartRuntimeState({ state: "restarting" });
      expect(b.generation).toBe(1);
      const c = store.host.updateRestartRuntimeState({ state: "failed", bumpGeneration: true });
      expect(c.generation).toBe(2);
    });

    it("expires a restart once and releases all admission gates",()=>{
      const store=setup(),host=store.host;
      host.updateRestartRuntimeState({state:"restarting",requestId:"expired",ownerPid:100,
        deadlineAt:new Date(Date.now()-1000).toISOString(),bumpGeneration:true});
      expect(host.maintenanceActive()).toBe(false);
      expect(host.refreshRestartRuntimeState()).toMatchObject({state:"failed",requestId:"expired",
        ownerPid:100,generation:1,failureReason:"restart_restarting_deadline_exceeded"});
      expect(host.maintenanceActive()).toBe(false);
      const logs=store.listEventLogsByTypes({eventTypes:["system.restart_runtime_expired"],limit:10});
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!.payloadJson)).toMatchObject({requestId:"expired",previousState:"restarting",operationKind:"restart"});
    });

    it("reserves maintenance but admits work during preparation, then settles expired cutover",()=>{
      const store=setup(),host=store.host;
      host.beginUpdate({operationId:"update",sourceRevision:"a".repeat(40),targetRevision:"b".repeat(40)});
      expect(host.maintenanceActive()).toBe(true);
      expect(host.executionBlocked()).toBe(false);
      host.settleUpdate("update","building");
      host.updateRestartRuntimeState({state:"restarting",requestId:"update",deadlineAt:new Date(Date.now()-1000).toISOString()});
      expect(host.maintenanceActive()).toBe(true);
      expect(host.update()?.state).toBe("building");
      host.settleUpdate("update","restarting");
      expect(host.maintenanceActive()).toBe(false);
      expect(host.update()).toMatchObject({state:"failed",failureCode:"restart_unconfirmed"});
      expect(store.listEventLogsByTypes({eventTypes:["system.restart_runtime_expired"],limit:10})).toHaveLength(1);
    });

    it("recoverRestartRuntimeState returns null when already idle", () => {
      const store = setup();
      const recovered = store.host.recoverRestartRuntimeState({
        ownerPid: 1,
        ownerStartedAt: "2026-01-01T00:00:00Z",
        failureReason: "boot"
      });
      expect(recovered).toBeNull();
    });

    it("recoverRestartRuntimeState resets to idle and records failureReason when non-idle", () => {
      const store = setup();
      store.host.updateRestartRuntimeState({
        state: "draining",
        requestId: "req-1",
        ownerPid: 999,
        ownerStartedAt: "2026-01-01T00:00:00Z"
      });
      const recovered = store.host.recoverRestartRuntimeState({
        ownerPid: 1,
        ownerStartedAt: "2026-01-02T00:00:00Z",
        failureReason: "startup ownership recovery"
      });
      expect(recovered?.state).toBe("idle");
      expect(recovered?.ownerPid).toBe(1);
      expect(recovered?.failureReason).toBe("startup ownership recovery");
      expect(recovered?.requestId).toBeUndefined();
    });
  });

  describe("automation settings", () => {
    it("returns a row with default flags", () => {
      const store = setup();
      const settings = store.getAutomationSettings();
      expect(typeof settings.cronEnabled).toBe("boolean");
      expect(typeof settings.cronTickSec).toBe("number");
    });

    it("updateAutomationSettings persists new values", () => {
      const store = setup();
      const updated = store.updateAutomationSettings({ cronEnabled: true, cronTickSec: 300 });
      expect(updated).toMatchObject({ cronEnabled: true, cronTickSec: 300 });
      expect(store.getAutomationSettings()).toMatchObject({ cronEnabled: true, cronTickSec: 300 });
    });
  });

  describe("heartbeat settings", () => {
    it("interval schedule round-trips cleanly", () => {
      const store = setup();
      const updated = store.updateHeartbeatSettings({
        enabled: true,
        intervalHour: 3,
        scheduleKind: "interval",
        workspaceId: "default",
        conversationId: "dm:1",
        runOnStartup: true
      });
      expect(updated).toMatchObject({
        enabled: true,
        intervalHour: 3,
        scheduleKind: "interval",
        conversationId: "dm:1",
        runOnStartup: true
      });
      expect(updated.dailyHour).toBeUndefined();
    });

    it("daily schedule persists hour/minute/timezone", () => {
      const store = setup();
      const updated = store.updateHeartbeatSettings({
        enabled: true,
        intervalHour: 24,
        scheduleKind: "daily",
        dailyHour: 9,
        dailyMinute: 30,
        timeZone: "Asia/Tokyo",
        workspaceId: "default",
        conversationId: "dm:1",
        runOnStartup: false
      });
      expect(updated).toMatchObject({
        scheduleKind: "daily",
        dailyHour: 9,
        dailyMinute: 30,
        timeZone: "Asia/Tokyo"
      });
    });

    it("intervalHour clamps to a minimum of 1 hour (3600 sec floor)", () => {
      const store = setup();
      const updated = store.updateHeartbeatSettings({
        enabled: true,
        intervalHour: 0,
        scheduleKind: "interval",
        workspaceId: "default",
        conversationId: "dm:1",
        runOnStartup: false
      });
      expect(updated.intervalHour).toBe(1);
    });
  });

});
