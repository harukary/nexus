import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { HostManagement, SystemActivityResponse } from "@nexus/client/types";
import {
  hostStatusInterval,
  liveActivityInterval,
  newlyShownStale,
  operationsInterval,
  PROJECT_REEVALUATE_MS,
  projectPagePolicy,
  reevaluationDelay,
  runningSheetInterval,
  signatureChanged,
} from "../src/utils/pollingPolicy";

// React Query skips interval timers without a window.
vi.hoisted(() => { vi.stubGlobal("window", {}); });
afterAll(() => { vi.unstubAllGlobals(); });

const activity = (patch: Partial<SystemActivityResponse> = {}): SystemActivityResponse => ({
  startedAt: "2026-01-01T00:00:00.000Z", restartState: "idle", cronEnabled: true,
  jobs: [], tasks: [], history: [], ...patch,
});

describe("polling intervals", () => {
  it("speeds up live activity only while work runs in a live subview", () => {
    const restarting = activity({ restartState: "draining" });
    expect(liveActivityInterval("running", activity())).toBe(30_000);
    expect(liveActivityInterval("attention", restarting)).toBe(10_000);
    expect(liveActivityInterval("history", restarting)).toBe(30_000);
    expect(liveActivityInterval("automation", restarting)).toBe(30_000);
    expect(liveActivityInterval("context", restarting)).toBe(false);
  });

  it("uses the fast cadence for running operations, hosts and sheets", () => {
    expect(operationsInterval([{ state: "running" }])).toBe(2_500);
    expect(operationsInterval([{ state: "succeeded" }])).toBe(60_000);
    const host = { maintenanceBusy: false, checking: false, restart: { state: "idle" }, operation: null } as unknown as HostManagement;
    expect(hostStatusInterval(host)).toBe(30_000);
    expect(hostStatusInterval({ ...host, restart: { ...host.restart, state: "restarting" } })).toBe(5_000);
    expect(runningSheetInterval(true)).toBe(5_000);
    expect(runningSheetInterval(false)).toBe(30_000);
  });

  it("treats the first operations read as a baseline", () => {
    const seen: Record<string, string> = {};
    expect(signatureChanged(seen, "host", "[]")).toBe(false);
    expect(signatureChanged(seen, "host", "[]")).toBe(false);
    expect(signatureChanged(seen, "host", "[1]")).toBe(true);
    expect(signatureChanged(seen, "other", "[1]")).toBe(false);
  });

  it("is what UsageScreen uses before reading provider management again", () => {
    const source = readFileSync(new URL("../src/features/tabs/UsageScreen.tsx", import.meta.url), "utf8");
    expect(source).toContain("if(signatureChanged(previousOperations.current,");
  });
});

const page = { index: 0, enabled: true, shown: false, searching: false, reordering: false, withThreadsOnly: false };

describe("project page polling", () => {
  it("polls only shown first pages, and nothing periodically while searching", () => {
    expect(projectPagePolicy({ ...page, shown: true }).refetchInterval).toBe(30_000);
    expect(projectPagePolicy(page).refetchInterval).toBe(false);
    expect(projectPagePolicy({ ...page, shown: true, index: 1 }).refetchInterval).toBe(false);
    expect(projectPagePolicy({ ...page, shown: true, searching: true }).refetchInterval).toBe(false);
    expect(projectPagePolicy({ ...page, shown: true, reordering: true }).refetchInterval).toBe(false);
    expect(projectPagePolicy({ ...page, withThreadsOnly: true })).toEqual({
      staleTime: PROJECT_REEVALUATE_MS, refetchInterval: reevaluationDelay,
    });
  });

  it("refreshes a stale group when it comes into view", () => {
    const now = 1_000_000;
    const shown = [{ key: "old", dataUpdatedAt: now - 40_000 }, { key: "fresh", dataUpdatedAt: now - 5_000 }, { key: "unread", dataUpdatedAt: 0 }];
    expect(newlyShownStale(new Set(), shown, now)).toEqual(["old"]);
    expect(newlyShownStale(new Set(["old"]), shown, now)).toEqual([]);
  });

  describe("five minute ceiling", () => {
    beforeEach(() => { vi.useFakeTimers(); focusManager.setFocused(true); });
    afterEach(() => { vi.useRealTimers(); focusManager.setFocused(undefined); });

    it("counts from the last read, even across leaving the screen", async () => {
      const client = new QueryClient();
      const queryFn = vi.fn(async () => Date.now());
      const options = (enabled: boolean) => ({
        queryKey: ["page"], queryFn, ...projectPagePolicy({ ...page, enabled, withThreadsOnly: true }),
      });
      const observer = new QueryObserver(client, options(true));
      const unsubscribe = observer.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(queryFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PROJECT_REEVALUATE_MS - 60_000);
      observer.setOptions(options(false));
      observer.setOptions(options(true));
      expect(queryFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(queryFn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(PROJECT_REEVALUATE_MS);
      expect(queryFn).toHaveBeenCalledTimes(3);
      unsubscribe();
      client.clear();
    });
  });
});
