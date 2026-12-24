import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createTestStore } from "../helpers/createTestStore.js";

describe("monitoring durable receipt and terminal lifecycle", () => {
  const stores: ReturnType<typeof createTestStore>[] = [];
  afterEach(() => { for (const store of stores.splice(0)) store.close(); });
  function setup(backend: "codex" | "claude" | "opencode") {
    const store = createTestStore();
    stores.push(store);
    const db = (store as unknown as { db: DatabaseSync }).db;
    store.upsertBackendSession({ workspaceId: "default", conversationId: "native-conversation", backendKind: backend, backendSessionId: "thread" });
    const record = (method: string, turnId: string, at: string, extra: Record<string, unknown> = {}) => {
      const column = backend === "codex" ? "event_method" : "event_type";
      db.prepare(`INSERT INTO ${backend}_backend_events
        (workspace_id, conversation_id, thread_id, turn_id, ${column}, payload_json, created_at)
        VALUES ('default', 'native-conversation', 'thread', ?, ?, ?, ?)`)
        .run(turnId, method, JSON.stringify({ threadId: "thread", turnId, conversationId: "native-conversation", ...extra }), at);
    };
    return { store, db, record };
  }

  it("uses the earliest accepted reservation when native readiness delays input persistence beyond turn start", () => {
    const { store, db, record } = setup("claude");
    const insertInbound = db.prepare(`INSERT INTO conversation_messages
      (workspace_id,conversation_id,generation,backend_kind,backend_session_id,direction,kind,phase,item_key,draft_text,created_at)
      VALUES ('default','native-conversation',0,'claude','thread','inbound','user','final',?,'input',?)`);
    insertInbound.run("input-1","2025-01-01 12:00:00");
    insertInbound.run("input-2","2025-01-02 12:00:01"); // canonical acceptance after backend ready
    const receipt = db.prepare(`INSERT INTO conversation_send_requests
      (workspace_id, conversation_id, actor_id, request_id, request_hash, status, backend_kind, backend_session_id, turn_id, created_at)
      VALUES ('default', 'native-conversation', 'native:user', ?, 'hash', ?, 'claude', 'thread', 'turn', ?)`);
    receipt.run("initial", "accepted", "2025-01-02 11:59:59");
    receipt.run("steer", "accepted", "2025-01-02 12:00:02");
    receipt.run("unconfirmed", "uncertain", "2024-01-01 00:00:00");
    record("backend.claude.turn_started", "turn", "2025-01-02 12:00:00");
    record("backend.claude.turn_completed", "turn", "2025-01-02 12:00:03");
    expect(store.listMonitoringTurns({ backend: "claude" }).items[0])
      .toMatchObject({ turnLatencyMs: 4000, backendProcessingTimeMs: 3000, turnStatus: "succeeded" });
    db.exec("DELETE FROM conversation_send_requests");
    // Existing pre-receipt history retains the timestamp-based fallback contract.
    expect(store.listMonitoringTurns({ backend: "claude" }).items[0]?.turnLatencyMs).toBe(86_403_000);
  });

  it.each([
    ["claude", "backend.claude.turn_interrupted", "abandoned"],
    ["opencode", "backend.opencode.turn_interrupted", "abandoned"],
    ["opencode", "backend.opencode.turn_failed", "failed"],
    ["opencode", "backend.opencode.turn_completed", "succeeded"],
    ["codex", "codex/event/turn_aborted", "abandoned"],
    ["codex", "turn/failed", "failed"]
  ] as const)("recognizes %s terminal event %s", (backend, terminal, status) => {
    const { store, record } = setup(backend);
    const started = backend === "codex" ? "turn/started" : `backend.${backend}.turn_started`;
    record(started, "turn-1", "2025-01-02 12:00:00");
    record(started, "turn-2", "2025-01-02 12:00:01");
    // A late terminal event still belongs to its own turn, rather than the latest thread turn.
    record(terminal, "turn-1", "2025-01-02 12:00:03");
    expect(store.listMonitoringTurns({ backend }).items.find((turn) => turn.turnId === "turn-1"))
      .toMatchObject({ turnStatus: status, backendProcessingTimeMs: 3000 });
  });

  it.each([["interrupted", "abandoned"], ["cancelled", "abandoned"], ["failed", "failed"]] as const)(
    "honors Codex completed payload status %s", (status, expected) => {
      const { store, record } = setup("codex");
      record("turn/started", "turn", "2025-01-02 12:00:00");
      record("turn/completed", "turn", "2025-01-02 12:00:03", { turn: { id: "turn", status } });
      expect(store.listMonitoringTurns({ backend: "codex" }).items[0]?.turnStatus).toBe(expected);
    });
});
