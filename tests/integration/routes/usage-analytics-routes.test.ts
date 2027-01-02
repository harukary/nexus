import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { expectJsonOk } from "../../helpers/expectJsonOk.js";
import { isMobileOperatorRouteAllowed } from "../../../src/server/http/device-auth.js";
import type {
  BotUsageAnalyticsResponse,
  ThreadUsageAnalyticsDetailResponse,
  ThreadUsageAnalyticsListResponse,
  UsageAnalyticsSummaryResponse
} from "../../../src/storage/usage-analytics-repository.js";

describe("usage analytics HTTP routes", () => {
  const contexts: TestAppContext[] = [];
  const auth = { authorization: "Bearer test-token" };

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function setupApp(): TestAppContext {
    const ctx = createTestApp();
    contexts.push(ctx);
    return ctx;
  }

  it("enforces authentication and validates query parameters", async () => {
    const ctx = setupApp();

    for (const url of [
      "/api/monitoring/analytics/summary",
      "/api/monitoring/analytics/bots",
      "/api/monitoring/analytics/threads",
      "/api/monitoring/analytics/threads/conv-1",
      "/api/monitoring/analytics/skills"
    ]) {
      const res = await ctx.app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(401);
    }

    expect(
      (await ctx.app.inject({ method: "GET", url: "/api/monitoring/analytics/summary?range=invalid", headers: auth }))
        .statusCode
    ).toBe(400);
    expect(
      (await ctx.app.inject({ method: "GET", url: "/api/monitoring/analytics/summary?backend=unknown", headers: auth }))
        .statusCode
    ).toBe(400);
    expect(
      (await ctx.app.inject({ method: "GET", url: "/api/monitoring/analytics/summary?from=not-a-date", headers: auth }))
        .statusCode
    ).toBe(400);
    expect(
      (await ctx.app.inject({ method: "GET", url: "/api/monitoring/analytics/threads?sort=nope", headers: auth }))
        .statusCode
    ).toBe(400);
    expect(
      (await ctx.app.inject({ method: "GET", url: "/api/monitoring/analytics/threads?limit=500", headers: auth }))
        .statusCode
    ).toBe(400);
  });

  it("serves summary, bots, threads, and thread drilldown with lazy backfill and filters", async () => {
    const ctx = setupApp();
    const { store } = ctx;
    const db = (store as unknown as { db: DatabaseSync }).db;

    store.createProject({
      workspaceId: "default",
      id: "proj-1",
      name: "Core App",
      primaryRoot: "/tmp/core-app"
    });
    const bot = store.bots.createBot({
      id: "bot-watcher",
      workspaceId: "default",
      slug: "watcher",
      name: "Watcher Bot",
      status: "active"
    });

    store.conversations.ensure("default", "conv-a");
    store.conversations.patchAttributes({
      workspaceId: "default",
      conversationId: "conv-a",
      expectedRevision: 0,
      title: "Heavy Claude Thread"
    });
    store.conversations.assignBot("default", "conv-a", { id: bot.id, role: "home" });
    store.bindConversationProject({
      workspaceId: "default",
      conversationId: "conv-a",
      projectId: "proj-1",
      workingDir: "/tmp/core-app"
    });
    store.recordConversationInput({
      workspaceId: "default",
      conversationId: "conv-a",
      inputKey: "in-a1",
      origin: "cron",
      backendKind: "claude",
      backendSessionId: "s-claude-a",
      turnId: "t-a1"
    });

    store.conversations.ensure("default", "conv-b");
    store.conversations.patchAttributes({
      workspaceId: "default",
      conversationId: "conv-b",
      expectedRevision: 0,
      title: "Antigravity Thread"
    });
    store.recordConversationInput({
      workspaceId: "default",
      conversationId: "conv-b",
      inputKey: "in-b1",
      origin: "human",
      backendKind: "antigravity",
      backendSessionId: "s-agy-b",
      turnId: "t-b1"
    });

    // Insert raw events directly into SQLite to verify lazy backfill runs automatically via HTTP
    db.prepare(
      `INSERT INTO claude_backend_events
       (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "default",
      "conv-a",
      "s-claude-a",
      "t-a1",
      "backend.claude.assistant_usage",
      JSON.stringify({
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 1_000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 10_000 }
      }),
      "2026-04-15 10:00:00"
    );
    db.prepare(
      `INSERT INTO claude_backend_events
       (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "default",
      "conv-a",
      "s-claude-a",
      "t-a1",
      "backend.claude.usage",
      JSON.stringify({
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 30_000,
          cache_creation_input_tokens: 10_000,
          cache_creation: { ephemeral_5m_input_tokens: 8_000, ephemeral_1h_input_tokens: 2_000 },
          output_tokens: 2_000,
          output_tokens_details: { thinking_tokens: 500 }
        }
      }),
      "2026-04-15 10:00:05"
    );
    db.prepare(
      `INSERT INTO antigravity_backend_events
       (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "default",
      "conv-b",
      "s-agy-b",
      "t-b1",
      "backend.antigravity.usage_update",
      JSON.stringify({ used: 120_000, size: 1_000_000 }),
      "2026-04-15 10:05:00"
    );
    db.prepare(
      `INSERT INTO bot_wakes (id, bot_id, reason, source_key, state, created_at, updated_at)
       VALUES (?, ?, 'cron', 'src-1', 'accepted', '2026-04-15 09:59:00', '2026-04-15 09:59:00')`
    ).run("wake-1", bot.id);

    // 1. Summary
    const summary = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/summary?range=all",
        headers: auth
      })
    ) as UsageAnalyticsSummaryResponse;
    expect(summary).toMatchObject({
      window: { range: "all", from: null, to: null },
      totals: {
        turns: 2,
        exactTokenTurns: 1,
        contextOnlyTurns: 1,
        uncachedInputTokens: 1_000,
        cacheReadTokens: 30_000,
        cacheWriteTokens: 10_000,
        cacheWrite5mTokens: 8_000,
        cacheWrite1hTokens: 2_000,
        cacheWriteOtherTokens: 0,
        outputTokens: 2_000,
        reasoningTokens: 500,
        weightedTokens: 28_000,
        peakContextUsed: 120_000,
        sumStepContext: 41_000 + 120_000
      }
    });
    expect(summary.cacheGapBuckets).toHaveLength(4);
    expect(summary.byBackend.map((b) => b.backend)).toEqual(["claude", "antigravity"]);
    expect(summary.byOrigin.map((o) => o.origin)).toEqual(["cron", "human"]);
    expect(summary.byProject.map((p) => p.projectName)).toEqual(["Core App", "Unassigned"]);
    expect(summary.byModel.map((m) => `${m.backend}:${m.model ?? "none"}`)).toEqual([
      "claude:claude-sonnet-4-6",
      "antigravity:none"
    ]);
    expect(summary.attribution.map((a) => `${a.kind}:${a.label}`)).toEqual([
      "bot:Watcher Bot",
      "unassigned:No project"
    ]);
    expect(summary.daily).toHaveLength(1);
    expect(summary.daily[0]?.date).toBe("2026-04-15");
    expect(summary.dailyByBackend).toHaveLength(2);
    expect(summary.pricingVersion).toBeTruthy();
    expect(summary.totals.pricedTurns).toBe(1);
    expect(summary.totals.contextOnlyTurns).toBe(1);
    expect(summary.totals.estimatedUsd).toBeGreaterThan(0);
    expect(summary.insights).toEqual([]);
    expect(summary).toHaveProperty("quotaHistory");
    const dashboard = expectJsonOk(await ctx.app.inject({
      method: "GET", headers: auth, url: "/api/monitoring/analytics/summary?view=dashboard&range=all"
    }));
    expect(dashboard).toMatchObject({ view: "dashboard", apiEquivalentCostUsd: summary.totals.estimatedUsd });
    expect(dashboard).not.toHaveProperty("quotaHistory");
    expect(dashboard).not.toHaveProperty("daily");
    expect((await ctx.app.inject({
      method: "GET", headers: auth, url: "/api/monitoring/analytics/summary?view=dashboard&kind=model"
    })).statusCode).toBe(400);
    expect(expectJsonOk(await ctx.app.inject({
      method: "GET", headers: auth,
      url: "/api/monitoring/analytics/summary?view=dashboard&range=7d&tzOffsetMinutes=540"
    }))).toMatchObject({
      view: "dashboard", turns: expect.any(Number),
      subscriptions: [], bots: expect.any(Array), directThreads: expect.any(Array),
      models: expect.any(Array), origins: expect.any(Array), heatmap: expect.any(Array)
    });
    for (const offset of ["841", "-841", "1.5", "abc"]) {
      expect((await ctx.app.inject({
        method: "GET", headers: auth,
        url: "/api/monitoring/analytics/summary?view=dashboard&tzOffsetMinutes=" + offset
      })).statusCode).toBe(400);
    }

    // 3b. Threads sorting by cost
    const byCost = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/threads?range=all&sort=cost",
        headers: auth
      })
    ) as ThreadUsageAnalyticsListResponse;
    expect(byCost.sort).toBe("cost");
    expect(byCost.items.map((t) => t.conversationId)).toEqual(["conv-a", "conv-b"]);

    // Summary filtered by backend=antigravity
    const agySummary = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/summary?range=all&backend=antigravity",
        headers: auth
      })
    ) as UsageAnalyticsSummaryResponse;
    expect(agySummary.totals.turns).toBe(1);
    expect(agySummary.totals.weightedTokens).toBeNull();
    expect(agySummary.totals.cacheHitRate).toBeNull();

    // 2. Bots
    const bots = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/bots?range=all",
        headers: auth
      })
    ) as BotUsageAnalyticsResponse;
    expect(bots.items).toHaveLength(1);
    expect(bots.items[0]).toMatchObject({
      botId: bot.id,
      slug: "watcher",
      name: "Watcher Bot",
      wakeCount: 1,
      home: { turns: 1, weightedTokens: 28_000 },
      work: { turns: 0, weightedTokens: null }
    });

    // 3. Threads sorting
    const byWeighted = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/threads?range=all&sort=weighted",
        headers: auth
      })
    ) as ThreadUsageAnalyticsListResponse;
    expect(byWeighted.sort).toBe("weighted");
    expect(byWeighted.items.map((t) => t.conversationId)).toEqual(["conv-a", "conv-b"]);

    const byContextLoad = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/threads?range=all&sort=context_load&limit=1",
        headers: auth
      })
    ) as ThreadUsageAnalyticsListResponse;
    expect(byContextLoad.items).toHaveLength(1);
    expect(byContextLoad.items[0]?.conversationId).toBe("conv-b");

    // 4. Thread detail
    const detail = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/threads/conv-a?range=all",
        headers: auth
      })
    ) as ThreadUsageAnalyticsDetailResponse;
    expect(detail.thread).toMatchObject({
      conversationId: "conv-a",
      title: "Heavy Claude Thread",
      projectId: "proj-1",
      projectName: "Core App",
      botId: bot.id,
      botSlug: "watcher",
      botName: "Watcher Bot",
      botRole: "home",
      backends: ["claude"],
      models: ["claude-sonnet-4-6"]
    });
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]).toMatchObject({
      turnId: "t-a1",
      weightedTokens: 28_000,
      cacheWrite5mTokens: 8_000,
      cacheWrite1hTokens: 2_000
    });

    // Unknown thread returns thread: null and empty turns
    const missing = expectJsonOk(
      await ctx.app.inject({
        method: "GET",
        url: "/api/monitoring/analytics/threads/does-not-exist?range=all",
        headers: auth
      })
    );
    expect(missing).toMatchObject({ thread: null, turns: [] });
  });

  it("allows paired mobile/desktop operator device tokens on analytics GET routes only", () => {
    expect(isMobileOperatorRouteAllowed("GET", "/api/monitoring/analytics/summary?range=7d")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/monitoring/analytics/bots")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/monitoring/analytics/threads?sort=weighted")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/monitoring/analytics/threads/conv_123")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/monitoring/analytics/summary")).toBe(false);
    expect(isMobileOperatorRouteAllowed("GET", "/api/monitoring/analytics/threads/conv_123/extra")).toBe(false);
    expect(isMobileOperatorRouteAllowed("GET", "/api/monitoring/overview")).toBe(false);
  });

  it("resolves only current Skill packages in the requested workspace and registered project roots", async () => {
    const ctx = setupApp();
    const root = (id: string) => path.join(ctx.env.NEXUS_HOME, id);
    function skill(id: string, name: string) {
      const dir = path.join(root(id), ".agents", "skills", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Example\n---\nBody\n`);
      return dir;
    }
    const local = skill("primary", "local");
    skill("secondary", "extra");
    const duplicate = skill("secondary", "local");
    skill("unregistered", "retired");
    skill("elsewhere", "foreign");
    skill("other", "neighbor");
    const project = { workspaceId: "default", projectId: "p" };
    for (const [workspaceId, id, dir] of [["default", "p", "primary"], ["default", "q", "other"], ["second", "r", "elsewhere"]] as const) {
      ctx.store.createProject({ workspaceId, id, name: id, primaryRoot: root(dir) });
    }
    ctx.store.upsertProjectRoot({ ...project, path: root("secondary"), access: "read_only" });
    ctx.store.conversations.ensure("default", "c");
    ctx.store.bindConversationProject({ ...project, conversationId: "c", workingDir: root("primary") });
    const skills = ["local", "extra", "foreign", "neighbor", "retired"].map(name => ({ name }));
    ctx.store.usageSkills.record({
      workspaceId: "default", conversationId: "c", backend: "claude",
      payloadJson: JSON.stringify({ item: { id: "read", status: "completed", preview: { skills } } })
    });
    const names = async (query: string) => {
      const res = await ctx.app.inject({ method: "GET", url: "/api/monitoring/analytics/skills?" + query, headers: auth });
      expectJsonOk(res);
      return res.json().items.map((item: { name: string }) => item.name);
    };
    expect(await names("scope=repository")).toEqual(["extra", "local", "neighbor"]);
    expect(await names("scope=repository&projectId=p")).toEqual(["extra", "local"]);
    expect(await names("scope=unlisted&projectId=p")).toEqual(["foreign", "neighbor", "retired"]);
    fs.unlinkSync(path.join(local, "SKILL.md"));
    fs.unlinkSync(path.join(duplicate, "SKILL.md"));
    expect(await names("scope=unlisted")).toEqual(["foreign", "local", "retired"]);
  });

  it("reports Skill loads once per completed tool item", async () => {
    const ctx = setupApp();
    const event = (status: string) => ({
      workspaceId: "default", conversationId: "conv-skill", threadId: "s1", turnId: "t1",
      eventType: "backend.claude.work_item",
      payloadJson: JSON.stringify({ item: { id: "tool-1", kind: "tool", status, preview: { name: "Skill", skills: [{ name: "not-in-catalog" }] } } })
    });
    ctx.store.createProject({workspaceId:"default", id:"skills-project", name:"Skills", primaryRoot:"/tmp/test-skills"});
    ctx.store.conversations.ensure("default","conv-skill");
    ctx.store.bindConversationProject({workspaceId:"default",conversationId:"conv-skill",projectId:"skills-project",workingDir:"/tmp/test-skills"});
    ctx.store.addClaudeBackendEvent(event("in_progress"));
    ctx.store.addClaudeBackendEvent(event("completed"));

    const res = await ctx.app.inject({ method: "GET", url: "/api/monitoring/analytics/skills?scope=unlisted", headers: auth });
    expectJsonOk(res);
    const filtered = async (projectId: string) => (await ctx.app.inject({
      method: "GET", url: "/api/monitoring/analytics/skills?scope=unlisted&projectId=" + projectId, headers: auth
    })).json().items;
    expect(await filtered("skills-project")).toEqual(res.json().items);
    expect(await filtered("other")).toEqual([]);
    expect(res.json().items).toMatchObject([{ name: "not-in-catalog", readCount: 1, conversationCount: 1, mutable: false }]);
  });
});
