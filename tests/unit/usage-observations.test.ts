import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createTestStore } from "../helpers/createTestStore.js";
import { TEST_MIGRATIONS } from "../helpers/migrations.js";
import { SqliteStore } from "../../src/storage/sqlite.js";

describe("usage observations", () => {
  let store: SqliteStore;
  const db = () => (store as unknown as { db: DatabaseSync }).db;
  afterEach(() => store?.close());
  const base = { workspaceId: "default", conversationId: "c", threadId: "s", turnId: "a" };
  function usage(output: number, segmentId?: string, resultId?: string, resultIndex?: number, turnId = "a") {
    store.addClaudeBackendEvent({
      ...base, turnId, eventType: "backend.claude.usage",
      payloadJson: JSON.stringify({ segmentId, resultId, resultIndex, usage: {
        output_tokens: output, input_tokens: output, cache_creation_input_tokens: 6,
        cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 }
      } })
    });
  }
  const detail = () => store.getThreadUsageAnalytics("c", { range: "all" }).turns;
  it("keeps distinct process totals through failures, replays and ambiguous corrections", () => {
    store = createTestStore();
    usage(10, "p", "r1", 1);
    expect(detail()[0]).toMatchObject({ outputTokens: 10, resultCount: 1, usageUncertain: false });
    usage(20, "q", "r2", 1);
    usage(10, "p", "r1", 1);
    store.addClaudeBackendEvent({ ...base, eventType: "backend.claude.turn_failed", payloadJson: "{}" });
    expect(detail()[0]).toMatchObject({ outputTokens: 30, resultCount: 2, cacheWriteTokens: 12, usageUncertain: false });
    usage(2, "q", "r3", 2);
    usage(20, "q", "r2", 1);
    expect(detail()[0]).toMatchObject({ outputTokens: 12, resultCount: 3, usageUncertain: true });
    usage(100, undefined, undefined, undefined, "legacy");
    usage(7, undefined, undefined, undefined, "legacy");
    expect(detail().find(t => t.turnId === "legacy")).toMatchObject({ outputTokens: 7, usageUncertain: true });
    expect(store.getUsageAnalyticsSummary({ range: "all" }).totals.uncertainUsageTurns).toBe(2);
  });
  it("separates session, provider and retained compaction boundaries even under a filter", () => {
    store = createTestStore();
    for (const [i, id] of ["a","b","c","d","e","f"].entries()) {
      usage(1, "p", id, 1, id);
      const timestamp = new Date(Date.UTC(2026, 11, 1, i)).toISOString();
      db().prepare("UPDATE usage_turn_ledger SET started_at=?, updated_at=?, backend_kind=?, backend_session_id=? WHERE turn_id=?")
        .run(timestamp, timestamp, id === "e" ? "codex" : "claude", id === "d" ? "new" : "s", id);
    }
    store.addClaudeBackendEvent({ ...base, eventType: "backend.claude.compaction_completed", payloadJson: "{}" });
    expect(detail().map(t => t.resumption)).toEqual(["unknown","after_compaction","same_session","new_session","backend_change","backend_change"]);
    expect(store.getUsageAnalyticsSummary({ range: "all", backend: "claude" }).resumption)
      .toContainEqual(expect.objectContaining({kind:"backend_change", turns:1, uncachedInputTokens:1}));
    db().exec(`UPDATE usage_turn_ledger SET backend_kind='codex' WHERE turn_id='f';
      INSERT INTO codex_backend_events(workspace_id,thread_id,turn_id,event_method,payload_json,created_at)
        VALUES('default','s','e','item/completed','{"item":{"type":"contextCompaction"}}','2026-12-01 04:30:00');`);
    expect(detail().at(-1)?.resumption).toBe("after_compaction");
  });
  it("groups current quota stops with running work without leaking raw reasons or guessing pooled quotas", () => {
    store = createTestStore();
    for (const id of ["stopped","second","live","done","bot","archived","retry","text"]) {
      store.upsertBackendSession({workspaceId:"default", conversationId:id, backendKind:"claude", backendSessionId:id});
      db().prepare(`INSERT INTO conversation_turns
        (workspace_id, conversation_id, generation, backend_kind, backend_session_id, turn_id, status, updated_at)
        VALUES ('default',?,0,'claude',?,'stop',?,'2026-12-01 09:00:00')`)
        .run(id,id,id === "live" ? "running" : "failed");
      store.addClaudeBackendEvent({
        ...base, conversationId:id, threadId:id, turnId:"stop",
        eventType:id === "text" ? "item/completed" : "backend.claude.turn_failed",
        payloadJson: JSON.stringify({message:"You've hit your limit. Resets at 2026-12-01T09:45:00Z. PRIVATE_REASON",willRetry:id === "retry"})
      });
    }
    db().exec(`UPDATE conversations SET bot_role='work',bot_id='bot' WHERE conversation_id='bot';
      UPDATE conversations SET archived_at=CURRENT_TIMESTAMP WHERE conversation_id='archived';
      INSERT INTO conversation_turns
        (workspace_id, conversation_id, generation, backend_kind, backend_session_id, turn_id, status, updated_at)
        VALUES ('default','done',0,'codex','different','after','completed','2026-12-01 09:01:00'),
        ('default','stopped',0,'claude','stopped','prior','completed','2026-12-01 08:59:00');`);
    const { recovery } = store.getUsageAnalyticsSummary({ range:"all" });
    expect(recovery.map(item => item.conversationId).sort()).toEqual(["live","second","stopped"]);
    expect(recovery.find(item => item.conversationId === "stopped")).toMatchObject({
      status:"quota_stopped", resetAt:"2026-12-01T09:45:00Z", lastCompletedAt:"2026-12-01T08:59:00.000Z"
    });
    expect(JSON.stringify(recovery)).not.toContain("PRIVATE_REASON");
    for (const filter of [{backend:"codex" as const},{projectId:"elsewhere"},{botId:"bot"},{workspaceId:"other"},{from:"2026-12-02T00:00:00Z"}]) {
      expect(store.getUsageAnalyticsSummary({range:"all", ...filter}).recovery).toEqual([]);
    }
  });

  it("preserves legacy counters and warns only on historical Claude result totals", () => {
    store = new SqliteStore(":memory:");
    store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "056"));
    const insert = db().prepare(`INSERT INTO usage_turn_ledger
      (workspace_id, backend_kind, backend_session_id, turn_id, conversation_id, started_at,
       updated_at, token_metrics_kind, output_tokens, has_cumulative_usage)
      VALUES ('default', ?, 's', ?, 'c', '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z', ?, ?, ?)`);
    insert.run("claude", "legacy", "exact", 127, 1);
    insert.run("claude", "context", "context_only", null, 0);
    insert.run("codex", "other", "exact", 28, 1);
    store.applyMigrations([...TEST_MIGRATIONS]);
    expect(detail()).toEqual(expect.arrayContaining([
      expect.objectContaining({ turnId: "legacy", outputTokens: 127, resultCount: null, usageUncertain: true }),
      expect.objectContaining({ turnId: "context", usageUncertain: false }),
      expect.objectContaining({ turnId: "other", outputTokens: 28, usageUncertain: false })
    ]));
    expect(store.getUsageAnalyticsSummary({ range: "all" }).totals)
      .toMatchObject({ outputTokens: 155, uncertainUsageTurns: 1 });
  });

  it("retains an indexed UTC window across migration, backfill, explicit invocations and live events", () => {
    store = new SqliteStore(":memory:");
    store.applyMigrations(TEST_MIGRATIONS.filter(m => m.name < "056"));
    const start = "2026-12-31T23:59:59.000Z";
    const end = "2027-01-01T00:00:00.000Z";
    db().exec("INSERT INTO usage_skill_events VALUES ('default','claude','c','old','demo','','2026-12-31 23:59:59')");
    store.applyMigrations([...TEST_MIGRATIONS]);
    store.upsertBackendSession({ workspaceId:"default", conversationId:"c", backendKind:"claude", backendSessionId:"s" });
    const payload = (id: string) => JSON.stringify({ item: { id, status: "completed", preview: { skills: [{name:"demo"}] } } });
    db().prepare("INSERT INTO claude_backend_events(workspace_id,conversation_id,event_type,payload_json,created_at) VALUES('default','c','item/completed',?,?)")
      .run(payload("backfill"), "2027-01-01 00:00:00");
    for (const [i, createdAt] of ["2026-12-31 23:59:58",start,"2027-01-01 00:00:00","2027-01-01T00:00:00.001Z"].entries()) {
      db().prepare(`INSERT INTO conversation_messages(workspace_id, conversation_id, generation, item_key,
        direction, kind, phase, invocations_json, created_at) VALUES('default','c',0,?,'inbound','user','final',?,?)`)
        .run(String(i), JSON.stringify([{kind:"skill",name:"demo"}]), createdAt);
      store.usageSkills.record({ ...base, backend:"claude", createdAt, payloadJson:payload(i === 2 ? "backfill" : String(i)) });
    }
    const scope = { workspaceId:"default",from:start,to:end };
    expect(store.usageSkills.listReads(scope).map(r => r.usedAt).sort()).toEqual([start,start,end]);
    expect(store.usageSkills.listExplicit(scope).map(r => r.usedAt).sort()).toEqual([start,end]);
    expect(store.usageSkills.listReads({ ...scope, from:end })).toHaveLength(1);
  });
});
