import { describe, expect, it } from "vitest";
import { formatListTime } from "@nexus/client/time";

describe("formatListTime", () => {
  const now = new Date(2026, 11, 23, 12, 0);
  const iso = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();

  it("shows the clock time within 24 hours, including yesterday", () => {
    expect(formatListTime(iso(2026, 11, 23, 9, 5), now)).toBe("09:05");
    expect(formatListTime(iso(2026, 11, 22, 12, 1), now)).toBe("12:01");
  });

  it("shows the date from 24 hours on, with the year when it differs", () => {
    expect(formatListTime(iso(2026, 11, 22, 12, 0), now)).toBe("12/22");
    expect(formatListTime(iso(2025, 11, 31, 8, 0), now)).toBe("2025/12/31");
  });

  it("reads SQLite timestamps as UTC and hides unreadable values", () => {
    const utc = new Date(Date.UTC(2026, 11, 23, 2, 0));
    expect(formatListTime("2026-12-23 02:00:00", new Date(utc.getTime() + 1000))).toBe(formatListTime(utc.toISOString(), now));
    expect(formatListTime("", now)).toBe("");
  });
});
