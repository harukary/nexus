import { afterEach, describe, expect, it } from "vitest";

import { createTestStore } from "../../helpers/createTestStore.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";

function createTask(store: SqliteStore, id: string): void {
  store.createTask({
    id,
    workspaceId: "default",
    conversationId: "conversation-1",
    command: ["echo", "ok"],
    commandDisplay: "echo ok",
    cwd: "/tmp",
    logPath: `/tmp/${id}.log`,
    resultPath: `/tmp/${id}.json`
  });
}

describe("TaskRepository (via SqliteStore facade)", () => {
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

  it("allows only monotonic task transitions and reports lost races", () => {
    const store = setup();
    createTask(store, "task-transition-1");

    expect(store.markTaskStarted({ id: "task-transition-1", pid: 123 })).toBe(true);
    expect(store.markTaskStarted({ id: "task-transition-1", pid: 456 })).toBe(false);
    expect(
      store.markTaskFinished({
        id: "task-transition-1",
        status: "succeeded",
        exitCode: 0
      })
    ).toBe(true);
    expect(
      store.markTaskFinished({
        id: "task-transition-1",
        status: "failed",
        exitCode: 1,
        lastError: "stale update"
      })
    ).toBe(false);

    expect(store.getTask("task-transition-1")).toMatchObject({
      status: "succeeded",
      pid: 123,
      exitCode: 0
    });

    createTask(store, "task-transition-2");
    expect(
      store.markTaskFinished({
        id: "task-transition-2",
        status: "failed",
        exitCode: 1
      })
    ).toBe(true);
    expect(store.markTaskStarted({ id: "task-transition-2", pid: 789 })).toBe(false);
    expect(store.getTask("task-transition-2")).toMatchObject({ status: "failed", exitCode: 1 });
  });

  it("reclaims stale started-notification claims without allowing the old owner to finish or release", () => {
    const store = setup();
    createTask(store, "task-start-notification-1");
    expect(store.markTaskStarted({ id: "task-start-notification-1" })).toBe(true);

    expect(
      store.claimTaskStartNotification({
        id: "task-start-notification-1",
        token: "sending:start-1",
        leaseSec: 300
      })
    ).toBe(true);
    expect(store.getTask("task-start-notification-1")?.notifiedStartedAt).toBeUndefined();
    expect(
      store.claimTaskStartNotification({
        id: "task-start-notification-1",
        token: "sending:start-2",
        leaseSec: 300
      })
    ).toBe(false);

    store.migrate(
      `UPDATE tasks
          SET started_notification_claimed_at = datetime('now', '-301 seconds')
        WHERE id = 'task-start-notification-1';`
    );
    expect(
      store.claimTaskStartNotification({
        id: "task-start-notification-1",
        token: "sending:start-2",
        leaseSec: 300
      })
    ).toBe(true);
    expect(
      store.completeTaskStartNotification({ id: "task-start-notification-1", token: "sending:start-1" })
    ).toBe(false);
    expect(
      store.releaseTaskStartNotification({ id: "task-start-notification-1", token: "sending:start-1" })
    ).toBe(false);
    expect(
      store.completeTaskStartNotification({ id: "task-start-notification-1", token: "sending:start-2" })
    ).toBe(true);
    expect(store.getTask("task-start-notification-1")?.notifiedStartedAt).toBeDefined();
    expect(
      store.claimTaskStartNotification({
        id: "task-start-notification-1",
        token: "sending:start-3"
      })
    ).toBe(false);
  });

  it("releases and reclaims finished-notification claims with token-safe completion", () => {
    const store = setup();
    createTask(store, "task-finish-notification-1");
    expect(
      store.markTaskFinished({
        id: "task-finish-notification-1",
        status: "succeeded",
        exitCode: 0
      })
    ).toBe(true);

    expect(
      store.claimTaskFinishNotification({
        id: "task-finish-notification-1",
        token: "sending:finish-1",
        leaseSec: 300
      })
    ).toBe(true);
    expect(
      store.claimTaskFinishNotification({
        id: "task-finish-notification-1",
        token: "sending:finish-2",
        leaseSec: 300
      })
    ).toBe(false);
    expect(
      store.releaseTaskFinishNotification({ id: "task-finish-notification-1", token: "sending:finish-1" })
    ).toBe(true);
    expect(
      store.claimTaskFinishNotification({
        id: "task-finish-notification-1",
        token: "sending:finish-2",
        leaseSec: 300
      })
    ).toBe(true);

    store.migrate(
      `UPDATE tasks
          SET finished_notification_claimed_at = datetime('now', '-301 seconds')
        WHERE id = 'task-finish-notification-1';`
    );
    expect(
      store.claimTaskFinishNotification({
        id: "task-finish-notification-1",
        token: "sending:finish-3",
        leaseSec: 300
      })
    ).toBe(true);
    expect(
      store.completeTaskFinishNotification({ id: "task-finish-notification-1", token: "sending:finish-2" })
    ).toBe(false);
    expect(
      store.releaseTaskFinishNotification({ id: "task-finish-notification-1", token: "sending:finish-2" })
    ).toBe(false);
    expect(
      store.completeTaskFinishNotification({ id: "task-finish-notification-1", token: "sending:finish-3" })
    ).toBe(true);
    expect(store.getTask("task-finish-notification-1")?.notifiedFinishedAt).toBeDefined();
    expect(
      store.claimTaskFinishNotification({
        id: "task-finish-notification-1",
        token: "sending:finish-4"
      })
    ).toBe(false);
  });
});
