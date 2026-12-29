import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestStore } from "../helpers/createTestStore.js";

const script = new URL("../../scripts/analysis/automation-outcomes.mjs", import.meta.url);
const privateText = "SENSITIVE_FIXTURE_TEXT";

describe("offline automation outcomes CLI", () => {
  let dir: string;
  let snapshot: string;
  let annotations: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nexus-outcomes-"));
    snapshot = join(dir, "fixture.sqlite");
    annotations = join(dir, "annotations.json");
    writeFileSync(annotations, JSON.stringify([
      { runId: "completed", outcome: "changed", artifactProduced: true, independentWork: true, needsHistory: false },
      { runId: "waiting", manualOverrideRequested: true, needsHistory: true },
      { runId: "uncertain", manualOverrideRequested: false },
      { runId: "bot-one", outcome: "intentional_silence" },
      { runId: "other-project", outcome: "action" }
    ]));
    const store = createTestStore();
    try {
      const db = (store as unknown as {db: DatabaseSync}).db;
      db.exec(`
        INSERT INTO conversations (workspace_id, conversation_id, title, bot_id, bot_role) VALUES
          ('w','thread','${privateText}',NULL,NULL), ('w','home','${privateText}','private-bot','home');
        INSERT INTO bots (id, workspace_id, slug, name, status, home_conversation_id)
          VALUES ('private-bot','w','private-slug','${privateText}','active','home');
        INSERT INTO cron_runs (id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,
          started_at_ms,finished_at_ms,state,request_key,project_id,action_kind,conversation_id,
          generation,backend_kind,backend_session_id,turn_id,task_id,definition_revision,definition_json)
        VALUES
          ('completed','w','check','${privateText}','scheduled','conversation',100,120,140,'accepted',
            'request-1','p','agent','thread',0,'codex','private-session','t1',NULL,'revision','{"prompt":"${privateText}"}'),
          ('waiting','w','check','${privateText}','scheduled','conversation',200,220,240,'accepted',
            'request-2','p','agent','thread',0,'codex','private-session','missing',NULL,'revision',NULL),
          ('skipped','w','check','${privateText}','scheduled','conversation',300,300,310,'skipped',
            'request-3','p','agent',NULL,NULL,NULL,NULL,NULL,NULL,'revision',NULL),
          ('command','w','command','${privateText}','manual','dedicated',NULL,400,420,'accepted',
            'command-request','p','command',NULL,NULL,NULL,NULL,NULL,'private-task','rev2',NULL),
          ('uncertain','w','check','${privateText}','manual','conversation',450,450,460,'uncertain',
            'request-4','p','agent',NULL,NULL,NULL,NULL,NULL,NULL,'revision',NULL),
          ('bot-one','w','bot-job','${privateText}','manual','bot',NULL,500,520,'accepted',
            'bot-request-1',NULL,'agent',NULL,NULL,NULL,NULL,NULL,NULL,'revision',NULL),
          ('bot-two','w','bot-job','${privateText}','manual','bot',NULL,600,620,'accepted',
            'bot-request-2','bot-project','agent',NULL,NULL,NULL,NULL,NULL,NULL,'revision',NULL),
          ('bot-named-thread','w','private-job','${privateText}','manual','conversation',NULL,650,680,'accepted',
            'private-thread-request','p','agent','home',0,'codex','private-home-session','t2',NULL,'revision',NULL),
          ('other-project','w','private-job','${privateText}','manual','bot',NULL,700,710,'accepted',
            'other-request','hidden','agent',NULL,NULL,NULL,NULL,NULL,NULL,'revision',NULL),
          ('other-workspace','another-w','private-job','${privateText}','manual','conversation',NULL,750,760,'accepted',
            'another-request','p','agent',NULL,NULL,NULL,NULL,NULL,NULL,'revision',NULL);
        INSERT INTO conversation_turns (workspace_id, conversation_id, generation, backend_kind, backend_session_id,
          turn_id,status,started_at,updated_at,requested_model,requested_effort,metadata_json)
        VALUES ('w','thread',0,'codex','private-session','t1','completed','2026-01-01T00:00:00Z',
          '2026-01-01T00:00:01Z','gpt-5','high','{"contextModel":"gpt-5-mini","effort":"high"}'),
          ('w','home',0,'codex','private-home-session','t2','completed','2026-01-01T00:00:02Z',
          '2026-01-01T00:00:03Z','${privateText}','high',NULL);
        INSERT INTO conversation_send_requests (workspace_id,conversation_id,actor_id,request_id,request_hash,status,
          backend_kind,backend_session_id,turn_id,mode,created_at,input_text)
        VALUES ('w','thread','legacy:cron','request-1','private-hash','accepted','codex','private-session',
          't1','start','2026-01-01T00:00:00Z','${privateText}'),
          ('w','home','bot-wake:private-bot','bot-wake:batch','private-hash','accepted','codex','private-home-session',
          't2','start','2026-01-01T00:00:02Z','${privateText}');
        INSERT INTO bot_wakes (id,bot_id,reason,source_key,payload_json,batch_id,batch_prompt,
          state,send_request_id,created_at)
        VALUES ('private-wake-1','private-bot','automation','automation:bot-one','{"secret":"${privateText}"}',
          'batch','${privateText}','accepted','bot-wake:batch','2026-01-01T00:00:01Z'),
          ('private-wake-2','private-bot','automation','automation:bot-two','{"secret":"${privateText}"}',
          'batch','${privateText}','accepted','bot-wake:batch','2026-01-01T00:00:01Z');
        INSERT INTO tasks (id,workspace_id,conversation_id,command_json,command_display,cwd,status,
          log_path,result_path,automation_run_id)
        VALUES ('private-task','w','system:automation:command','[]','${privateText}','/private','failed',
          '/private/log','/private/result','command');
        INSERT INTO usage_turn_ledger (workspace_id,backend_kind,backend_session_id,turn_id,conversation_id,
          project_id,bot_id,bot_role,model,reasoning_effort,started_at,updated_at,token_metrics_kind,
          uncached_input_tokens,output_tokens)
        VALUES ('w','codex','private-session','t1','thread','p',NULL,NULL,'gpt-5-mini','high',
          '2026-01-01T00:00:00Z','2026-01-01T00:00:01Z','exact',100,20),
          ('w','codex','private-home-session','t2','home',NULL,'private-bot','home','gpt-5-mini','high',
          '2026-01-01T00:00:02Z','2026-01-01T00:00:03Z','exact',300,40);
      `);
      db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`);
    } finally {
      store.close();
    }
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function analyze(...args: string[]) {
    const before = readFileSync(snapshot);
    const output = execFileSync(process.execPath, ["--import", "tsx", script.pathname, "--snapshot", snapshot, "--workspace", "w",
      "--project", "p", "--annotations", annotations, ...args], { encoding: "utf8" });
    expect(readFileSync(snapshot).equals(before)).toBe(true);
    expect(existsSync(snapshot + "-wal")).toBe(false);
    expect(existsSync(snapshot + "-shm")).toBe(false);
    for (const value of [privateText, "private-bot", "private-session", "private-home-session",
      "private-task", "private-hash", "private-wake-", "bot-wake:batch", "other-project", "other-workspace", "bot-named-thread"]) {
      expect(output).not.toContain(value);
    }
    return JSON.parse(output);
  }

  it("distinguishes run states, annotations, comparable repeats, profiles and direct usage", () => {
    const report = analyze();
    expect(report.runs.map((run: { status: string }) => run.status)).toEqual(
      ["completed", "accepted", "no_action", "failed", "unknown"]);
    expect(report.runs[0]).toMatchObject({
      outcome: "changed", delayMs: { start: 20, scheduler: 20, execution: 1000 },
      executionProfile: { requestedModel: "gpt-5", requestedEffort: "high", observedModel: "gpt-5-mini", observedEffort: null },
      delegation: { assessment: "independent_candidate", artifactProduced: true }
    });
    expect(report.runs[1]).toMatchObject({ link: "missing_native", outcome: null, previousComparableRunId: "completed",
      delegation: { assessment: "history_required" } });
    expect(report.manualOverrideDemand).toEqual({ eligibleRuns: 1, annotatedRuns: 1, explicitRequests: 0, manualRuns: 2 });
    expect(report.usage).toMatchObject({ actualBillingUsd: null, pricedGroups: 1,
      groups: [{ attribution: "direct", tokens: { uncachedInputTokens: 100 } }] });
    expect(report.usage.apiEquivalentUsd).toBeGreaterThan(0);
    const scoped = analyze("--from","1970-01-01T00:00:00.120Z","--to","1970-01-01T00:00:00.300Z");
    expect(scoped.cohorts).toMatchObject([{ runIds:["completed","waiting"], runs:2, accepted:2,
      completed:1, annotated:1, outcomes:{changed:1}, directGroups:1, pricedDirectGroups:1 }]);
    expect(analyze("--project", "@unassigned", "--project", "bot-project", "--bot-run", "bot-*").runs).toHaveLength(5);
  });

  it("withholds partially authorized shared usage and counts a fully authorized Home turn once", () => {
    const partial = analyze("--project", "@unassigned", "--bot-run", "bot-one", "--bot-run", "bot-two");
    expect(partial.runs.at(-1)).toMatchObject({ runId: "bot-one", status: "completed",
      wakeState: "accepted", outcome: "intentional_silence", delayMs: { wakeToSend: 1000 } });
    expect(partial.usage.groups[1]).toMatchObject({ runIds: ["bot-one"], attribution: "shared",
      coverage: "partial", metrics: "withheld", apiEquivalentUsd: null });
    expect(partial.usage.groups[1]).not.toHaveProperty("tokens");
    expect(partial.usage.pricedGroups).toBe(1);

    const full = analyze("--project", "@unassigned", "--project", "bot-project", "--bot-run", "bot-one", "--bot-run", "bot-two");
    expect(full.runs.at(-1).outcome).toBeNull();
    expect(full.runs.at(-1).usageGroup).toBe(full.runs.at(-2).usageGroup);
    expect(full.usage.groups).toHaveLength(2);
    expect(full.usage.groups[1]).toMatchObject({ runIds: ["bot-one", "bot-two"], attribution: "shared",
      coverage: "within_snapshot", tokens: { uncachedInputTokens: 300 } });
    expect(full.usage.pricedGroups).toBe(2);
    expect(full.cohorts.filter((c:{sharedGroups:number[]})=>c.sharedGroups.length))
      .toMatchObject([{sharedGroups:[2],directApiEquivalentUsd:null},{sharedGroups:[2],directApiEquivalentUsd:null}]);
    expect(full.usage.apiEquivalentUsd).toBeCloseTo(full.usage.groups[0].apiEquivalentUsd + full.usage.groups[1].apiEquivalentUsd);
  });

  it("requires explicit scope and refuses a fixture with a live WAL", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", script.pathname, "--snapshot", snapshot, ...args],
      { encoding: "utf8" });
    expect(run().status).toBe(1);
    const writer = new DatabaseSync(snapshot);
    try {
      writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE synthetic_write (value INTEGER)");
      expect(existsSync(snapshot + "-wal")).toBe(true);
      expect(run("--workspace", "w", "--project", "p").status).toBe(1);
    } finally {
      writer.close();
    }
  });
});
