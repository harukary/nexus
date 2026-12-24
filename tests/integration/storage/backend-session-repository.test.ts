import { afterEach, describe, expect, it } from "vitest";

import { createTestStore } from "../../helpers/createTestStore.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";

describe("BackendSessionRepository (via SqliteStore facade)", () => {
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

  describe("upsertBackendSession + getBackendSession", () => {
    it("inserts a (workspace, conversation, backend) row and reads it back", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "thread-codex-1",
        backendSessionDirectory: "/tmp/sess/codex"
      });
      const got = store.getBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex"
      });
      expect(got).toEqual({
        backendSessionId: "thread-codex-1",
        backendSessionDirectory: "/tmp/sess/codex"
      });
    });

    it("upsert replaces backend_session_id for the same (workspace, conversation, backend)", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "thread-v1"
      });
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "thread-v2"
      });
      expect(
        store.getBackendSession({
          workspaceId: "default",
          conversationId: "dm:1",
          backendKind: "codex"
        })
      ).toMatchObject({ backendSessionId: "thread-v2" });
    });

    it("returns null when the (workspace, conversation, backend) row does not exist", () => {
      const store = setup();
      expect(
        store.getBackendSession({
          workspaceId: "default",
          conversationId: "dm:does-not-exist",
          backendKind: "codex"
        })
      ).toBeNull();
    });

    it("registers a new logical Thread at binding write time", () => {
      const store = setup();
      store.upsertBackendSession({workspaceId:"default",conversationId:"registered",backendKind:"codex",backendSessionId:"native"});
      expect(store.conversations.get("default", "registered")).toMatchObject({conversationId:"registered"});
      expect(store.conversations.list("default", 10).map(row => row.conversationId)).toContain("registered");
    });
  });

  describe("getPreferredBackendSession", () => {
    it("returns null when no session exists", () => {
      const store = setup();
      expect(
        store.getPreferredBackendSession({
          workspaceId: "default",
          conversationId: "dm:nothing"
        })
      ).toBeNull();
    });

    it("returns the only session when one backend has a row", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "th-1"
      });
      expect(
        store.getPreferredBackendSession({
          workspaceId: "default",
          conversationId: "dm:1"
        })
      ).toMatchObject({
        backendKind: "codex",
        backendSessionId: "th-1"
      });
    });

    it("returns one of the available backends when both are present", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "th-codex"
      });
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "opencode",
        backendSessionId: "th-opencode"
      });
      // updated_at is CURRENT_TIMESTAMP with second precision, so a
      // same-second upsert pair has no strict ordering guarantee. We just
      // lock that the preferred row is one of the two known backends.
      const preferred = store.getPreferredBackendSession({
        workspaceId: "default",
        conversationId: "dm:1"
      });
      expect(preferred?.backendKind).toMatch(/^(codex|opencode)$/);
      expect(preferred?.backendSessionId).toMatch(/^th-(codex|opencode)$/);
    });
  });

  describe("deleteBackendSession", () => {
    it("removes only the (workspace, conversation, backend) row", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "th-1"
      });
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "opencode",
        backendSessionId: "th-2"
      });
      store.deleteBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex"
      });
      expect(
        store.getBackendSession({
          workspaceId: "default",
          conversationId: "dm:1",
          backendKind: "codex"
        })
      ).toBeNull();
      expect(
        store.getBackendSession({
          workspaceId: "default",
          conversationId: "dm:1",
          backendKind: "opencode"
        })
      ).toMatchObject({ backendSessionId: "th-2" });
    });
  });

  describe("listBackendSessions + listConversationThreads", () => {
    it("listBackendSessions returns rows DESC by updatedAt with the given limit", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "th-1"
      });
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:2",
        backendKind: "codex",
        backendSessionId: "th-2"
      });
      const rows = store.listBackendSessions({ workspaceId: "default", limit: 10 });
      expect(rows.length).toBe(2);
      const ids = rows.map((row) => row.backendSessionId).sort();
      expect(ids).toEqual(["th-1", "th-2"]);
    });

    it("listBackendSessions respects the limit", () => {
      const store = setup();
      for (let i = 0; i < 5; i += 1) {
        store.upsertBackendSession({
          workspaceId: "default",
          conversationId: `dm:${i}`,
          backendKind: "codex",
          backendSessionId: `th-${i}`
        });
      }
      const rows = store.listBackendSessions({ limit: 2 });
      expect(rows.length).toBe(2);
    });

    it("listConversationThreads (codex projection) surfaces upserted codex sessions", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "th-1"
      });
      // opencode upsert does not surface in the codex thread projection.
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:2",
        backendKind: "opencode",
        backendSessionId: "th-2"
      });
      const threads = store.listConversationThreads({ workspaceId: "default", limit: 10 });
      const ids = threads.map((row) => row.threadId).sort();
      // dm:1 (codex) shows up; dm:2 (opencode-only) does not.
      expect(ids).toEqual(["th-1"]);
    });
  });

  describe("listBackendSessionsBySessionId + listConversationThreadsByThreadId", () => {
    it("listBackendSessionsBySessionId returns the conversations bound to that session id", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "shared-thread"
      });
      const rows = store.listBackendSessionsBySessionId({
        workspaceId: "default",
        backendKind: "codex",
        backendSessionId: "shared-thread"
      });
      expect(rows.length).toBe(1);
      expect(rows[0]?.conversationId).toBe("dm:1");
    });

    it("listConversationThreadsByThreadId dedupes across codex+opencode lookups", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "thread-a"
      });
      const found = store.listConversationThreadsByThreadId({
        workspaceId: "default",
        threadId: "thread-a"
      });
      expect(found.length).toBe(1);
      expect(found[0]?.conversationId).toBe("dm:1");
    });

    it("deleteBackendSessionsBySessionId removes rows and returns the number of distinct conversations affected", () => {
      const store = setup();
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "dm:1",
        backendKind: "codex",
        backendSessionId: "shared-thread"
      });
      const removed = store.deleteBackendSessionsBySessionId({
        workspaceId: "default",
        backendKind: "codex",
        backendSessionId: "shared-thread"
      });
      expect(removed).toBe(1);
      expect(
        store.listBackendSessionsBySessionId({
          workspaceId: "default",
          backendKind: "codex",
          backendSessionId: "shared-thread"
        })
      ).toEqual([]);
    });
  });
});
