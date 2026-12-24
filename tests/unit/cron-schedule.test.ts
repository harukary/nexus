import { describe, expect, it } from "vitest";

import { computeNextRunAtMs, normalizeSchedule } from "../../src/runtime/cron-schedule.js";

describe("cron-schedule", () => {
  it("computes next hourly wall-clock run in timezone", () => {
    const now = Date.parse("2026-03-11T00:07:00Z");
    const next = computeNextRunAtMs({ kind: "hourly", minute: 15, timeZone: "Asia/Tokyo" }, now);
    expect(new Date(next).toISOString()).toBe("2026-03-11T00:15:00.000Z");
  });

  it("computes next daily wall-clock run in timezone", () => {
    const now = Date.parse("2026-03-11T00:07:00Z");
    const next = computeNextRunAtMs({ kind: "daily", hour: 10, minute: 30, timeZone: "Asia/Tokyo" }, now);
    expect(new Date(next).toISOString()).toBe("2026-03-11T01:30:00.000Z");
  });

  it("computes next fixed-interval wall-clock run in timezone", () => {
    const now = Date.parse("2026-03-19T02:20:00Z");
    const next = computeNextRunAtMs({ kind: "interval", everySec: 10800, hour: 0, minute: 15, timeZone: "Asia/Tokyo" }, now);
    expect(new Date(next).toISOString()).toBe("2026-03-19T03:15:00.000Z");
  });

  it("computes next weekly wall-clock run in timezone", () => {
    const now = Date.parse("2026-03-11T00:07:00Z");
    const next = computeNextRunAtMs({ kind: "weekly", weekday: 4, hour: 9, minute: 0, timeZone: "Asia/Tokyo" }, now);
    expect(new Date(next).toISOString()).toBe("2026-03-12T00:00:00.000Z");
  });

  it("fills default timezone for wall-clock schedules", () => {
    const schedule = normalizeSchedule({ kind: "daily", hour: 9, minute: 0, timeZone: "" } as any);
    expect(schedule.kind).toBe("daily");
    if (schedule.kind === "daily") {
      expect(schedule.timeZone.length).toBeGreaterThan(0);
    }
  });

  it("fills default timezone for fixed-interval wall-clock schedules", () => {
    const schedule = normalizeSchedule({ kind: "interval", everySec: 10800, hour: 0, minute: 15, timeZone: "" } as any);
    expect(schedule.kind).toBe("interval");
    if (schedule.kind === "interval") {
      expect(schedule.timeZone.length).toBeGreaterThan(0);
    }
  });
});
