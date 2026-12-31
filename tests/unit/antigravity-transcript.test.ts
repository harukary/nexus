import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  antigravityTranscriptPath, markTranscript, readTranscript, readTranscriptSince, totalTranscriptTokens
} from "../../src/backends/antigravity/transcript.js";
import { backfillAntigravityUsage } from "../../src/backends/antigravity/usage-backfill.js";
import type { SqliteStore } from "../../src/storage/sqlite.js";
import { createTestStore } from "../helpers/createTestStore.js";

const dirs: string[] = [];
const stores: SqliteStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function brain(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-brain-"));
  dirs.push(dir);
  return dir;
}

const line = (step: number, at: string, type: string, tokens?: [number, number, number]) => JSON.stringify({
  step_index: step, type, created_at: at, content: "SECRET-BODY",
  ...(tokens ? { model: "gemini-helium-high", thinking: "SECRET-THOUGHT",
    input_tokens: tokens[0], cache_read_tokens: tokens[1], output_tokens: tokens[2] } : {})
}) + "\n";

function write(dir: string, session: string, content: string): string {
  const file = antigravityTranscriptPath(dir, session)!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, content);
  return file;
}

describe("Antigravity transcript", () => {
  it("reads appended complete lines only and returns no text", () => {
    const dir = brain();
    const file = write(dir, "s1", line(0, "2026-01-01T00:00:00Z", "USER_INPUT") +
      line(1, "2026-01-01T00:00:01Z", "PLANNER_RESPONSE", [10, 0, 1]));
    const mark = markTranscript(file);
    const large = JSON.stringify({ step_index: 2, type: "GENERIC", created_at: "2026-01-01T00:01:00Z",
      content: "x".repeat(3 * 1024 * 1024) }) + "\n";
    const rewritten = line(3, "2026-01-01T00:01:01Z", "PLANNER_RESPONSE", [20, 30, 4]);
    fs.appendFileSync(file, large + "not json\n" + rewritten + rewritten + '{"step_index":4,"type":"PLANNER_');

    const steps = readTranscriptSince(file, mark);
    expect(steps.map((step) => step.stepIndex)).toEqual([2, 3]);
    const totals = totalTranscriptTokens(steps);
    expect(totals).toEqual({ inputTokens: 20, cacheReadTokens: 30, outputTokens: 4, llmCalls: 1, model: "gemini-helium" });
    expect(JSON.stringify([readTranscript(file), totals])).not.toContain("SECRET");
  });

  it("rejects unsafe session ids and tolerates a missing transcript", () => {
    expect(antigravityTranscriptPath("/brain", "../x")).toBeNull();
    expect(readTranscript(path.join(brain(), "none.jsonl"))).toBeNull();
  });
});

describe("Antigravity context-only backfill", () => {
  function setup() {
    const store = createTestStore();
    stores.push(store);
    const db = (store as unknown as { db: DatabaseSync }).db;
    const turn = (session: string, turnId: string, startedAt: string, endedAt: string) => {
      store.addAntigravityBackendEvent({
        workspaceId: "default", conversationId: `conv-${session}`, threadId: session, turnId,
        eventType: "backend.antigravity.usage_update", payloadJson: JSON.stringify({ used: 5, size: 100 })
      });
      db.prepare("UPDATE usage_turn_ledger SET started_at = ?, updated_at = ? WHERE turn_id = ?")
        .run(startedAt, endedAt, turnId);
      db.prepare("DELETE FROM antigravity_backend_events WHERE turn_id = ?").run(turnId);
    };
    const rows = () => db.prepare(
      `SELECT turn_id, token_metrics_kind AS kind, uncached_input_tokens AS input, cache_read_tokens AS cached,
              cache_write_other_tokens AS written, output_tokens AS output, model
       FROM usage_turn_ledger ORDER BY turn_id`
    ).all();
    return { store, turn, rows };
  }

  it("assigns each prompt to its turn, skips direct CLI prompts, and is idempotent", async () => {
    const { store, turn, rows } = setup();
    turn("s1", "a", "2026-01-01T00:00:05.000Z", "2026-01-01T00:00:20.000Z");
    turn("s1", "b", "2026-01-01T01:00:04.000Z", "2026-01-01T01:00:04.500Z");
    turn("gone", "c", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z");
    const dir = brain();
    write(dir, "s1", [
      // Turn a, including a steering prompt.
      line(0, "2026-01-01T00:00:00Z", "USER_INPUT"),
      line(1, "2026-01-01T00:00:00Z", "PLANNER_RESPONSE", [100, 0, 10]),
      line(2, "2026-01-01T00:00:10Z", "USER_INPUT"),
      line(3, "2026-01-01T00:00:12Z", "PLANNER_RESPONSE", [5, 100, 2]),
      // Direct CLI use between the two Nexus turns.
      line(4, "2026-01-01T00:30:00Z", "USER_INPUT"),
      line(5, "2026-01-01T00:30:01Z", "PLANNER_RESPONSE", [9999, 9999, 9999]),
      // Turn b was recorded only after its single reply.
      line(6, "2026-01-01T01:00:00Z", "USER_INPUT"),
      line(7, "2026-01-01T01:00:00Z", "PLANNER_RESPONSE", [7, 8, 9])
    ].join(""));

    expect(await backfillAntigravityUsage(store.usageAnalytics, dir, () => true)).toEqual({ sessions: 0, turns: 0 });
    expect(await backfillAntigravityUsage(store.usageAnalytics, dir)).toEqual({ sessions: 1, turns: 2 });
    const expected = [
      { turn_id: "a", kind: "exact", input: 105, cached: 100, written: 0, output: 12, model: "gemini-helium" },
      { turn_id: "b", kind: "exact", input: 7, cached: 8, written: 0, output: 9, model: "gemini-helium" },
      { turn_id: "c", kind: "context_only", input: null, cached: null, written: null, output: null, model: null }
    ];
    expect(rows()).toEqual(expected);
    expect(await backfillAntigravityUsage(store.usageAnalytics, dir)).toEqual({ sessions: 0, turns: 0 });
    expect(rows()).toEqual(expected);
    expect(store.getUsageAnalyticsSummary({ range: "all" }).totals).toMatchObject({
      exactTokenTurns: 2, contextOnlyTurns: 1, unpricedModelTurns: 2, estimatedUsd: null
    });
  });

  it("restores two rapid replies in input order when the later reply shifted onto its neighbor", async () => {
    const { store, turn, rows } = setup();
    turn("fast", "a", "2026-01-01T00:00:05Z", "2026-01-01T00:00:06Z");
    turn("fast", "b", "2026-01-01T00:00:12Z", "2026-01-01T00:00:12Z");
    store.usageAnalytics.applyAntigravityTokenUsage("default", "fast", "a", {
      inputTokens: 40, cacheReadTokens: 50, outputTokens: 6, model: "gemini-helium"
    });
    const dir = brain();
    write(dir, "fast", [
      line(0, "2026-01-01T00:00:00Z", "USER_INPUT"),
      line(1, "2026-01-01T00:00:02Z", "PLANNER_RESPONSE", [10, 20, 3]),
      line(2, "2026-01-01T00:00:06Z", "USER_INPUT"),
      line(3, "2026-01-01T00:00:08Z", "PLANNER_RESPONSE", [40, 50, 6])
    ].join(""));
    expect(await backfillAntigravityUsage(store.usageAnalytics, dir)).toEqual({ sessions: 1, turns: 1 });
    expect(rows()).toMatchObject([{ input: 10, cached: 20, output: 3 }, { input: 40, cached: 50, output: 6 }]);
    expect(await backfillAntigravityUsage(store.usageAnalytics, dir)).toEqual({ sessions: 0, turns: 0 });
  });

  it("records live token events idempotently and keeps them across later snapshots", () => {
    const { store, rows } = setup();
    const add = (eventType: string, payload: object) => store.addAntigravityBackendEvent({
      workspaceId: "default", conversationId: "conv", threadId: "s", turnId: "t",
      eventType, payloadJson: JSON.stringify(payload)
    });
    const usage = { inputTokens: 3, cacheReadTokens: 4, outputTokens: 5, model: "gemini-helium" };
    add("backend.antigravity.token_usage", usage);
    add("backend.antigravity.token_usage", usage);
    add("backend.antigravity.usage_update", { used: 50, size: 100 });
    expect(rows()).toEqual([
      { turn_id: "t", kind: "exact", input: 3, cached: 4, written: 0, output: 5, model: "gemini-helium" }
    ]);
  });

  it("splits prompts resumed without USER_INPUT and avoids trailing tolerance bleed", async () => {
    const { store, turn, rows } = setup();
    // Case 1: trailing tolerance bleed between back-to-back turns (prev ended 1.87s before next prompt).
    turn("bleed", "t1", "2026-12-28T13:34:21.465Z", "2026-12-28T13:34:37.127Z");
    turn("bleed", "t2", "2026-12-28T13:34:45.000Z", "2026-12-28T13:34:46.344Z");
    // Case 2: turn resumed without USER_INPUT after a gap.
    turn("split", "u1", "2026-12-28T05:59:11.000Z", "2026-12-28T05:59:27.000Z");
    turn("split", "u2", "2026-12-28T06:01:59.000Z", "2026-12-28T06:02:56.000Z");
    // Case 3: double-count guard when an adjacent exact row already absorbed the missed turn's tokens.
    turn("guard", "g1", "2026-12-28T07:28:32.000Z", "2026-12-28T07:29:20.000Z");
    turn("guard", "g2", "2026-12-28T08:07:15.000Z", "2026-12-28T08:08:30.000Z");
    store.usageAnalytics.applyAntigravityTokenUsage("default", "guard", "g1", {
      inputTokens: 110, cacheReadTokens: 220, outputTokens: 33, model: "gemini-4-neon"
    });

    const dir = brain();
    write(dir, "bleed", [
      line(0, "2026-12-28T13:34:14Z", "USER_INPUT"),
      line(1, "2026-12-28T13:34:22Z", "PLANNER_RESPONSE", [10, 20, 3]),
      line(2, "2026-12-28T13:34:39Z", "USER_INPUT"),
      line(3, "2026-12-28T13:34:39Z", "PLANNER_RESPONSE", [40, 50, 6])
    ].join(""));
    write(dir, "split", [
      line(0, "2026-12-28T05:59:03Z", "USER_INPUT"),
      line(1, "2026-12-28T05:59:26Z", "PLANNER_RESPONSE", [100, 10, 5]),
      line(2, "2026-12-28T06:01:48Z", "PLANNER_RESPONSE", [200, 20, 15]),
      line(3, "2026-12-28T06:02:09Z", "PLANNER_RESPONSE", [300, 30, 25])
    ].join(""));
    write(dir, "guard", [
      line(0, "2026-12-28T07:28:22Z", "USER_INPUT"),
      line(1, "2026-12-28T07:28:32Z", "PLANNER_RESPONSE", [100, 200, 30]),
      line(2, "2026-12-28T08:07:15Z", "PLANNER_RESPONSE", [10, 20, 3])
    ].join(""));

    expect(await backfillAntigravityUsage(store.usageAnalytics, dir)).toEqual({ sessions: 3, turns: 5 });
    expect(rows()).toEqual([
      { turn_id: "g1", kind: "exact", input: 100, cached: 200, written: 0, output: 30, model: "gemini-4-neon" },
      { turn_id: "g2", kind: "exact", input: 10, cached: 20, written: 0, output: 3, model: "gemini-helium" },
      { turn_id: "t1", kind: "exact", input: 10, cached: 20, written: 0, output: 3, model: "gemini-helium" },
      { turn_id: "t2", kind: "exact", input: 40, cached: 50, written: 0, output: 6, model: "gemini-helium" },
      { turn_id: "u1", kind: "exact", input: 100, cached: 10, written: 0, output: 5, model: "gemini-helium" },
      { turn_id: "u2", kind: "exact", input: 500, cached: 50, written: 0, output: 40, model: "gemini-helium" }
    ]);
  });
});

describe("placeholder models", () => {
  it("never replace a real model and are not reported as unpriced", () => {
    const store = createTestStore();
    stores.push(store);
    const db = (store as unknown as { db: DatabaseSync }).db;
    const add = (turnId: string, eventType: string, payload: object) => store.addClaudeBackendEvent({
      workspaceId: "default", conversationId: "conv", threadId: "s", turnId, eventType,
      payloadJson: JSON.stringify(payload)
    });
    const usage = { usage: { input_tokens: 1_000_000, output_tokens: 0 } };
    add("t1", "backend.claude.assistant_usage", { model: "claude-sonnet-5-6", ...usage });
    add("t1", "backend.claude.assistant_usage", { model: "<synthetic>", ...usage });
    add("t1", "backend.claude.usage", usage);
    add("t2", "backend.claude.usage", usage);
    db.prepare("UPDATE usage_turn_ledger SET model = '<synthetic>'").run();

    expect(store.getUsageAnalyticsSummary({ range: "all" }).totals.unpricedModels).toEqual([]);
    expect(store.usageAnalytics.repairPlaceholderModels()).toBe(2);
    expect(db.prepare("SELECT model FROM usage_turn_ledger ORDER BY turn_id").all())
      .toEqual([{ model: "claude-sonnet-5-6" }, { model: null }]);
    expect(store.getUsageAnalyticsSummary({ range: "all" }).totals).toMatchObject({ pricedTurns: 1, estimatedUsd: 2 });
  });
});
