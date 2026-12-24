import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { CronRepository } from "../../src/storage/cron-repository.js";

type RetryFn = <T>(operation: () => T, operationName?: string) => T;

describe("sqlite repository retry coverage", () => {
  it("wraps cron due-claim queries in executeWithRetry", () => {
    const all = vi.fn(() => []);
    const prepare = vi.fn(() => ({ all }));
    const executeWithRetry: RetryFn = vi.fn(<T>(operation: () => T) => operation()) as RetryFn;
    const repo = new CronRepository({prepare,exec:vi.fn()} as unknown as DatabaseSync,executeWithRetry);

    expect(repo.claimDueCronJobs(Date.now(), 8)).toEqual([]);
    expect(executeWithRetry).toHaveBeenCalledWith(expect.any(Function), "claimDueCronJobs");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(all).toHaveBeenCalledTimes(1);
  });

});
