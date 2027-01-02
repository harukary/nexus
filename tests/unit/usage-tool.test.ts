import { spawnSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error Untyped CLI module.
import { buildUsageRequest, contextPeakPercent, formatByteSize, formatCacheHitRate, formatGapDuration, formatTokenCount, renderBots, renderSkills, renderSummary, renderThreadDetail, renderThreads, renderUsageOutput, runUsageCli, usage } from "../../scripts/cli/ops/usage-tool.mjs";
// @ts-expect-error Untyped CLI helper module.
import { CliInputError } from "../../scripts/cli/lib/cli-common.mjs";
// @ts-expect-error Untyped docs checker module.
import { loadInventory } from "../../scripts/check-cli-api-docs.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const nexusctlPath = path.join(repoRoot, "bin", "nexusctl");
const usageToolPath = path.join(repoRoot, "scripts", "cli", "ops", "usage-tool.mjs");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

function sampleTotals(overrides: Record<string, unknown> = {}) {
  return {
    turns: 14,
    exactTokenTurns: 12,
    contextOnlyTurns: 2,
    uncachedInputTokens: 15_000,
    cacheReadTokens: 320_000,
    cacheWriteTokens: 45_000,
    cacheWrite5mTokens: 30_000,
    cacheWrite1hTokens: 15_000,
    cacheWriteOtherTokens: 0,
    outputTokens: 18_000,
    reasoningTokens: 4_000,
    weightedTokens: 204_500,
    cacheHitRate: 0.842,
    over1hTurns: 2,
    stepCount: 22,
    peakContextUsed: 140_000,
    contextWindow: 200_000,
    sumStepContext: 180_000,
    toolCalls: 9,
    ...overrides
  };
}

function contextOnlyTotals(overrides: Record<string, unknown> = {}) {
  return {
    turns: 4,
    exactTokenTurns: 0,
    contextOnlyTurns: 4,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheWriteOtherTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    weightedTokens: null,
    cacheHitRate: null,
    over1hTurns: 0,
    stepCount: 11,
    peakContextUsed: 64_000,
    contextWindow: 1_000_000,
    sumStepContext: 95_000,
    toolCalls: 3,
    ...overrides
  };
}

describe("usage-tool CLI parsing and query building", () => {
  it("returns help for empty args and help flags", () => {
    expect(buildUsageRequest([])).toEqual({ help: true });
    expect(buildUsageRequest(["--help"])).toEqual({ help: true });
    expect(buildUsageRequest(["-h"])).toEqual({ help: true });
    expect(buildUsageRequest(["help"])).toEqual({ help: true });
    expect(buildUsageRequest(["summary", "--help"])).toEqual({ help: true });
  });

  it("builds summary requests with filters and output flags", () => {
    expect(
      buildUsageRequest([
        "summary",
        "--range",
        "30d",
        "--from",
        "2026-12-01T00:00:00Z",
        "--to=2026-12-28T00:00:00Z",
        "--backend",
        "claude",
        "--project",
        "proj-1",
        "--bot",
        "bot-1",
        "--origin",
        "cron",
        "--json"
      ])
    ).toEqual({
      help: false,
      command: "summary",
      method: "GET",
      endpoint:
        "/api/monitoring/analytics/summary?range=30d&from=2026-12-01T00%3A00%3A00Z&to=2026-12-28T00%3A00%3A00Z&backend=claude&projectId=proj-1&botId=bot-1&origin=cron",
      json: true,
      pretty: false
    });
  });

  it("forwards cost ordering and reports truncation and priced coverage", () => {
    expect(buildUsageRequest(["skills", "--project", "p1"]).endpoint).toContain("projectId=p1");
    expect(buildUsageRequest(["threads", "--sort", "cost"])).toMatchObject({
      endpoint: expect.stringContaining("sort=cost")
    });
    const rendered = renderThreads({ sort: "cost", totalCount: 51, items: [{
      conversationId: "sample", title: "sample", totals: { ...sampleTotals(), estimatedUsd: 1, turns: 3, pricedTurns: 1 }
    }] });
    expect(rendered).toContain("total=51, omitted=50");
    expect(rendered).toContain("$1.0000 (1/3 priced)");
    expect(renderSummary({ totals: sampleTotals() })).toContain("API equivalent (not billed)");
  });

  it("builds bots, threads, and thread detail requests", () => {
    expect(buildUsageRequest(["bots", "--range", "7d", "--backend", "codex", "--pretty"])).toEqual({
      help: false,
      command: "bots",
      method: "GET",
      endpoint: "/api/monitoring/analytics/bots?range=7d&backend=codex",
      json: true,
      pretty: true
    });

    expect(
      buildUsageRequest([
        "threads",
        "--range",
        "24h",
        "--project",
        "proj-2",
        "--bot",
        "bot-2",
        "--origin",
        "human",
        "--sort",
        "cache_write",
        "--limit",
        "25"
      ])
    ).toEqual({
      help: false,
      command: "threads",
      method: "GET",
      endpoint:
        "/api/monitoring/analytics/threads?range=24h&projectId=proj-2&botId=bot-2&origin=human&sort=cache_write&limit=25",
      json: false,
      pretty: false
    });

    expect(buildUsageRequest(["thread", "conv/with space", "--range", "all"])).toEqual({
      help: false,
      command: "thread",
      method: "GET",
      endpoint: "/api/monitoring/analytics/threads/conv%2Fwith%20space?range=all",
      json: false,
      pretty: false
    });
  });

  it("builds skills requests with scope, mode, unused-only, and common filters", () => {
    expect(
      buildUsageRequest([
        "skills",
        "--range",
        "30d",
        "--from",
        "2026-12-01T00:00:00Z",
        "--to",
        "2026-12-28T00:00:00Z",
        "--backend",
        "claude",
        "--scope",
        "common",
        "--mode",
        "auto",
        "--unused-only",
        "--pretty"
      ])
    ).toEqual({
      help: false,
      command: "skills",
      method: "GET",
      endpoint:
        "/api/monitoring/analytics/skills?range=30d&from=2026-12-01T00%3A00%3A00Z&to=2026-12-28T00%3A00%3A00Z&backend=claude&scope=common&mode=auto&unusedOnly=true",
      json: true,
      pretty: true
    });

    expect(buildUsageRequest(["skills", "--scope", "repository"]).endpoint)
      .toBe("/api/monitoring/analytics/skills?scope=repository");

    expect(buildUsageRequest(["skills", "--unused-only=false"])).toEqual({
      help: false,
      command: "skills",
      method: "GET",
      endpoint: "/api/monitoring/analytics/skills",
      json: false,
      pretty: false
    });
  });

  it("rejects invalid subcommands, arguments, and flag values with CliInputError", () => {
    const cases: Array<[string[], string]> = [
      [["unknown"], "Unknown usage subcommand"],
      [["thread"], "requires a <conversation-id>"],
      [["summary", "extra"], "Unexpected positional argument"],
      [["bots", "--project", "p1"], "Unknown flag for usage bots"],
      [["summary", "--sort", "weighted"], "Unknown flag for usage summary"],
      [["thread", "conv-1", "--backend", "claude"], "Unknown flag for usage thread"],
      [["summary", "--range", "90d"], "--range must be one of"],
      [["summary", "--backend", "gemini"], "--backend must be one of"],
      [["threads", "--sort", "bill"], "--sort must be one of"],
      [["threads", "--limit", "0"], "--limit must be an integer between 1 and 200"],
      [["threads", "--limit", "201"], "--limit must be an integer between 1 and 200"],
      [["threads", "--limit", "abc"], "--limit must be an integer between 1 and 200"],
      [["summary", "--from", "not-a-date"], "--from must be a valid ISO-8601 timestamp"],
      [["summary", "--from", "2026-12-28T00:00:00Z", "--to", "2026-12-20T00:00:00Z"], "--from must be earlier"],
      [["summary", "--range", "7d", "--range", "30d"], "Duplicate flag"],
      [["summary", "--project"], "Flag --project requires a value"],
      [["summary", "--json=maybe"], "--json expects true or false"],
      [["skills", "extra"], "Unexpected positional argument"],
      [["skills", "--bot", "b1"], "Unknown flag for usage skills"],
      [["summary", "--scope", "common"], "Unknown flag for usage summary"],
      [["summary", "--unused-only"], "Unknown flag for usage summary"],
      [["skills", "--scope", "global"], "--scope must be one of"],
      [["skills", "--mode", "always"], "--mode must be one of"],
      [["skills", "--unused-only=maybe"], "--unused-only expects true or false"]
    ];

    for (const [argv, expected] of cases) {
      expect(() => buildUsageRequest(argv)).toThrow(CliInputError);
      expect(() => buildUsageRequest(argv)).toThrow(expected);
    }
  });
});

describe("usage-tool formatting and rendering", () => {
  it("formats token counts, cache hit rates, gap durations, and context peaks", () => {
    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(4_200)).toBe("4.2k");
    expect(formatTokenCount(45_000)).toBe("45k");
    expect(formatTokenCount(1_250_000)).toBe("1.3M");
    expect(formatTokenCount(1_500_000_000)).toBe("1.50B");

    expect(formatCacheHitRate(null)).toBe("—");
    expect(formatCacheHitRate(0.8423)).toBe("84.2%");

    expect(formatGapDuration(null)).toBe("—");
    expect(formatGapDuration(42)).toBe("42s");
    expect(formatGapDuration(300)).toBe("5m");
    expect(formatGapDuration(5400)).toBe("1.5h");
    expect(formatGapDuration(172_800)).toBe("2.0d");

    expect(contextPeakPercent(140_000, 200_000)).toBe(70);
    expect(contextPeakPercent(null, 200_000)).toBeNull();

    expect(formatByteSize(null)).toBe("—");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(4_200)).toBe("4.2 KB");
    expect(formatByteSize(18_400)).toBe("18 KB");
    expect(formatByteSize(1_500_000)).toBe("1.5 MB");
  });

  it("renders summary with exact + context-only backends, gap buckets, and insights", () => {
    const summary = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: "2026-12-21T07:00:00Z", to: "2026-12-28T07:00:00Z" },
      totals: sampleTotals(),
      cacheGapBuckets: [
        {
          bucket: "within_5m",
          turns: 10,
          uncachedInputTokens: 5_000,
          cacheReadTokens: 300_000,
          cacheWriteTokens: 15_000,
          cacheWrite5mTokens: 15_000,
          cacheWrite1hTokens: 0,
          outputTokens: 12_000,
          cacheHitRate: 0.9375,
          avgCacheWritePerTurn: 1_500
        },
        {
          bucket: "over_1h",
          turns: 2,
          uncachedInputTokens: 10_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 30_000,
          cacheWrite5mTokens: 15_000,
          cacheWrite1hTokens: 15_000,
          outputTokens: 6_000,
          cacheHitRate: 0.333,
          avgCacheWritePerTurn: 15_000
        }
      ],
      byBackend: [
        { backend: "claude", totals: sampleTotals({ turns: 10, exactTokenTurns: 10, contextOnlyTurns: 0 }) },
        { backend: "antigravity", totals: contextOnlyTotals() }
      ],
      byOrigin: [{ origin: "human", totals: sampleTotals() }],
      byProject: [{ projectId: "proj-1", projectName: "nexus", totals: sampleTotals() }],
      daily: [],
      insights: [
        {
          code: "over_1h_cache_writes",
          severity: "warn",
          title: "Cold 1h cache rewrites dominate",
          detail: "2 turns resumed after >1h and wrote 15k 1h cache tokens.",
          conversationId: "conv-1"
        }
      ]
    };

    const output = renderSummary(summary);
    expect(output).toContain("Usage Analytics Summary (range=7d, 2026-12-21T07:00:00Z..2026-12-28T07:00:00Z)");
    expect(output).toContain("weighted=205k");
    expect(output).toContain("cache-hit=84.2%");
    expect(output).toContain("cache-write=45k (30k/15k)");
    expect(output).toContain("output=18k");
    expect(output).toContain(">1h-gap=2");
    expect(output).toContain("antigravity");
    expect(output).toContain("95k (ctx)");
    expect(output).toContain("[WARN] Cold 1h cache rewrites dominate (over_1h_cache_writes) [thread=conv-1]");

    expect(renderUsageOutput("summary", summary, { json: true, pretty: false })).toBe(JSON.stringify(summary));
    expect(renderUsageOutput("summary", summary, { json: true, pretty: true })).toBe(JSON.stringify(summary, null, 2));
  });

  it("renders bots, threads, thread detail, and empty states cleanly", () => {
    const botsOutput = renderBots({
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: null, to: null },
      items: [
        {
          botId: "bot-1",
          slug: "leader",
          name: "Nex",
          status: "active",
          isLeader: true,
          wakeCount: 8,
          totals: sampleTotals(),
          home: sampleTotals({ turns: 6, weightedTokens: 80_000, cacheHitRate: 0.62, over1hTurns: 2 }),
          work: sampleTotals({ turns: 8, weightedTokens: 124_500, cacheHitRate: 0.91, over1hTurns: 0 }),
          threads: [
            {
              conversationId: "conv-home",
              title: "Home Thread",
              botRole: "home",
              backends: ["claude"],
              totals: sampleTotals({ turns: 6, weightedTokens: 80_000 }),
              lastActivityAt: "2026-12-28T06:00:00Z"
            }
          ]
        }
      ]
    });
    expect(botsOutput).toContain("Nex (leader)*");
    expect(botsOutput).toContain("└ home");
    expect(botsOutput).toContain("└ work");
    expect(botsOutput).toContain("[home] Home Thread (conv-home)");

    const threadsOutput = renderThreads({
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: null, to: null },
      sort: "weighted",
      items: [
        {
          conversationId: "conv-1",
          title: "Cache investigation",
          projectId: "proj-1",
          projectName: "nexus",
          botId: null,
          botSlug: null,
          botName: null,
          botRole: null,
          backends: ["claude"],
          models: ["claude-sonnet-4-5"],
          totals: sampleTotals(),
          lastActivityAt: "2026-12-28T06:00:00Z"
        },
        {
          conversationId: "conv-2",
          title: "Antigravity scan",
          projectId: null,
          projectName: null,
          botId: "bot-1",
          botSlug: "leader",
          botName: "Nex",
          botRole: "work",
          backends: ["antigravity"],
          models: ["gemini-4"],
          totals: contextOnlyTotals(),
          lastActivityAt: "2026-12-28T06:30:00Z"
        }
      ]
    });
    expect(threadsOutput).toContain("conv-1");
    expect(threadsOutput).toContain("Cache investigation");
    expect(threadsOutput).toContain("bot:leader/work");
    expect(threadsOutput).toContain("95k (ctx)");

    const detailOutput = renderThreadDetail({
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: null, to: null },
      thread: {
        conversationId: "conv-1",
        title: "Cache investigation",
        projectId: "proj-1",
        projectName: "nexus",
        botId: null,
        botSlug: null,
        botName: null,
        botRole: null,
        backends: ["claude", "antigravity"],
        models: ["claude-sonnet-4-5", "gemini-4"],
        totals: sampleTotals(),
        lastActivityAt: "2026-12-28T06:30:00Z"
      },
      turns: [
        {
          backend: "claude",
          backendSessionId: "sess-1",
          turnId: "turn-1",
          model: "claude-sonnet-4-5",
          reasoningEffort: "high",
          inputOrigin: "human",
          causalOrigin: "human",
          startedAt: "2026-12-28T05:00:00.000Z",
          updatedAt: "2026-12-28T05:01:00.000Z",
          prevTurnGapSec: 5400,
          tokenMetricsKind: "exact",
          uncachedInputTokens: 5_000,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 20_000,
          cacheWrite5mTokens: 5_000,
          cacheWrite1hTokens: 15_000,
          cacheWriteOtherTokens: 0,
          outputTokens: 3_200,
          reasoningTokens: 800,
          weightedTokens: 67_250,
          cacheHitRate: 0.8,
          stepCount: 4,
          peakContextUsed: 120_000,
          contextWindow: 200_000,
          sumStepContext: 160_000,
          toolCalls: 3
        },
        {
          backend: "antigravity",
          backendSessionId: "sess-2",
          turnId: "turn-2",
          model: "gemini-4",
          reasoningEffort: null,
          inputOrigin: "human",
          causalOrigin: "human",
          startedAt: "2026-12-28T05:05:00.000Z",
          updatedAt: "2026-12-28T05:06:00.000Z",
          prevTurnGapSec: 300,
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
          stepCount: 3,
          peakContextUsed: 64_000,
          contextWindow: 1_000_000,
          sumStepContext: 95_000,
          toolCalls: 2
        }
      ]
    });
    expect(detailOutput).toContain("Thread Usage Detail: Cache investigation (conv-1)");
    expect(detailOutput).toContain("1.5h");
    expect(detailOutput).toContain("20k (5.0k/15k)");
    expect(detailOutput).toContain("context_only");
    expect(detailOutput).toContain("95k (ctx, 3s)");

    expect(renderSummary({ window: { range: "7d", from: null, to: null }, totals: { turns: 0 } })).toContain(
      "No usage turns recorded"
    );
    expect(renderBots({ window: { range: "7d", from: null, to: null }, items: [] })).toContain(
      "No bot usage recorded"
    );
    expect(renderThreads({ window: { range: "7d", from: null, to: null }, sort: "weighted", items: [] })).toContain(
      "No thread usage recorded"
    );
    expect(renderThreadDetail({ window: { range: "7d", from: null, to: null }, thread: null, turns: [] })).toContain(
      "Thread not found"
    );
  });

  it("renders skills catalog tax, table, insights, and empty state cleanly", () => {
    const skillsResponse = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "30d", from: "2026-11-28T07:00:00Z", to: "2026-12-28T07:00:00Z" },
      catalogRevision: "rev-1",
      catalogTax: {
        totalSkills: 10,
        autoSkillCount: 6,
        manualSkillCount: 3,
        disabledSkillCount: 1,
        totalAutoFrontmatterBytes: 10_000,
        activeAutoCount: 3,
        activeAutoFrontmatterBytes: 5_000,
        rareAutoCount: 1,
        rareAutoFrontmatterBytes: 1_500,
        zeroUseAutoCount: 2,
        zeroUseAutoFrontmatterBytes: 3_500,
        monolithicSkillCount: 1,
        heavyFrontmatterCount: 2
      },
      items: [
        {
          name: "investigate",
          packageId: "common:investigate",
          scope: "common",
          mode: "auto",
          mutable: true,
          readCount: 12,
          explicitCount: 3,
          conversationCount: 9,
          referenceReadCount: 4,
          lastUsedAt: "2026-12-28T05:30:00.000Z",
          backends: ["claude", "codex"],
          frontmatterBytes: 420,
          bodyBytes: 5_980,
          totalBytes: 6_400,
          lines: 180,
          refCount: 2,
          refBytes: 8_200,
          topReferences: [],
          flags: []
        },
        {
          name: "legacy-ops",
          packageId: "user:legacy-ops",
          scope: "user",
          mode: "auto",
          mutable: true,
          readCount: 0,
          explicitCount: 0,
          conversationCount: 0,
          referenceReadCount: 0,
          lastUsedAt: null,
          backends: [],
          frontmatterBytes: 2_100,
          bodyBytes: 24_000,
          totalBytes: 26_100,
          lines: 520,
          refCount: 0,
          refBytes: 0,
          topReferences: [],
          flags: ["zero_use", "heavy_frontmatter", "monolithic"]
        }
      ],
      insights: [
        {
          code: "unused_auto_skills",
          severity: "warn",
          title: "Unused auto skills consume catalog frontmatter",
          detail: "2 auto skills had zero reads in 30d (3.5 KB / 35.0%).",
          skillName: "legacy-ops"
        }
      ]
    };

    const output = renderSkills(skillsResponse);
    expect(output).toContain("Skill Usage Analytics (range=30d, 2026-11-28T07:00:00Z..2026-12-28T07:00:00Z, count=2)");
    expect(output).toContain("skills=10 (auto=6, manual=3, disabled=1)  auto-fm=10 KB");
    expect(output).toContain("zero-use-auto=2 (3.5 KB, 35.0%)");
    expect(output).toContain("rare-auto=1 (1.5 KB, 15.0%)");
    expect(output).toContain("monolithic=1  heavy-fm=2");
    expect(output).toContain("SKILL");
    expect(output).toContain("SCOPE/MODE");
    expect(output).toContain("REFS READ");
    expect(output).toContain("SKILL.MD");
    expect(output).toContain("LAST USED");
    expect(output).toContain("investigate");
    expect(output).toContain("common/auto");
    expect(output).toContain("6.4 KB (180L)");
    expect(output).toContain("2 (8.2 KB)");
    expect(output).toContain("2026-12-28T05:30:00Z");
    expect(output).toContain("legacy-ops");
    expect(output).toContain("zero_use,heavy_frontmatter,monolithic");
    expect(output).toContain(
      "[WARN] Unused auto skills consume catalog frontmatter (unused_auto_skills) [skill=legacy-ops]"
    );

    expect(renderUsageOutput("skills", skillsResponse, { json: false, pretty: false })).toBe(output);
    expect(renderUsageOutput("skills", skillsResponse, { json: true, pretty: false })).toBe(
      JSON.stringify(skillsResponse)
    );

    const emptyOutput = renderSkills({
      window: { range: "7d", from: null, to: null },
      catalogTax: {
        totalSkills: 0,
        autoSkillCount: 0,
        manualSkillCount: 0,
        disabledSkillCount: 0,
        totalAutoFrontmatterBytes: 0,
        activeAutoCount: 0,
        activeAutoFrontmatterBytes: 0,
        rareAutoCount: 0,
        rareAutoFrontmatterBytes: 0,
        zeroUseAutoCount: 0,
        zeroUseAutoFrontmatterBytes: 0,
        monolithicSkillCount: 0,
        heavyFrontmatterCount: 0
      },
      items: [],
      insights: []
    });
    expect(emptyOutput).toContain("No skills matched for this window.");
  });
});

describe("usage-tool HTTP client, CLI entrypoints, and docs inventory", () => {
  it("calls the authenticated Host API endpoints and prints formatted or JSON output", async () => {
    const requests: Array<{ url: string; auth: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      requests.push({ url: req.url ?? "", auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      if ((req.url ?? "").startsWith("/api/monitoring/analytics/summary")) {
        res.end(
          JSON.stringify({
            generatedAt: "2026-12-28T07:00:00Z",
            window: { range: "7d", from: null, to: null },
            totals: sampleTotals(),
            cacheGapBuckets: [],
            byBackend: [],
            byOrigin: [],
            byProject: [],
            daily: [],
            insights: []
          })
        );
        return;
      }
      if ((req.url ?? "").startsWith("/api/monitoring/analytics/skills")) {
        res.end(
          JSON.stringify({
            generatedAt: "2026-12-28T07:00:00Z",
            window: { range: "30d", from: null, to: null },
            catalogRevision: "rev-1",
            catalogTax: {
              totalSkills: 4,
              autoSkillCount: 2,
              manualSkillCount: 1,
              disabledSkillCount: 1,
              totalAutoFrontmatterBytes: 2_000,
              activeAutoCount: 1,
              activeAutoFrontmatterBytes: 1_000,
              rareAutoCount: 0,
              rareAutoFrontmatterBytes: 0,
              zeroUseAutoCount: 1,
              zeroUseAutoFrontmatterBytes: 1_000,
              monolithicSkillCount: 0,
              heavyFrontmatterCount: 1
            },
            items: [
              {
                name: "unused-auto",
                packageId: "common:unused-auto",
                scope: "common",
                mode: "auto",
                mutable: true,
                readCount: 0,
                explicitCount: 0,
                conversationCount: 0,
                referenceReadCount: 0,
                lastUsedAt: null,
                backends: [],
                frontmatterBytes: 1_000,
                bodyBytes: 3_000,
                totalBytes: 4_000,
                lines: 90,
                refCount: 0,
                refBytes: 0,
                topReferences: [],
                flags: ["zero_use", "heavy_frontmatter"]
              }
            ],
            insights: []
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          generatedAt: "2026-12-28T07:00:00Z",
          window: { range: "7d", from: null, to: null },
          thread: null,
          turns: []
        })
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const loadEnv = () => ({ baseUrl: `http://127.0.0.1:${port}`, token: "test-usage-token" });

    const lines: string[] = [];
    await runUsageCli(["summary", "--range", "7d", "--backend", "claude"], {
      loadEnv,
      stdout: (text: string) => lines.push(text)
    });
    expect(lines[0]).toContain("Usage Analytics Summary (range=7d)");
    expect(lines[0]).toContain("weighted=205k");

    const skillLines: string[] = [];
    await runUsageCli(["skills", "--range", "30d", "--scope", "common", "--mode", "auto", "--unused-only"], {
      loadEnv,
      stdout: (text: string) => skillLines.push(text)
    });
    expect(skillLines[0]).toContain("Skill Usage Analytics (range=30d, count=1)");
    expect(skillLines[0]).toContain("unused-auto");
    expect(skillLines[0]).toContain("zero-use-auto=1 (1.0 KB, 50.0%)");

    const jsonLines: string[] = [];
    await runUsageCli(["thread", "conv-42", "--json"], {
      loadEnv,
      stdout: (text: string) => jsonLines.push(text)
    });
    expect(JSON.parse(jsonLines[0]!)).toMatchObject({ thread: null, turns: [] });

    expect(requests).toEqual([
      { url: "/api/monitoring/analytics/summary?range=7d&backend=claude", auth: "Bearer test-usage-token" },
      {
        url: "/api/monitoring/analytics/skills?range=30d&scope=common&mode=auto&unusedOnly=true",
        auth: "Bearer test-usage-token"
      },
      { url: "/api/monitoring/analytics/threads/conv-42", auth: "Bearer test-usage-token" }
    ]);
  });

  it("exposes help via usage-tool.mjs and bin/nexusctl and exits 2 on invalid CLI usage", () => {
    const directHelp = spawnSync(process.execPath, [usageToolPath, "--help"], {
      cwd: repoRoot,
      encoding: "utf8"
    });
    expect(directHelp.status).toBe(0);
    expect(directHelp.stdout.trim()).toBe(usage);

    const mainHelp = spawnSync("/bin/bash", [nexusctlPath, "--help"], {
      cwd: repoRoot,
      encoding: "utf8"
    });
    expect(mainHelp.status).toBe(0);
    expect(mainHelp.stdout).toContain("usage");

    const subHelp = spawnSync("/bin/bash", [nexusctlPath, "help", "usage"], {
      cwd: repoRoot,
      encoding: "utf8"
    });
    expect(subHelp.status).toBe(0);
    expect(subHelp.stdout).toContain("nexusctl usage summary");
    expect(subHelp.stdout).toContain("nexusctl usage threads");
    expect(subHelp.stdout).toContain("nexusctl usage skills");

    const badCmd = spawnSync(process.execPath, [usageToolPath, "bogus"], {
      cwd: repoRoot,
      encoding: "utf8"
    });
    expect(badCmd.status).toBe(2);
    expect(badCmd.stderr).toContain("Unknown usage subcommand");
  });

  it("passes CLI/API docs inventory check with nexusctl usage documented", () => {
    const inventory = loadInventory();
    expect(inventory.missingCommands).toEqual([]);
    expect(inventory.missingApiEntries).toEqual([]);
    expect(inventory.sourceCommands).toContain("nexusctl usage");
    expect(inventory.documentedCommands).toContain("nexusctl usage");
  });
});
