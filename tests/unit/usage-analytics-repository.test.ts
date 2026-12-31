import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestStore } from "../helpers/createTestStore.js";
import type { SqliteStore } from "../../src/storage/sqlite.js";
import { computeWeightedTokens } from "../../src/storage/usage-analytics-repository.js";

describe("UsageAnalyticsRepository", () => {
  const stores: SqliteStore[] = [];

  function openStore(): { store: SqliteStore; db: DatabaseSync } {
    const store = createTestStore();
    stores.push(store);
    const db = (store as unknown as { db: DatabaseSync }).db;
    return { store, db };
  }

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  it("keeps current reset shares separate across simultaneous pools and selected range costs", () => {
    const { store, db } = openStore();
    const repo = store.usageAnalytics;
    repo.ensureBackfilled();
    const at = (hours: number) => new Date(Date.now() + hours * 3600000).toISOString();
    const add = db.prepare(`INSERT INTO usage_turn_ledger
      (workspace_id,backend_kind,backend_session_id,turn_id,conversation_id,bot_id,project_id,model,
       started_at,updated_at,token_metrics_kind,uncached_input_tokens)
      VALUES ('default',?,'s',?,?,?,'p',?,?,?,'exact',?)`);
    add.run("antigravity", "one", "t1", "b", "gemini-2.5-pro", at(-1), at(-1), 100);
    add.run("antigravity", "two", "t2", "c", "gemini-2.5-pro", at(-26), at(-26), 300);
    add.run("antigravity", "three", "t1", "b", "claude-sonnet-5-6", at(-1), at(-1), 400);
    add.run("claude", "four", "t1", "b", "claude-sonnet-5-6", at(-1), at(-1), 500);
    add.run("codex", "five", "t1", "b", "gpt-6.3-astra", at(-1), at(-1), 200);
    add.run("opencode", "six", "t1", "b", "glm-5.3:free", at(-1), at(-1), 1_000_000);
    for (const backend of ["claude", "codex", "antigravity"] as const) {
      const buckets = backend === "antigravity" ? ["3p-weekly", "gemini-weekly", "gemini-5h"] : ["week"];
      repo.recordQuotaObservation({
        backend, available: true, configured: true, fetchedAt: at(0), error: null,
        windows: buckets.map(bucketId => ({
          bucketId, label: bucketId, quotaGroupId: null, quotaGroupLabel: null,
          usedPercent: bucketId === "gemini-weekly" ? 84.9 : 35,
          resetsAt: at(bucketId.endsWith("5h") ? 1 : 24), durationMinutes: bucketId.endsWith("5h") ? 300 : 10080
        }))
      });
    }
    const data = repo.getDashboard({ range: "24h" }, { kind: "bot", id: "b" });
    expect(data.quotas).toHaveLength(5);
    expect(data.pools).toHaveLength(5);
    const gemini = data.pools.find(p => p.name === "Gemini")!;
    expect(gemini).toMatchObject({ tokens: 100, sharePercent: 25, quota: { measuredUsedPercent: 84.9 } });
    expect(gemini.breakdown?.project[0]).toMatchObject({ id: "p", sharePercent: 25 });
    expect(data.breakdown.model.find(m => m.id === "claude-sonnet-5-6")?.sharePercent).toBeNull();
    expect(data.pools.find(p => p.name === "Other")).toMatchObject({ sharePercent: null, apiEquivalentCostUsd: 1.4 });
    const quota = repo.getDashboard({ range: "24h" }, { kind: "quota", id: gemini.quota!.id });
    expect(quota.breakdown.bot.map(b => b.sharePercent)).toEqual([75, 25]);
    expect(quota.breakdown.model[0]).toMatchObject({ tokens: 400, sharePercent: 100 });
    expect(data.quotas.find(q => q.name === "Gemini · 5h")?.tokens).toBe(100);
    expect(data.quotas.find(q => q.name === "Claude/GPT · Weekly")?.tokens).toBe(400);
  });

  it("normalizes Claude 5m vs 1h cache writes, reasoning tokens, assistant steps, and model windows", () => {
    const { store } = openStore();
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "conv-claude",
      backendKind: "claude",
      backendSessionId: "sess-claude-1"
    });
    store.conversations.patchAttributes({
      workspaceId: "default",
      conversationId: "conv-claude",
      expectedRevision: 0,
      title: "Claude Investigation"
    });
    store.recordConversationInput({
      workspaceId: "default",
      conversationId: "conv-claude",
      inputKey: "in-1",
      origin: "human",
      backendKind: "claude",
      backendSessionId: "sess-claude-1",
      turnId: "turn-c1"
    });

    store.addClaudeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-claude",
      threadId: "sess-claude-1",
      turnId: "turn-c1",
      eventType: "backend.claude.assistant_usage",
      payloadJson: JSON.stringify({
        model: "claude-sonnet-4-6",
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 20_000,
          cache_creation_input_tokens: 5_000
        }
      })
    });
    store.addClaudeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-claude",
      threadId: "sess-claude-1",
      turnId: "turn-c1",
      eventType: "backend.claude.assistant_usage",
      payloadJson: JSON.stringify({
        model: "claude-sonnet-4-6",
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 25_000,
          cache_creation_input_tokens: 1_000
        }
      })
    });
    store.addClaudeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-claude",
      threadId: "sess-claude-1",
      turnId: "turn-c1",
      eventType: "backend.claude.model_windows",
      payloadJson: JSON.stringify({
        modelWindows: { "claude-sonnet-4-6": 200_000 }
      })
    });
    store.addClaudeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-claude",
      threadId: "sess-claude-1",
      turnId: "turn-c1",
      eventType: "backend.claude.usage",
      payloadJson: JSON.stringify({
        usage: {
          input_tokens: 300,
          cache_read_input_tokens: 45_000,
          cache_creation_input_tokens: 10_000,
          cache_creation: {
            ephemeral_5m_input_tokens: 6_000,
            ephemeral_1h_input_tokens: 3_000
          },
          output_tokens: 1_200,
          output_tokens_details: {
            thinking_tokens: 400
          }
        }
      })
    });

    const detail = store.getThreadUsageAnalytics("conv-claude", { range: "all" });
    expect(detail.turns).toHaveLength(1);
    const turn = detail.turns[0]!;
    expect(turn).toMatchObject({
      backend: "claude",
      backendSessionId: "sess-claude-1",
      turnId: "turn-c1",
      model: "claude-sonnet-4-6",
      inputOrigin: "human",
      causalOrigin: "human",
      tokenMetricsKind: "exact",
      uncachedInputTokens: 300,
      cacheReadTokens: 45_000,
      cacheWriteTokens: 10_000,
      cacheWrite5mTokens: 6_000,
      cacheWrite1hTokens: 3_000,
      cacheWriteOtherTokens: 1_000,
      outputTokens: 1_200,
      reasoningTokens: 400,
      stepCount: 2,
      peakContextUsed: 26_200,
      contextWindow: 200_000,
      sumStepContext: 25_100 + 26_200
    });

    const expectedWeighted = computeWeightedTokens({
      uncachedInputTokens: 300,
      cacheReadTokens: 45_000,
      cacheWrite5mTokens: 6_000,
      cacheWrite1hTokens: 3_000,
      cacheWriteOtherTokens: 1_000,
      outputTokens: 1_200
    });
    expect(turn.weightedTokens).toBe(expectedWeighted);
    expect(turn.cacheHitRate).toBeCloseTo(45_000 / (300 + 45_000 + 10_000), 6);
    expect(detail.thread?.title).toBe("Claude Investigation");
  });

  it("computes idempotent Codex cumulative deltas, handles monotonic resets, and counts tool calls", () => {
    const { store } = openStore();
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "conv-codex",
      backendKind: "codex",
      backendSessionId: "thread-codex-1"
    });
    store.upsertMonitoringTurnDimension({
      workspaceId: "default",
      conversationId: "conv-codex",
      backend: "codex",
      threadId: "thread-codex-1",
      turnId: "turn-1",
      model: "gpt-5.4",
      reasoningEffort: "high"
    });

    // Item before turn exists should NOT synthesize a phantom ledger row
    store.addCodexBackendEvent({
      workspaceId: "default",
      conversationId: "conv-codex",
      threadId: "thread-codex-1",
      turnId: "turn-ghost",
      eventMethod: "item/started",
      payloadJson: JSON.stringify({ item: { type: "commandExecution" } })
    });

    // Turn 1, step 1
    store.addCodexBackendEvent({
      workspaceId: "default",
      conversationId: "conv-codex",
      threadId: "thread-codex-1",
      turnId: "turn-1",
      eventMethod: "thread/tokenUsage/updated",
      payloadJson: JSON.stringify({
        tokenUsage: {
          total: {
            inputTokens: 10_000,
            cachedInputTokens: 8_000,
            cacheWriteInputTokens: 500,
            outputTokens: 300,
            reasoningOutputTokens: 100
          },
          last: { totalTokens: 10_300 },
          modelContextWindow: 256_000
        }
      })
    });
    // Turn 1, step 2 (cumulative increases within same turn -> overwrite delta from baseline 0)
    const step2Payload = JSON.stringify({
      tokenUsage: {
        total: {
          inputTokens: 22_000,
          cachedInputTokens: 19_000,
          cacheWriteInputTokens: 500,
          outputTokens: 800,
          reasoningOutputTokens: 250
        },
        last: { totalTokens: 12_500 },
        modelContextWindow: 256_000
      }
    });
    store.addCodexBackendEvent({
      workspaceId: "default",
      conversationId: "conv-codex",
      threadId: "thread-codex-1",
      turnId: "turn-1",
      eventMethod: "thread/tokenUsage/updated",
      payloadJson: step2Payload
    });
    // Exact duplicate replay of step 2 -> must remain 100% idempotent
    store.addCodexBackendEvent({
      workspaceId: "default",
      conversationId: "conv-codex",
      threadId: "thread-codex-1",
      turnId: "turn-1",
      eventMethod: "thread/tokenUsage/updated",
      payloadJson: step2Payload
    });
    // Tool call on existing turn
    store.addCodexBackendEvent({
      workspaceId: "default",
      conversationId: "conv-codex",
      threadId: "thread-codex-1",
      turnId: "turn-1",
      eventMethod: "item/started",
      payloadJson: JSON.stringify({ item: { type: "commandExecution" } })
    });

    // Turn 2: cumulative continues from Turn 1 watermark
    store.addCodexBackendEvent({
      workspaceId: "default",
      conversationId: "conv-codex",
      threadId: "thread-codex-1",
      turnId: "turn-2",
      eventMethod: "thread/tokenUsage/updated",
      payloadJson: JSON.stringify({
        tokenUsage: {
          total: {
            inputTokens: 35_000,
            cachedInputTokens: 31_000,
            cacheWriteInputTokens: 500,
            outputTokens: 1_200,
            reasoningOutputTokens: 350
          },
          last: { totalTokens: 13_400 },
          modelContextWindow: 256_000
        }
      })
    });

    // Turn 3: monotonic counter reset (lower than watermark -> baseline drops to 0)
    store.addCodexBackendEvent({
      workspaceId: "default",
      conversationId: "conv-codex",
      threadId: "thread-codex-1",
      turnId: "turn-3",
      eventMethod: "thread/tokenUsage/updated",
      payloadJson: JSON.stringify({
        tokenUsage: {
          total: {
            inputTokens: 4_000,
            cachedInputTokens: 1_500,
            outputTokens: 200,
            reasoningOutputTokens: 50
          },
          last: { totalTokens: 4_200 },
          modelContextWindow: 256_000
        }
      })
    });

    const detail = store.getThreadUsageAnalytics("conv-codex", { range: "all" });
    expect(detail.turns.map((t) => t.turnId)).toEqual(["turn-1", "turn-2", "turn-3"]);

    // Turn 1: delta_input = 22_000, delta_cache_read = 19_000 -> uncached = 3_000
    expect(detail.turns[0]).toMatchObject({
      model: "gpt-5.4",
      reasoningEffort: "high",
      uncachedInputTokens: 3_000,
      cacheReadTokens: 19_000,
      cacheWriteOtherTokens: 500,
      outputTokens: 800,
      reasoningTokens: 250,
      stepCount: 2,
      peakContextUsed: 12_500,
      sumStepContext: 10_300 + 12_500,
      contextWindow: 256_000,
      toolCalls: 1
    });

    // Turn 2: delta_input = 13_000, delta_cache_read = 12_000 -> uncached = 1_000
    expect(detail.turns[1]).toMatchObject({
      uncachedInputTokens: 1_000,
      cacheReadTokens: 12_000,
      cacheWriteOtherTokens: 0,
      outputTokens: 400,
      reasoningTokens: 100,
      stepCount: 1,
      peakContextUsed: 13_400
    });

    // Turn 3: reset baseline to 0 -> delta_input = 4_000, cache_read = 1_500 -> uncached = 2_500
    expect(detail.turns[2]).toMatchObject({
      uncachedInputTokens: 2_500,
      cacheReadTokens: 1_500,
      outputTokens: 200,
      reasoningTokens: 50,
      stepCount: 1,
      peakContextUsed: 4_200
    });
  });

  it("handles OpenCode step_started, step_ended-only turns, and cumulative usage replacement", () => {
    const { store } = openStore();
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "conv-oc",
      backendKind: "opencode",
      backendSessionId: "oc-sess-1"
    });

    // Turn 1: only step_started + two step_ended events (no cumulative backend.opencode.usage)
    store.addOpencodeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-oc",
      threadId: "oc-sess-1",
      turnId: "turn-oc-1",
      eventType: "backend.opencode.step_started",
      payloadJson: JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-6", variant: "medium" }
      })
    });
    store.addOpencodeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-oc",
      threadId: "oc-sess-1",
      turnId: "turn-oc-1",
      eventType: "backend.opencode.step_ended",
      payloadJson: JSON.stringify({
        tokens: { input: 500, output: 100, reasoning: 20, cache: { read: 4_000, write: 1_000 } }
      })
    });
    store.addOpencodeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-oc",
      threadId: "oc-sess-1",
      turnId: "turn-oc-1",
      eventType: "backend.opencode.step_ended",
      payloadJson: JSON.stringify({
        tokens: { input: 300, output: 150, reasoning: 30, cache: { read: 5_000, write: 200 } }
      })
    });

    // Turn 2: step_ended followed by authoritative cumulative backend.opencode.usage
    store.addOpencodeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-oc",
      threadId: "oc-sess-1",
      turnId: "turn-oc-2",
      eventType: "backend.opencode.step_started",
      payloadJson: JSON.stringify({
        model: { id: "gpt-5" }
      })
    });
    store.addOpencodeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-oc",
      threadId: "oc-sess-1",
      turnId: "turn-oc-2",
      eventType: "backend.opencode.step_ended",
      payloadJson: JSON.stringify({
        tokens: { input: 400, output: 80, reasoning: 0, cache: { read: 6_000, write: 300 } }
      })
    });
    store.addOpencodeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-oc",
      threadId: "oc-sess-1",
      turnId: "turn-oc-2",
      eventType: "backend.opencode.usage",
      payloadJson: JSON.stringify({
        tokens: { input: 900, output: 220, reasoning: 15, cache: { read: 12_000, write: 500 } }
      })
    });
    // Subsequent step_ended after cumulative usage must NOT double-add tokens, only context/step count
    store.addOpencodeBackendEvent({
      workspaceId: "default",
      conversationId: "conv-oc",
      threadId: "oc-sess-1",
      turnId: "turn-oc-2",
      eventType: "backend.opencode.step_ended",
      payloadJson: JSON.stringify({
        tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 7_000, write: 0 } }
      })
    });

    const detail = store.getThreadUsageAnalytics("conv-oc", { range: "all" });
    expect(detail.turns).toHaveLength(2);
    expect(detail.turns[0]).toMatchObject({
      backend: "opencode",
      turnId: "turn-oc-1",
      model: "anthropic/claude-sonnet-4-6",
      reasoningEffort: "medium",
      uncachedInputTokens: 800,
      cacheReadTokens: 9_000,
      cacheWriteOtherTokens: 1_200,
      outputTokens: 250,
      reasoningTokens: 50,
      stepCount: 2,
      peakContextUsed: 5_500,
      sumStepContext: 5_500 + 5_500
    });
    expect(detail.turns[1]).toMatchObject({
      backend: "opencode",
      turnId: "turn-oc-2",
      model: "gpt-5",
      uncachedInputTokens: 900,
      cacheReadTokens: 12_000,
      cacheWriteOtherTokens: 500,
      outputTokens: 220,
      reasoningTokens: 15,
      stepCount: 2,
      peakContextUsed: 7_100,
      sumStepContext: 6_700 + 7_100
    });
  });

  it("preserves Antigravity context_only honesty without fabricating token metrics", () => {
    const { store } = openStore();
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "conv-agy",
      backendKind: "antigravity",
      backendSessionId: "agy-sess-1"
    });
    store.addAntigravityBackendEvent({
      workspaceId: "default",
      conversationId: "conv-agy",
      threadId: "agy-sess-1",
      turnId: "turn-a1",
      eventType: "backend.antigravity.usage_update",
      payloadJson: JSON.stringify({ used: 42_000, size: 1_000_000 })
    });
    store.addAntigravityBackendEvent({
      workspaceId: "default",
      conversationId: "conv-agy",
      threadId: "agy-sess-1",
      turnId: "turn-a1",
      eventType: "backend.antigravity.usage_update",
      payloadJson: JSON.stringify({ used: 68_000, size: 1_000_000 })
    });
    // Malformed payload must not throw or corrupt state
    expect(() =>
      store.addAntigravityBackendEvent({
        workspaceId: "default",
        conversationId: "conv-agy",
        threadId: "agy-sess-1",
        turnId: "turn-a1",
        eventType: "backend.antigravity.usage_update",
        payloadJson: "{invalid-json"
      })
    ).not.toThrow();

    const detail = store.getThreadUsageAnalytics("conv-agy", { range: "all" });
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]).toMatchObject({
      backend: "antigravity",
      tokenMetricsKind: "context_only",
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheWrite5mTokens: null,
      cacheWrite1hTokens: null,
      cacheWriteOtherTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      weightedTokens: null,
      cacheHitRate: null,
      stepCount: 2,
      peakContextUsed: 68_000,
      contextWindow: 1_000_000,
      sumStepContext: 110_000
    });

    const summary = store.getUsageAnalyticsSummary({ range: "all" });
    expect(summary.totals).toMatchObject({
      turns: 1,
      exactTokenTurns: 0,
      contextOnlyTurns: 1,
      weightedTokens: null,
      cacheHitRate: null,
      stepCount: 2,
      peakContextUsed: 68_000,
      contextWindow: 1_000_000,
      sumStepContext: 110_000
    });
  });

  it("backfills pre-existing raw backend events once and stays idempotent on repeat calls", () => {
    const { store, db } = openStore();
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "conv-hist",
      backendKind: "claude",
      backendSessionId: "hist-claude"
    });
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "conv-hist-agy",
      backendKind: "antigravity",
      backendSessionId: "hist-agy"
    });

    // Simulate pre-migration raw backend rows inserted directly into SQLite
    db.prepare(
      `INSERT INTO claude_backend_events
       (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "default",
      "conv-hist",
      "hist-claude",
      "t-hist-1",
      "backend.claude.assistant_usage",
      JSON.stringify({
        model: "claude-opus-4-6",
        usage: { input_tokens: 500, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2_000 }
      }),
      "2026-04-01 10:00:00"
    );
    db.prepare(
      `INSERT INTO claude_backend_events
       (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "default",
      "conv-hist",
      "hist-claude",
      "t-hist-1",
      "backend.claude.usage",
      JSON.stringify({
        usage: {
          input_tokens: 500,
          cache_read_input_tokens: 10_000,
          cache_creation_input_tokens: 2_000,
          cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 0 },
          output_tokens: 300
        }
      }),
      "2026-04-01 10:00:05"
    );
    db.prepare(
      `INSERT INTO antigravity_backend_events
       (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "default",
      "conv-hist-agy",
      "hist-agy",
      "t-agy-1",
      "backend.antigravity.usage_update",
      JSON.stringify({ used: 15_000, size: 500_000 }),
      "2026-04-01 10:01:00"
    );

    const first = store.ensureUsageAnalyticsBackfilled();
    expect(first).toEqual({ ran: true, processedEvents: 3 });

    const second = store.ensureUsageAnalyticsBackfilled();
    expect(second).toEqual({ ran: false, processedEvents: 0 });

    const summary = store.getUsageAnalyticsSummary({ range: "all" });
    expect(summary.totals).toMatchObject({
      turns: 2,
      exactTokenTurns: 1,
      contextOnlyTurns: 1,
      uncachedInputTokens: 500,
      cacheReadTokens: 10_000,
      cacheWrite5mTokens: 2_000,
      outputTokens: 300,
      stepCount: 2
    });
  });

  it("splits Bot home vs work usage, counts wakes within the time window, and computes cache gap buckets & insights", () => {
    const { store, db } = openStore();

    // Create a project and a Bot with home + work threads
    store.createProject({
      workspaceId: "default",
      id: "proj-alpha",
      name: "Alpha Project",
      primaryRoot: "/tmp/alpha"
    });
    const bot = store.bots.createBot({
      id: "bot-ops",
      workspaceId: "default",
      slug: "ops-bot",
      name: "Ops Bot",
      isLeader: true,
      status: "active"
    });
    store.conversations.ensure("default", "conv-bot-home");
    store.conversations.patchAttributes({
      workspaceId: "default",
      conversationId: "conv-bot-home",
      expectedRevision: 0,
      title: "Ops Home"
    });
    store.conversations.assignBot("default", "conv-bot-home", { id: bot.id, role: "home" });
    store.bindConversationProject({
      workspaceId: "default",
      conversationId: "conv-bot-home",
      projectId: "proj-alpha",
      workingDir: "/tmp/alpha"
    });

    store.conversations.ensure("default", "conv-bot-work");
    store.conversations.patchAttributes({
      workspaceId: "default",
      conversationId: "conv-bot-work",
      expectedRevision: 0,
      title: "Ops Work"
    });
    store.conversations.assignBot("default", "conv-bot-work", { id: bot.id, role: "work" });

    // Insert 2 wakes inside window and 1 wake outside window
    db.prepare(
      `INSERT INTO bot_wakes (id, bot_id, reason, source_key, state, created_at, updated_at)
       VALUES (?, ?, 'cron', ?, 'accepted', ?, ?)`
    ).run("w-old", bot.id, "k-old", "2026-03-01 00:00:00", "2026-03-01 00:00:00");
    db.prepare(
      `INSERT INTO bot_wakes (id, bot_id, reason, source_key, state, created_at, updated_at)
       VALUES (?, ?, 'cron', ?, 'accepted', ?, ?)`
    ).run("w-1", bot.id, "k-1", "2026-04-10 09:00:00", "2026-04-10 09:00:00");
    db.prepare(
      `INSERT INTO bot_wakes (id, bot_id, reason, source_key, state, created_at, updated_at)
       VALUES (?, ?, 'turn_completed', ?, 'accepted', ?, ?)`
    ).run("w-2", bot.id, "k-2", "2026-04-10 12:00:00", "2026-04-10 12:00:00");

    // Seed 4 chronological turns in conv-bot-home covering all 4 gap buckets:
    // t1 at 08:00 (first_turn), t2 at 08:02 (within_5m = 120s), t3 at 08:32 (5m_to_1h = 1800s), t4 at 10:32 (over_1h = 7200s)
    const homeTurns = [
      { id: "t1", origin: "cron" as const, at: "2026-04-10T08:00:00.000Z", uncached: 500, read: 0, cw5m: 20_000, cw1h: 0, out: 200 },
      { id: "t2", origin: "cron" as const, at: "2026-04-10T08:02:00.000Z", uncached: 200, read: 20_000, cw5m: 5_000, cw1h: 0, out: 200 },
      { id: "t3", origin: "cron" as const, at: "2026-04-10T08:32:00.000Z", uncached: 300, read: 10_000, cw5m: 0, cw1h: 15_000, out: 200 },
      { id: "t4", origin: "cron" as const, at: "2026-04-10T10:32:00.000Z", uncached: 400, read: 0, cw5m: 0, cw1h: 60_000, out: 300 }
    ];
    for (const t of homeTurns) {
      store.recordConversationInput({
        workspaceId: "default",
        conversationId: "conv-bot-home",
        inputKey: `in-${t.id}`,
        origin: t.origin,
        backendKind: "claude",
        backendSessionId: "bot-home-sess",
        turnId: t.id
      });
      store.usageAnalytics.recordBackendEvent({
        backend: "claude",
        workspaceId: "default",
        conversationId: "conv-bot-home",
        threadId: "bot-home-sess",
        turnId: t.id,
        eventType: "backend.claude.usage",
        createdAt: t.at,
        payloadJson: JSON.stringify({
          usage: {
            input_tokens: t.uncached,
            cache_read_input_tokens: t.read,
            cache_creation_input_tokens: t.cw5m + t.cw1h,
            cache_creation: {
              ephemeral_5m_input_tokens: t.cw5m,
              ephemeral_1h_input_tokens: t.cw1h
            },
            output_tokens: t.out
          }
        })
      });
    }

    // Add 1 work turn on conv-bot-work
    store.recordConversationInput({
      workspaceId: "default",
      conversationId: "conv-bot-work",
      inputKey: "in-w1",
      origin: "bot",
      backendKind: "claude",
      backendSessionId: "bot-work-sess",
      turnId: "tw1"
    });
    store.usageAnalytics.recordBackendEvent({
      backend: "claude",
      workspaceId: "default",
      conversationId: "conv-bot-work",
      threadId: "bot-work-sess",
      turnId: "tw1",
      eventType: "backend.claude.usage",
      createdAt: "2026-04-10T11:00:00.000Z",
      payloadJson: JSON.stringify({
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 5_000,
          cache_creation_input_tokens: 2_000,
          cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 0 },
          output_tokens: 400
        }
      })
    });

    // Add a long-context human thread (>= 20 turns, peak >= 50% of 200k window)
    store.conversations.ensure("default", "conv-long");
    store.conversations.patchAttributes({
      workspaceId: "default",
      conversationId: "conv-long",
      expectedRevision: 0,
      title: "Marathon Thread"
    });
    for (let i = 1; i <= 20; i++) {
      const tid = `tl-${i}`;
      store.recordConversationInput({
        workspaceId: "default",
        conversationId: "conv-long",
        inputKey: `in-${tid}`,
        origin: "human",
        backendKind: "codex",
        backendSessionId: "long-sess",
        turnId: tid
      });
      store.usageAnalytics.recordBackendEvent({
        backend: "codex",
        workspaceId: "default",
        conversationId: "conv-long",
        threadId: "long-sess",
        turnId: tid,
        eventType: "thread/tokenUsage/updated",
        createdAt: new Date(Date.parse("2026-04-10T13:00:00.000Z") + i * 30_000).toISOString(),
        payloadJson: JSON.stringify({
          tokenUsage: {
            total: {
              inputTokens: i * 1_000,
              cachedInputTokens: i * 900,
              outputTokens: i * 50
            },
            last: { totalTokens: 100_000 + i * 1_000 },
            modelContextWindow: 200_000
          }
        })
      });
    }

    // Mark backfill complete so window queries don't re-scan empty raw tables
    store.ensureUsageAnalyticsBackfilled();

    const bots = store.listBotUsageAnalytics({
      from: "2026-04-10T00:00:00.000Z",
      to: "2026-04-10T23:59:59.000Z"
    });
    expect(bots.items).toHaveLength(1);
    const botItem = bots.items[0]!;
    expect(botItem).toMatchObject({
      botId: bot.id,
      slug: "ops-bot",
      name: "Ops Bot",
      isLeader: true,
      wakeCount: 2
    });
    expect(botItem.home.turns).toBe(4);
    expect(botItem.home.over1hTurns).toBe(1);
    expect(botItem.work.turns).toBe(1);
    expect(botItem.totals.turns).toBe(5);
    expect(botItem.threads.map((t) => t.conversationId)).toEqual(["conv-bot-home", "conv-bot-work"]);

    const summary = store.getUsageAnalyticsSummary({
      from: "2026-04-10T00:00:00.000Z",
      to: "2026-04-10T23:59:59.000Z"
    });
    const bucketMap = new Map(summary.cacheGapBuckets.map((b) => [b.bucket, b]));
    expect(bucketMap.get("first_turn")?.turns).toBe(3); // home t1, work tw1, long tl-1
    expect(bucketMap.get("within_5m")?.turns).toBe(20); // home t2 + 19 long turns
    expect(bucketMap.get("5m_to_1h")?.turns).toBe(1);   // home t3
    expect(bucketMap.get("over_1h")?.turns).toBe(1);    // home t4
    expect(bucketMap.get("over_1h")?.cacheWriteTokens).toBe(60_000);

    // Neutral primary-data contract: no evaluative insights/warn labels are generated
    expect(summary.insights).toEqual([]);

    // Verify live metadata updates (renamed title and project) show up immediately
    store.conversations.patchAttributes({
      workspaceId: "default",
      conversationId: "conv-bot-home",
      expectedRevision: 1,
      title: "Renamed Ops Home"
    });
    const threads = store.listThreadUsageAnalytics({
      from: "2026-04-10T00:00:00.000Z",
      to: "2026-04-10T23:59:59.000Z"
    });
    const renamed = threads.items.find((t) => t.conversationId === "conv-bot-home");
    expect(renamed?.title).toBe("Renamed Ops Home");
    expect(renamed?.projectName).toBe("Alpha Project");
  });

  it("computes API-equivalent USD, honest unpriced/context-only coverage, byModel, dailyByBackend, and MECE attribution", () => {
    const { store } = openStore();
    store.createProject({
      workspaceId: "default",
      id: "proj-web",
      name: "Web App",
      primaryRoot: "/tmp/web"
    });
    const bot = store.bots.createBot({
      id: "bot-1",
      workspaceId: "default",
      slug: "helper",
      name: "Helper Bot",
      status: "active"
    });

    // Bot Home + Work (both must merge into a single Bot entry in MECE attribution even if bound to a project)
    store.conversations.ensure("default", "c-bot-home");
    store.conversations.assignBot("default", "c-bot-home", { id: bot.id, role: "home" });
    store.bindConversationProject({ workspaceId: "default", conversationId: "c-bot-home", projectId: "proj-web", workingDir: "/tmp/web" });

    store.conversations.ensure("default", "c-bot-work");
    store.conversations.assignBot("default", "c-bot-work", { id: bot.id, role: "work" });

    // Non-Bot project thread (unlisted model -> must stay unpriced, never $0)
    store.conversations.ensure("default", "c-proj");
    store.bindConversationProject({ workspaceId: "default", conversationId: "c-proj", projectId: "proj-web", workingDir: "/tmp/web" });

    // Non-Bot unassigned thread (Antigravity context_only)
    store.conversations.ensure("default", "c-unassigned");

    // 1. Claude priced turn on Bot Home (1M uncached input = $3.00, 1M cache read = $0.30, 0.5M output = $7.50 -> $10.80)
    store.usageAnalytics.recordBackendEvent({
      backend: "claude",
      workspaceId: "default",
      conversationId: "c-bot-home",
      threadId: "s-bh",
      turnId: "t-bh-1",
      eventType: "backend.claude.assistant_usage",
      createdAt: "2026-04-12T10:00:00.000Z",
      payloadJson: JSON.stringify({ model: "claude-sonnet-4-6", usage: { input_tokens: 1_000_000 } })
    });
    store.usageAnalytics.recordBackendEvent({
      backend: "claude",
      workspaceId: "default",
      conversationId: "c-bot-home",
      threadId: "s-bh",
      turnId: "t-bh-1",
      eventType: "backend.claude.usage",
      createdAt: "2026-04-12T10:00:05.000Z",
      payloadJson: JSON.stringify({
        usage: {
          input_tokens: 1_000_000,
          cache_read_input_tokens: 1_000_000,
          cache_creation_input_tokens: 0,
          output_tokens: 500_000
        }
      })
    });

    // 2. Codex priced turn on Bot Work (1M uncached input = $2.50, 0.1M output = $1.50 -> $4.00)
    store.upsertMonitoringTurnDimension({
      workspaceId: "default",
      conversationId: "c-bot-work",
      backend: "codex",
      threadId: "s-bw",
      turnId: "t-bw-1",
      model: "gpt-5.4"
    });
    store.usageAnalytics.recordBackendEvent({
      backend: "codex",
      workspaceId: "default",
      conversationId: "c-bot-work",
      threadId: "s-bw",
      turnId: "t-bw-1",
      eventType: "thread/tokenUsage/updated",
      createdAt: "2026-04-13T11:00:00.000Z",
      payloadJson: JSON.stringify({
        tokenUsage: {
          total: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 100_000 },
          last: { totalTokens: 50_000 },
          modelContextWindow: 256_000
        }
      })
    });

    // 3. OpenCode unpriced local model on non-Bot project thread
    store.usageAnalytics.recordBackendEvent({
      backend: "opencode",
      workspaceId: "default",
      conversationId: "c-proj",
      threadId: "s-oc",
      turnId: "t-oc-1",
      eventType: "backend.opencode.step_started",
      createdAt: "2026-04-13T12:00:00.000Z",
      payloadJson: JSON.stringify({ model: "ollama/qwen3-coder-local" })
    });
    store.usageAnalytics.recordBackendEvent({
      backend: "opencode",
      workspaceId: "default",
      conversationId: "c-proj",
      threadId: "s-oc",
      turnId: "t-oc-1",
      eventType: "backend.opencode.usage",
      createdAt: "2026-04-13T12:00:05.000Z",
      payloadJson: JSON.stringify({ tokens: { input: 20_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } } })
    });

    // 4. Antigravity context_only turn on non-Bot unassigned thread
    store.usageAnalytics.recordBackendEvent({
      backend: "antigravity",
      workspaceId: "default",
      conversationId: "c-unassigned",
      threadId: "s-ag",
      turnId: "t-ag-1",
      eventType: "backend.antigravity.usage_update",
      createdAt: "2026-04-13T13:00:00.000Z",
      payloadJson: JSON.stringify({ used: 80_000, size: 1_000_000 })
    });

    store.ensureUsageAnalyticsBackfilled();
    const summary = store.getUsageAnalyticsSummary({ range: "all" });

    expect(summary.pricingVersion).toBeTruthy();
    expect(summary.totals.turns).toBe(4);
    expect(summary.totals.pricedTurns).toBe(2);
    expect(summary.totals.unpricedModelTurns).toBe(1);
    expect(summary.totals.contextOnlyTurns).toBe(1);
    expect(summary.totals.unpricedModels).toEqual(["ollama/qwen3-coder-local"]);
    expect(summary.totals.estimatedUsd).toBeCloseTo(14.8, 4);

    // Unpriced model row must report estimatedUsd: null (never $0)
    const localModel = summary.byModel.find((m) => m.model === "ollama/qwen3-coder-local");
    expect(localModel).toMatchObject({ backend: "opencode", priced: false });
    expect(localModel?.totals.estimatedUsd).toBeNull();

    // MECE attribution: Bot (Home+Work merged) + Project (non-bot) + Unassigned (non-bot) == totals
    expect(summary.attribution.map((a) => ({ kind: a.kind, label: a.label, turns: a.totals.turns }))).toEqual([
      { kind: "bot", label: "Helper Bot", turns: 2 },
      { kind: "project", label: "Web App", turns: 1 },
      { kind: "unassigned", label: "No project", turns: 1 }
    ]);
    const attrTurns = summary.attribution.reduce((sum, item) => sum + item.totals.turns, 0);
    const attrUsd = summary.attribution.reduce((sum, item) => sum + (item.totals.estimatedUsd ?? 0), 0);
    expect(attrTurns).toBe(summary.totals.turns);
    expect(attrUsd).toBeCloseTo(summary.totals.estimatedUsd ?? 0, 4);

    // dailyByBackend preserves per-day, per-backend breakdown
    expect(summary.dailyByBackend.map((p) => `${p.date}:${p.backend}`)).toEqual([
      "2026-04-12:claude",
      "2026-04-13:antigravity",
      "2026-04-13:codex",
      "2026-04-13:opencode"
    ]);
  });

  const minute = (i: number) => new Date(Date.UTC(2026, 3, 12, 0, i)).toISOString();

  function quotaSeries(values: number[], schedules: number[] = []) {
    const { store, db } = openStore();
    const insert = db.prepare(`INSERT INTO usage_quota_history
      (backend_kind, window_key, window_label, duration_minutes, used_percent, resets_at, observed_at)
      VALUES ('codex', 'shared::5h', '5h', 300, ?, ?, ?)`);
    values.forEach((value, i) => insert.run(value, schedules[i] ? minute(schedules[i]!) : null, minute(i)));
    return store.usageAnalytics.getQuotaHistory({ range: "all", from: null, to: null })[0]!.windows[0]!;
  }

  it("counts only failed turns with terminal limit evidence, even without samples or ledger rows", () => {
    const { store, db } = openStore();
    const turn = db.prepare(`INSERT INTO conversation_turns
      (workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status,started_at,updated_at)
      VALUES ('default','thread',0,?,?,?,?,?,?)`);
    const codex = db.prepare(`INSERT INTO codex_backend_events
      (workspace_id,conversation_id,thread_id,turn_id,event_method,payload_json,created_at)
      VALUES ('default',?,?,?,?,?,?)`);
    const error = { codexErrorInfo: "usageLimitExceeded", message: "private provider text" };
    const failed = { turn: { status: "failed", error } };
    for (const id of ["first", "second", "retry", "fetch", "credits", "code", "other", "success", "later"]) {
      turn.run("codex", id, "same", id === "success" ? "completed" : "failed", minute(0), minute(id === "later" ? 6 : 2));
    }
    const emit = (id: string, method: string, data: unknown, conversation = "thread") =>
      codex.run(conversation, id, "same", method, JSON.stringify(data), minute(2));
    emit("first", "error", { error, willRetry: false });
    emit("first", "turn/completed", failed);
    emit("first", "turn/completed", failed);
    emit("second", "error", { error, willRetry: false });
    emit("retry", "error", { error, willRetry: true });
    emit("fetch", "account/rateLimits/updated", { error });
    emit("fetch", "turn/completed", failed, "different");
    emit("credits", "turn/completed", { turn: { status: "failed", error: { ...error, message: "Your workspace is out of credits." } } });
    emit("code", "error", { error: { ...error, code: "workspace_owner_credits_depleted" } });
    emit("other", "error", { error });
    emit("other", "turn/completed", { turn: { status: "failed", error: { message: "429 Too Many Requests" } } });
    emit("orphan", "turn/completed", failed);
    emit("success", "turn/completed", failed);
    emit("later", "turn/completed", failed);
    turn.run("claude", "session", "same", "failed", minute(1), minute(3));
    store.addClaudeBackendEvent({
      workspaceId: "default", conversationId: "thread", threadId: "session", turnId: "same",
      eventType: "backend.claude.turn_failed", payloadJson: JSON.stringify({ message: "You've hit your 5-hour limit · resets 1pm" })
    });
    const range = { range: "all" as const, from: minute(1), to: minute(4) };
    const history = store.usageAnalytics.getQuotaHistory(range);
    expect(history.map(b => b.windows)).toEqual([[], []]);
    expect(history[0]?.failures).toMatchObject([{ reason: "five_hour_limit", evidence: "message", failedAt: minute(3) }]);
    expect(history[1]?.failures.map(f => [f.reason, f.evidence])).toEqual([
      ["usage_limit", "code"], ["usage_limit", "code"], ["workspace_credits_depleted", "message"],
      ["workspace_credits_depleted", "code"]
    ]);
    expect(JSON.stringify(history)).not.toContain("private provider text");
    expect(store.usageAnalytics.getQuotaHistory(range, "codex", "other")).toEqual([]);
    expect(store.usageAnalytics.getQuotaHistory({ ...range, from: minute(3) }, "codex")).toEqual([]);
  });

  it("matches raw positive intervals to overlapping turns without allocating tokens or crossing scopes", () => {
    const { store, db } = openStore();
    const bot = store.bots.createBot({ id: "bot-a", workspaceId: "default", slug: "helper", name: "Helper", status: "active" });
    store.conversations.ensure("default", "bot-work");
    store.conversations.assignBot("default", "bot-work", { id: bot.id, role: "work" });
    const turn = db.prepare(`INSERT INTO conversation_turns
      (workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status,started_at,updated_at,requested_model)
      VALUES ('default',?,0,?,'session',?,?,?,?, 'example-model')`);
    turn.run("bot-work", "codex", "a", "completed", "2026-04-12 00:00:00", minute(3));
    turn.run("edge", "codex", "b", "completed", minute(3), minute(3));
    turn.run("active", "codex", "c", "running", minute(6), minute(6));
    turn.run("other", "claude", "d", "running", minute(0), minute(0));
    const sample = db.prepare(`INSERT INTO usage_quota_history
      (backend_kind,account_scope_id,window_key,window_label,used_percent,observed_at)
      VALUES ('codex',?,'5h','5h',?,?)`);
    sample.run("older", 0, minute(0));
    [10, 15, 18, 16, 17, 17].forEach((v, i) => sample.run("current", v, minute(i + 1)));
    sample.run("current", 20, minute(40));
    const win = store.usageAnalytics.getQuotaHistory({ range: "all", from: null, to: null })[0]!.windows[0]!;
    expect(win.increases.map(i => [i.toPercent, i.longGap, i.candidates.map(c => c.conversationId)])).toEqual([
      [20, true, ["active"]], [17, false, []], [18, false, ["bot-work", "edge"]], [15, false, ["bot-work"]]
    ]);
    expect(win.increases[3]?.candidates[0]).toEqual({
      conversationId: "bot-work", title: null, bot: "Helper", model: "example-model", startedAt: minute(0)
    });
    expect(win.consumedDeltaPercent).toBe(10);
    expect(quotaSeries(Array.from({ length: 160 }, (_, i) => i / 2)).increases).toHaveLength(159);
  });

  it("ignores moving schedules and corrections, counting only gains within each inferred cycle", () => {
    const win = quotaSeries([0, 0, 30, 30, 35, 34, 35, 32, 17], [300, 320, 320, 340, 360, 360, 360, 380, 380]);
    expect(win.resetEvents).toEqual([minute(7), minute(8)]);
    expect(win.consumedDeltaPercent).toBe(35 + 32 + 17);
    expect(win.observedIntervals).toEqual([]);
    expect(quotaSeries([0]).consumedDeltaPercent).toBeNull();
  });

  it("retains brief peaks, low samples and both sides of resets in a long series", () => {
    const values = Array<number>(500).fill(0);
    values.splice(51, 7, 90, 99.5, 100, 99.4, 99.5, 91, 89);
    values[334] = 90;
    const win = quotaSeries(values);
    expect(win.observedIntervals).toEqual([
      { thresholdPercent: 90, firstObservedAt: minute(51), lastObservedAt: minute(56), peakUsedPercent: 100 },
      { thresholdPercent: 99.5, firstObservedAt: minute(52), lastObservedAt: minute(53), peakUsedPercent: 100 },
      { thresholdPercent: 99.5, firstObservedAt: minute(55), lastObservedAt: minute(55), peakUsedPercent: 99.5 },
      { thresholdPercent: 90, firstObservedAt: minute(334), lastObservedAt: minute(334), peakUsedPercent: 90 }
    ]);
    expect(win.capHitCount).toBe(2);
    expect(win.capHitDates).toEqual(["2026-04-12"]);
    expect(win.resetEvents).toEqual([minute(58), minute(335)]);
    expect(win.points).toHaveLength(120);
    expect(win.points.map(p => p.observedAt)).toEqual(expect.arrayContaining(
      [0, 50, 51, 52, 53, 54, 55, 56, 57, 58, 334, 335, 499].map(minute)
    ));
  });

  it("keeps all threshold crossings even when they exceed the sample budget", () => {
    const win = quotaSeries(Array.from({ length: 151 }, (_, i) => i % 2 ? 0 : 100));
    expect(win.points).toHaveLength(151);
    expect(win.capHitCount).toBe(76);
    expect(win.resetEvents).toHaveLength(75);
  });

  it("persists quota history with deduplication and detects resets, consumed delta, and cap hits", () => {
    const { store } = openStore();
    const obs = (usedPercent: number, resetsAt: string, observedAt: string) =>
      store.usageAnalytics.recordQuotaObservation(
        {
          backend: "claude",
          configured: true,
          available: true,
          accountScopeId: "acct-1",
          fetchedAt: observedAt,
          error: null,
          windows: [
            {
              label: "week",
              quotaGroupId: "claude-shared",
              quotaGroupLabel: null,
              bucketId: "week",
              durationMinutes: 10080,
              usedPercent,
              resetsAt
            }
          ]
        },
        observedAt
      );

    expect(obs(20, "2026-04-14T00:00:00.000Z", "2026-04-12T10:00:00.000Z")).toBe(1);
    // Exact duplicate within 30 minutes -> deduplicated (0 inserted)
    expect(obs(20, "2026-04-14T00:00:00.000Z", "2026-04-12T10:10:00.000Z")).toBe(0);
    // Same value after 35 minutes -> heartbeat persisted (1 inserted)
    expect(obs(20, "2026-04-14T00:00:00.000Z", "2026-04-12T10:35:00.000Z")).toBe(1);
    // Value rises to 100% (cap hit #1, +80 delta)
    expect(obs(100, "2026-04-14T00:00:00.000Z", "2026-04-13T18:00:00.000Z")).toBe(1);
    // Reset crossed -> new resetsAt & drops to 12% (+12 delta after reset)
    expect(obs(12, "2026-04-21T00:00:00.000Z", "2026-04-14T01:00:00.000Z")).toBe(1);
    // Rises to 30% (+18 delta)
    expect(obs(30, "2026-04-21T00:00:00.000Z", "2026-04-14T09:00:00.000Z")).toBe(1);

    const summary = store.getUsageAnalyticsSummary({
      from: "2026-04-12T00:00:00.000Z",
      to: "2026-04-15T00:00:00.000Z"
    });
    expect(summary.quotaHistory).toHaveLength(1);
    const win = summary.quotaHistory[0]!.windows[0]!;
    expect(win).toMatchObject({
      label: "week",
      durationMinutes: 10080,
      latestUsedPercent: 30,
      peakUsedPercent: 100,
      consumedDeltaPercent: 110, // (100 - 20) + 12 + (30 - 12) = 110
      capHitCount: 1,
      capHitDates: ["2026-04-13"],
      resetEvents: ["2026-04-14T01:00:00.000Z"]
    });
    expect(win.points).toHaveLength(5);
  });

  const HOUR = 3_600_000;

  function dashboardFixture() {
    const { store, db } = openStore();
    const repo = store.usageAnalytics;
    repo.ensureBackfilled();
    const now = Date.now();
    const at = (hours: number) => new Date(now + hours * HOUR).toISOString();
    const quota = db.prepare(`INSERT INTO usage_quota_history
      (backend_kind,window_key,window_label,duration_minutes,used_percent,resets_at,observed_at)
      VALUES (?,'week','week',10080,?,?,?)`);
    const turn = db.prepare(`INSERT INTO usage_turn_ledger
      (workspace_id,backend_kind,backend_session_id,turn_id,conversation_id,bot_id,bot_role,model,input_origin,
       started_at,updated_at,token_metrics_kind,uncached_input_tokens,cache_read_tokens,peak_context_used,context_window)
      VALUES ('default',?,'s',?,?,?,?,?,?,?,?,'exact',1000000,?,?,?)`);
    const add = (backend: string, id: string, conversation: string, hours: number, origin: string,
      { bot = null as string | null, role = null as string | null, read = 0, peak = null as number | null } = {}) =>
      turn.run(backend, id, conversation, bot, role, backend === "codex" ? "gpt-5.4" : "claude-sonnet-4-6", origin,
        at(hours), at(hours), read, peak, peak === null ? null : 200_000);
    return { repo, quota, add, at };
  }

  it("separates completed Weekly cycles from the current one and never invents waste or downtime", () => {
    const { repo, quota, at } = dashboardFixture();
    // Resets at -240h (last seen 6h before), at -72h (seen 20m before) and in 96h.
    quota.run("claude", 55, at(-240), at(-246));
    quota.run("claude", 40, at(-72), at(-172));
    quota.run("claude", 70, at(-72), at(-72 - 1 / 3));
    quota.run("claude", 99.5, at(96), at(-30));
    quota.run("claude", 100, at(96), at(-30 + 1 / 3));
    quota.run("claude", 100, at(96), at(-1 / 12));

    const data = repo.getDashboard({ range: "7d" });
    const claude = data.subscriptions[0]!;
    expect(claude.cycles.map(c => [c.usedPercent, c.wastedPercent, c.approximate, c.inProgress, c.stalledMinutes])).toEqual([
      [55, 45, true, false, 0],
      [70, 30, false, false, 0],
      [100, null, false, true, 20]
    ]);
    expect(claude).toMatchObject({
      name: "Claude", currentUsedPercent: 100, lastCompletedUsedPercent: 70, lastCompletedWastedPercent: 30,
      avgUsedPercent: 62.5, avgWastedPercent: 37.5, stalledMinutes: 20, approximate: true, usdPerPercent: null
    });
    expect(data).not.toHaveProperty("totalStalledMinutes");
    expect(data).not.toHaveProperty("avgWastedPercent");
    expect(repo.getDashboard({ range: "24h" }).subscriptions[0]!.stalledMinutes).toBe(0);
  });

  it("reconciles Bots with direct Threads and keeps shares per pool", () => {
    const { repo, quota, add, at } = dashboardFixture();
    quota.run("claude", 70, at(-72), at(-72 - 1 / 3));
    quota.run("claude", 100, at(96), at(-1 / 12));
    quota.run("codex", 50, at(24), at(-1 / 12));
    add("claude", "t1", "home", -1, "cron", { bot: "b", role: "home" });
    add("claude", "t2", "work", -2, "task", { bot: "b", role: "work", read: 1_000_000, peak: 50_000 });
    add("claude", "t3", "d", -3, "human");
    add("codex", "t4", "d", -3, "goal");
    add("claude", "t5", "d", -102, "human");

    const data = repo.getDashboard({ range: "7d" });
    expect(data).toMatchObject({ turns: 5, apiEquivalentCostUsd: 14.8 });
    const [bot] = data.bots;
    const [thread] = data.directThreads;
    expect(data.bots).toHaveLength(1);
    expect(data.directThreads).toHaveLength(1);
    expect(bot!.turns + thread!.turns).toBe(data.turns);
    expect(bot!.apiEquivalentCostUsd! + thread!.apiEquivalentCostUsd!).toBeCloseTo(data.apiEquivalentCostUsd!, 6);
    expect(bot).toMatchObject({
      turns: 2, usdPerTurn: 3.15, cacheHitPercent: 33.3, peakContextPercent: 25,
      home: { turns: 1, apiEquivalentCostUsd: 3, cronTurns: 1 },
      work: { turns: 1, apiEquivalentCostUsd: 3.3, cacheHitPercent: 50, cronTurns: 0 }
    });
    expect(bot!.poolShares.map(p => p.pool)).toEqual(["claude"]);
    expect(bot!.poolShares[0]!.sharePercent).toBeCloseTo(100 * 6.3 / 9.3, 6);
    const shares = Object.fromEntries(thread!.poolShares.map(p => [p.pool, p.sharePercent]));
    expect(shares.claude).toBeCloseTo(100 * 3 / 9.3, 6);
    expect(shares.codex).toBe(100);
    expect(data.subscriptions.map(s => s.name)).toEqual(["Claude", "Codex"]);
    const cycles = data.subscriptions[0]!.cycles;
    expect(cycles.map(c => [c.turns, c.usdPerPercent, c.usdPerTurn])).toEqual([[1, 0.042857, 3], [3, 0.093, 3.1]]);
    expect(data.subscriptions[0]).toMatchObject({ turns: 4, usdPerPercent: 0.072353, usdPerTurn: 3.075 });
    expect(data.origins.map(o => [o.id, o.turns])).toEqual([
      ["human", 2], ["cron", 1], ["task", 1], ["goal", 1], ["other", 0]
    ]);
  });

  it("shifts heatmap cells into the viewer's time zone", () => {
    const { store, db } = openStore();
    store.usageAnalytics.ensureBackfilled();
    db.prepare(`INSERT INTO usage_turn_ledger
      (workspace_id,backend_kind,backend_session_id,turn_id,conversation_id,model,started_at,updated_at,
       token_metrics_kind,uncached_input_tokens)
      VALUES ('default','claude','s','t','c','claude-sonnet-4-6',?,?,'exact',10)`)
      .run("2026-04-12T22:00:00.000Z", "2026-04-12T22:00:00.000Z");
    const cell = (tzOffsetMinutes: number) =>
      store.usageAnalytics.getDashboard({ range: "all", tzOffsetMinutes }).heatmap.map(c => [c.weekday, c.slot, c.turns]);
    expect(cell(0)).toEqual([[6, 5, 1]]);
    expect(cell(540)).toEqual([[0, 1, 1]]);
  });

  it("builds a daily series in the viewer's zone and never reports unmeasured usage as zero", () => {
    const { store, db } = openStore();
    store.usageAnalytics.ensureBackfilled();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-04-15T12:00:00.000Z") });
    try {
      const turn = db.prepare(`INSERT INTO usage_turn_ledger
        (workspace_id,backend_kind,backend_session_id,turn_id,model,started_at,updated_at,token_metrics_kind,
         uncached_input_tokens,cache_read_tokens,cache_write_other_tokens,output_tokens,reasoning_tokens)
        VALUES ('default',?,'s',?,?,?,?,?,?,?,?,?,?)`);
      const add = (backend: string, id: string, model: string, at: string,
        tokens: [number, number, number, number, number] | null) =>
        turn.run(backend, id, model, at, at, tokens ? "exact" : "context_only", ...(tokens ?? [null, null, null, null, null]));
      // 22:00 UTC is the next day at UTC+9.
      add("claude", "a", "claude-sonnet-4-6", "2026-04-12T22:00:00.000Z", [10, 20, 0, 5, 3]);
      add("codex", "b", "gpt-5.4", "2026-04-14T01:00:00.000Z", [100, 0, 0, 7, 4]);
      add("opencode", "c", "unpriced-model", "2026-04-14T02:00:00.000Z", [1, 2, 3, 4, 5]);
      add("antigravity", "d", "gemini-2.5-pro", "2026-04-11T03:00:00.000Z", null);
      // An exact row whose result never arrived.
      add("claude", "e", "claude-sonnet-4-6", "2026-04-11T04:00:00.000Z", [0, 0, 0, 0, 0]);

      const usage = store.usageAnalytics.getDashboard({ range: "7d", tzOffsetMinutes: 540 }).usage!;
      expect(usage.daily.map(d => d.date)).toEqual([
        "2026-04-08", "2026-04-09", "2026-04-10", "2026-04-11",
        "2026-04-12", "2026-04-13", "2026-04-14", "2026-04-15"
      ]);
      const day = (date: string) => usage.daily.find(d => d.date === date)!;
      expect(day("2026-04-10")).toMatchObject({
        turns: 0, apiEquivalentCostUsd: 0, tokens: { cachedInput: 0, output: 0, cacheWrite: 0 }
      });
      expect(day("2026-04-11")).toMatchObject({ turns: 2, unmeasuredTurns: 2, apiEquivalentCostUsd: null, tokens: null });
      expect(day("2026-04-13").tokens).toEqual({
        cachedInput: 20, uncachedInput: 10, output: 5, cacheWrite: 0, cacheWriteUnknownTurns: 0
      });
      // Codex stored 0 writes, which is not proof of none. OpenCode adds reasoning to output.
      expect(day("2026-04-14")).toMatchObject({
        unpricedTurns: 1,
        tokens: { cachedInput: 2, uncachedInput: 101, output: 16, cacheWrite: 3, cacheWriteUnknownTurns: 1 }
      });
      expect(usage.total).toMatchObject({ turns: 5, unmeasuredTurns: 2, unpricedTurns: 1 });
      expect(store.usageAnalytics.getDashboard({ range: "24h" }, { kind: "model", id: "gpt-5.4" }))
        .not.toHaveProperty("usage");
    } finally {
      vi.useRealTimers();
    }
  });
});
