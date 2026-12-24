import { afterEach, describe, expect, it } from "vitest";

import { createTestStore } from "../../helpers/createTestStore.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";

function seedSampleLogs(store: SqliteStore): void {
  store.addEventLog({ workspaceId: "default", source: "ui", eventType: "settings.updated", payloadJson: "{}" });
  store.addEventLog({ workspaceId: "default", source: "system", eventType: "outbound.enqueued", payloadJson: "{}" });
  store.addEventLog({ workspaceId: "default", source: "discord", eventType: "inbound.accepted", payloadJson: "{}" });
  store.addEventLog({ workspaceId: "default", source: "system", eventType: "outbound.sent", payloadJson: "{}" });
  store.addEventLog({ workspaceId: "default", source: "system", eventType: "outbound.enqueued", payloadJson: "{}" });
}

describe("EventLogRepository (via SqliteStore facade)", () => {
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

  describe("addEventLog", () => {
    it("returns the inserted row id and persists the row", () => {
      const store = setup();
      const id = store.addEventLog({
        workspaceId: "default",
        source: "ui",
        eventType: "settings.updated",
        payloadJson: JSON.stringify({ model: "x" })
      });
      expect(id).toBeGreaterThan(0);
      const rows = store.listEventLogs(10);
      expect(rows[0]).toMatchObject({
        id,
        source: "ui",
        eventType: "settings.updated"
      });
    });
  });

  describe("listEventLogs(numeric limit)", () => {
    it("returns the latest rows in DESC id order", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogs(10);
      expect(rows.length).toBe(5);
      // DESC id => newest first => last seeded (outbound.enqueued) at index 0
      expect(rows[0]?.eventType).toBe("outbound.enqueued");
      expect(rows.at(-1)?.eventType).toBe("settings.updated");
    });

    it("respects the limit", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogs(2);
      expect(rows.length).toBe(2);
    });
  });

  describe("listEventLogs(filter object)", () => {
    it("filters by source", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogs({ limit: 100, source: "system" });
      expect(rows.every((row) => row.source === "system")).toBe(true);
      // 3 system rows: outbound.enqueued, outbound.sent, outbound.enqueued
      expect(rows.length).toBe(3);
    });

    it("filters by eventType (exact match)", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogs({ limit: 100, eventType: "outbound.enqueued" });
      expect(rows.length).toBe(2);
      expect(rows.every((row) => row.eventType === "outbound.enqueued")).toBe(true);
    });

    it("ignores blank eventType filter", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogs({ limit: 100, eventType: "   " });
      expect(rows.length).toBe(5);
    });

    it("createdFrom in the future returns no rows", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogs({ limit: 100, createdFrom: "9999-01-01 00:00:00" });
      expect(rows.length).toBe(0);
    });

    it("combines source + eventType filters with AND", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogs({
        limit: 100,
        source: "system",
        eventType: "outbound.sent"
      });
      expect(rows.length).toBe(1);
      expect(rows[0]?.source).toBe("system");
      expect(rows[0]?.eventType).toBe("outbound.sent");
    });
  });

  describe("listEventLogsByTypes", () => {
    it("returns rows matching any of the listed event types", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogsByTypes({
        eventTypes: ["outbound.enqueued", "outbound.sent"],
        limit: 100
      });
      const types = rows.map((row) => row.eventType).sort();
      expect(types).toEqual(["outbound.enqueued", "outbound.enqueued", "outbound.sent"]);
    });

    it("returns empty array when no event types are provided", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogsByTypes({ eventTypes: [], limit: 100 });
      expect(rows).toEqual([]);
    });

    it("trims/filters blank entries from eventTypes input", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogsByTypes({
        eventTypes: ["  ", "outbound.sent"],
        limit: 100
      });
      expect(rows.length).toBe(1);
      expect(rows[0]?.eventType).toBe("outbound.sent");
    });

    it("respects the limit (DESC by id)", () => {
      const store = setup();
      seedSampleLogs(store);
      const rows = store.listEventLogsByTypes({
        eventTypes: ["outbound.enqueued", "outbound.sent"],
        limit: 2
      });
      expect(rows.length).toBe(2);
      // Newest first
      expect(rows[0]?.eventType).toBe("outbound.enqueued");
    });
  });
});
