import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { estimateTurnApiCost, roundUsd, USAGE_PRICING_VERSION } from "../../src/storage/usage-pricing.ts";

const tokenFields = {
  uncachedInputTokens: "uncached_input_tokens",
  cacheReadTokens: "cache_read_tokens",
  cacheWrite5mTokens: "cache_write_5m_tokens",
  cacheWrite1hTokens: "cache_write_1h_tokens",
  cacheWriteOtherTokens: "cache_write_other_tokens",
  outputTokens: "output_tokens",
  reasoningTokens: "reasoning_tokens"
};
const scope = (column) =>
  `COALESCE(${column}, '@unassigned') IN (SELECT value FROM json_each(:projects))`;

function openSnapshot(path) {
  const info = lstatSync(path);
  const resolved = realpathSync(path);
  if (!info.isFile() || info.nlink !== 1 || basename(resolved) === "nexus.sqlite3" ||
      ["-wal", "-shm", "-journal"].some(suffix => existsSync(resolved + suffix))) {
    throw new Error("Use a standalone offline SQLite snapshot or fixture.");
  }
  const url = pathToFileURL(resolved);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url.href, { readOnly: true });
}

function readAnnotations(path) {
  const annotations = new Map();
  if (!path) return annotations;
  const data = JSON.parse(readFileSync(path, "utf8"));
  const outcomes = [null, "changed", "action", "decision", "intentional_silence"];
  const flags = ["manualOverrideRequested", "independentWork", "artifactProduced", "needsHistory"];
  if (!Array.isArray(data)) throw new Error("Invalid annotations.");
  for (const { runId, outcome = null, ...values } of data) {
    if (typeof runId !== "string" || !runId || annotations.has(runId) || !outcomes.includes(outcome) ||
        Object.entries(values).some(([key, value]) => !flags.includes(key) || typeof value !== "boolean")) {
      throw new Error("Invalid annotations.");
    }
    annotations.set(runId, { outcome, ...values });
  }
  return annotations;
}

function readRuns(db, workspace, projects, botRuns, start, end) {
  // Privacy checks also cover Thread-targeted runs whose destination is Bot-owned.
  return db.prepare(`
    SELECT r.id, r.job_id, r.mode, r.target_kind, r.action_kind, r.definition_revision,
           r.state, r.scheduled_for_ms, r.queued_at_ms, r.started_at_ms, r.finished_at_ms,
           r.conversation_id, r.request_key, r.generation, r.backend_kind, r.backend_session_id,
           r.turn_id, r.task_id, r.project_id, r.decision_status
    FROM cron_runs r
    WHERE r.workspace_id = :workspace AND ${scope("r.project_id")}
      AND (:start IS NULL OR r.started_at_ms >= :start)
      AND (:end IS NULL OR r.started_at_ms < :end)
      AND ((r.target_kind = 'bot' AND r.id IN (SELECT value FROM json_each(:botRuns)))
        OR (r.target_kind <> 'bot' AND NOT EXISTS (
          SELECT 1 FROM conversations c WHERE c.workspace_id = r.workspace_id
            AND c.conversation_id = r.conversation_id AND (c.bot_id IS NOT NULL OR c.bot_role IS NOT NULL)
        ) AND NOT EXISTS (
          SELECT 1 FROM usage_turn_ledger l WHERE l.workspace_id = r.workspace_id
            AND l.backend_kind = r.backend_kind AND l.backend_session_id = r.backend_session_id
            AND l.turn_id = r.turn_id AND (l.bot_id IS NOT NULL OR l.bot_role IS NOT NULL)
        )))
    ORDER BY r.started_at_ms, r.seq
  `).all({ workspace, projects, botRuns, start, end });
}

function nativeReaders(db, workspace, projects) {
  const wake = db.prepare(`
    SELECT w.id, w.bot_id, w.batch_id, w.state, w.created_at, w.send_request_id
    FROM bot_wakes w JOIN bots b ON b.id = w.bot_id AND b.workspace_id = ?
    WHERE w.source_key = ?
  `);
  const botReceipt = db.prepare(`
    SELECT q.conversation_id, q.generation, q.backend_kind, q.backend_session_id, q.turn_id,
           q.status, q.mode, q.created_at
    FROM conversation_send_requests q JOIN conversations c USING (workspace_id, conversation_id)
    WHERE q.workspace_id = ? AND q.actor_id = 'bot-wake:' || ? AND q.request_id = ?
      AND c.bot_id = ? AND c.bot_role = 'home'
  `);
  const directReceipt = db.prepare(`
    SELECT conversation_id, generation, backend_kind, backend_session_id, turn_id, status, mode, created_at
    FROM conversation_send_requests
    WHERE workspace_id = ? AND conversation_id = ? AND actor_id = 'legacy:cron' AND request_id = ?
  `);
  const turn = db.prepare(`
    SELECT status, started_at, updated_at, requested_model, requested_effort,
           json_extract(metadata_json, '$.contextModel') AS observed_model,
           CASE WHEN json_type(metadata_json, '$.stepMessageId') = 'text'
             THEN json_extract(metadata_json, '$.effort') END AS observed_effort
    FROM conversation_turns
    WHERE workspace_id = ? AND conversation_id = ? AND generation = ?
      AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?
  `);
  const task = db.prepare(`
    SELECT status, started_at, finished_at FROM tasks
    WHERE workspace_id = ? AND id = ? AND automation_run_id = ?
  `);
  const ledger = db.prepare(`
    SELECT token_metrics_kind, model, reasoning_effort, peak_context_used,
           ${Object.values(tokenFields).join(", ")},
           ${db.prepare("PRAGMA table_info(usage_turn_ledger)").all().some(c => c.name === "usage_uncertain")
             ? "usage_uncertain" : "NULL AS usage_uncertain"}
    FROM usage_turn_ledger l
    WHERE workspace_id = :workspace AND backend_kind = :backend AND backend_session_id = :session
      AND turn_id = :turn AND conversation_id = :conversation
      AND ${scope("l.project_id")}
      AND (:bot = l.bot_id AND l.bot_role = 'home'
        OR :bot IS NULL AND l.bot_id IS NULL AND l.bot_role IS NULL)
  `);
  const receiptCount = db.prepare(`
    SELECT COUNT(*) AS count FROM conversation_send_requests
    WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?
      AND status <> 'rejected'
  `);
  const directOwners = db.prepare(`
    SELECT COUNT(*) AS count FROM cron_runs
    WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?
  `);
  const wakeCount = db.prepare(`
    SELECT COUNT(*) AS count FROM bot_wakes w
    WHERE w.bot_id = :bot AND (
      w.batch_id IN (
        SELECT own.batch_id FROM bot_wakes own WHERE own.bot_id = :bot AND own.send_request_id IN (
          SELECT q.request_id FROM conversation_send_requests q WHERE q.workspace_id = :workspace
            AND q.actor_id = 'bot-wake:' || :bot AND q.conversation_id = :conversation
            AND q.backend_kind = :backend AND q.backend_session_id = :session AND q.turn_id = :turn
        )
      ) OR w.send_request_id IN (
        SELECT q.request_id FROM conversation_send_requests q WHERE q.workspace_id = :workspace
          AND q.actor_id = 'bot-wake:' || :bot AND q.conversation_id = :conversation
          AND q.backend_kind = :backend AND q.backend_session_id = :session AND q.turn_id = :turn
      )
    )
  `);

  return {
    delivery(run) {
      const isBot = run.target_kind === "bot";
      // Read only exact authorized wake rows. Ambiguous links fail closed.
      const wakes = isBot ? wake.all(workspace, "automation:" + run.id) : [];
      const w = wakes.length === 1 ? wakes[0] : null;
      const receipts = isBot
        ? (w?.send_request_id ? botReceipt.all(workspace, w.bot_id, w.send_request_id, w.bot_id) : [])
        : (run.conversation_id && run.action_kind === "agent"
          ? directReceipt.all(workspace, run.conversation_id, run.request_key) : []);
      const receipt = receipts.length === 1 ? receipts[0] : null;
      const locator = receipt ?? (isBot ? null : run);
      const native = locator?.turn_id && locator.backend_kind && locator.backend_session_id &&
        locator.conversation_id && locator.generation !== null
        ? [locator.backend_kind, locator.backend_session_id, locator.turn_id, locator.conversation_id, locator.generation]
        : null;
      const conflict = !isBot && receipt && run.turn_id &&
        ["backend_kind", "backend_session_id", "turn_id", "generation"].some(key => run[key] !== receipt[key]);
      const linkedTurn = native && !conflict && (!receipt || receipt.status === "accepted")
        ? turn.get(workspace, native[3], native[4], ...native.slice(0, 3)) : null;
      const linkedTask = !isBot && run.action_kind === "command" && run.task_id
        ? task.get(workspace, run.task_id, run.id) : null;
      return { w, receipt, native: linkedTurn ? native : null, turn: linkedTurn, task: linkedTask,
        ambiguous: wakes.length > 1 || receipts.length > 1 || Boolean(conflict) };
    },
    usage(groups) {
      return [...groups.values()].map((items, index) => {
        const [{ run, delivery }] = items;
        const [backend, session, turnId, conversation] = delivery.native;
        const bot = delivery.w?.bot_id ?? null;
        const args = { bot, workspace, backend, session, turn: turnId, conversation };
        const sends = receiptCount.get(workspace, backend, session, turnId).count;
        const covered = new Set(items.map(item => item.delivery.w?.id ?? item.run.id)).size;
        const coveredSends = new Set(items.filter(item => item.delivery.receipt)
          .map(item => item.delivery.w?.send_request_id ?? item.run.request_key)).size;
        const owners = bot ? wakeCount.get(args).count : directOwners.get(workspace, backend, session, turnId).count;
        const mixed = items.some(item => (item.delivery.w?.bot_id ?? null) !== bot);
        const shared = owners > 1 || sends > 1 || items.length > 1 || delivery.receipt?.mode === "steer";
        const partial = mixed || owners > covered || sends > coveredSends || delivery.receipt?.mode === "steer";
        const group = { id: index + 1, runIds: items.map(item => item.run.id),
          attribution: shared ? "shared" : "direct", coverage: partial ? "partial" : "within_snapshot" };
        for (const item of items) item.report.usageGroup = group.id;
        if (partial) return { ...group, metrics: "withheld", apiEquivalentUsd: null };

        const row = ledger.get({ ...args, projects });
        const tokens = row?.token_metrics_kind === "exact"
          ? Object.fromEntries(Object.entries(tokenFields).map(([key, column]) => [key, row[column]])) : null;
        const estimate = tokens && !row.usage_uncertain && !(backend === "claude" && row.usage_uncertain == null) && tokens.uncachedInputTokens !== null && tokens.outputTokens !== null
          ? estimateTurnApiCost({ ...Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, value ?? 0])),
            backend, model: row.model, peakPromptTokens: row.peak_context_used }) : null;
        return { ...group, metrics: row?.token_metrics_kind ?? "missing", tokens,
          peakContextTokens: row?.peak_context_used ?? null, uncertain: row?.usage_uncertain == null ? null : Boolean(row.usage_uncertain),
          apiEquivalentUsd: estimate?.totalUsd ?? null };
      });
    }
  };
}

function unixMs(value) {
  if (!value) return null;
  const timestamp = Date.parse(value.includes("T") ? value : value.replace(" ", "T") + "Z");
  return Number.isFinite(timestamp) ? timestamp : null;
}

function elapsed(start, end) {
  return start != null && end != null && end >= start ? end - start : null;
}

function reportRun(run, delivery, annotation) {
  const { w, receipt, turn, task, ambiguous } = delivery;
  const isBot = run.target_kind === "bot";
  const completion = task?.status ?? turn?.status ?? null;
  const accepted = receipt?.status === "accepted" || (isBot ? w?.state === "accepted" : run.state === "accepted");
  let status = accepted ? "accepted" : "unknown";
  if (completion === "completed" || completion === "succeeded") status = "completed";
  else if (completion === "failed" || receipt?.status === "rejected" || run.state === "failed" ||
    run.decision_status === "error") status = "failed";
  else if (run.state === "skipped" || w?.state === "cancelled") status = "no_action";
  else if (ambiguous || completion === "unknown" || completion === "interrupted" ||
    receipt?.status === "uncertain" || w?.state === "uncertain") status = "unknown";

  const completedAt = task?.finished_at ?? (["completed", "failed", "interrupted"].includes(turn?.status) ? turn.updated_at : null);
  const { independentWork = null, artifactProduced = null, needsHistory = null } = annotation ?? {};
  return {
    runId: run.id, mode: run.mode, targetKind: run.target_kind, actionKind: run.action_kind,
    schedulerState: run.state, wakeState: w?.state ?? null, receiptState: receipt?.status ?? null,
    nativeState: completion, status, outcome: annotation?.outcome ?? null,
    link: ambiguous ? "ambiguous" : completion ? "linked" : accepted || run.state === "accepted"
      ? "missing_native" : isBot && w ? "wake_only" : "unlinked",
    delayMs: {
      start: elapsed(run.scheduled_for_ms ?? run.queued_at_ms, run.started_at_ms),
      scheduler: elapsed(run.started_at_ms, run.finished_at_ms),
      wakeToSend: elapsed(unixMs(w?.created_at), unixMs(receipt?.created_at)),
      execution: elapsed(unixMs(task?.started_at ?? turn?.started_at), unixMs(completedAt))
    },
    executionProfile: {
      requestedModel: isBot ? null : turn?.requested_model ?? null,
      requestedEffort: isBot ? null : turn?.requested_effort ?? null,
      observedModel: isBot ? null : turn?.observed_model ?? null,
      observedEffort: isBot ? null : turn?.observed_effort ?? null
    },
    manualOverrideRequested: annotation?.manualOverrideRequested ?? null,
    delegation: {
      independentWork, artifactProduced, needsHistory,
      assessment: needsHistory === true ? "history_required"
        : independentWork === true && needsHistory === false ? "independent_candidate"
          : independentWork === false ? "dependent_work" : "unknown"
    },
    previousComparableRunId: null,
    usageGroup: null
  };
}

function instant(value) {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !/(Z|[+-]\d\d:\d\d)$/.test(value)) throw new Error("Expected an ISO instant");
  return ms;
}

function summarizeCohort(records, usage) {
  const direct = records.flatMap(report => {
    const group = report.usageGroup && usage[report.usageGroup - 1];
    return group?.attribution === "direct" ? [group] : [];
  });
  const priced = direct.filter(group => group.apiEquivalentUsd !== null);
  const count = (key, value) => records.filter(record => record[key] === value).length;
  return {
    runIds: records.map(run => run.runId), runs: records.length,
    accepted: count("schedulerState", "accepted"), completed: count("status", "completed"),
    failed: count("status", "failed"), unknown: count("status", "unknown"),
    annotated: records.length - count("outcome", null),
    outcomes: Object.fromEntries(["changed", "action", "decision", "intentional_silence"]
      .map(outcome => [outcome, count("outcome", outcome)])),
    directGroups: direct.length, pricedDirectGroups: priced.length,
    directApiEquivalentUsd: priced.length ? roundUsd(priced.reduce((sum, group) => sum + group.apiEquivalentUsd, 0)) : null,
    sharedGroups: [...new Set(records.map(run => run.usageGroup)
      .filter(id => id && usage[id - 1].attribution === "shared"))]
  };
}

export function analyzeSnapshot({ snapshot, workspace, project, botRun = [], annotations, from, to }) {
  const start = instant(from), end = instant(to);
  if (start !== null && end !== null && end <= start) throw new Error("Invalid analysis window");
  if (!snapshot || !workspace?.trim() || !project?.length || [...project, ...botRun].some(id => !id.trim())) {
    throw new Error("Provide --snapshot, --workspace and at least one --project.");
  }
  const notes = readAnnotations(annotations);
  const projects = JSON.stringify(project);
  const db = openSnapshot(snapshot);
  try {
    const runs = readRuns(db, workspace, projects, JSON.stringify(botRun), start, end);
    const readers = nativeReaders(db, workspace, projects);
    const groups = new Map();
    const repeats = new Map();
    const reports = runs.map(run => {
      const delivery = readers.delivery(run);
      const report = reportRun(run, delivery, notes.get(run.id));
      if (run.definition_revision) {
        const key = JSON.stringify([run.project_id, run.job_id, run.definition_revision, run.mode, run.target_kind, run.action_kind]);
        const cohort = repeats.get(key) ?? [];
        report.previousComparableRunId = cohort.at(-1)?.runId ?? null;
        cohort.push(report);
        repeats.set(key, cohort);
      }
      if (delivery.native) {
        const key = JSON.stringify(delivery.native.slice(0, 3));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ run, delivery, report });
      }
      return report;
    });
    const usage = readers.usage(groups);
    const priced = usage.filter(group => group.apiEquivalentUsd !== null);
    const eligible = reports.filter(run => run.mode === "manual" && run.targetKind !== "bot" && run.actionKind === "agent");
    return {
      window: { startInclusiveMs: start, endExclusiveMs: end },
      cohorts: [...repeats.values()].map(records => summarizeCohort(records, usage)),
      missingRevision: runs.filter(run => !run.definition_revision).length,
      runs: reports,
      manualOverrideDemand: {
        eligibleRuns: eligible.length,
        annotatedRuns: eligible.filter(run => run.manualOverrideRequested !== null).length,
        explicitRequests: eligible.filter(run => run.manualOverrideRequested === true).length,
        manualRuns: reports.filter(run => run.mode === "manual").length
      },
      usage: { groups: usage, pricedGroups: priced.length, pricingVersion: USAGE_PRICING_VERSION,
        apiEquivalentUsd: priced.length ? roundUsd(priced.reduce((sum, group) => sum + group.apiEquivalentUsd, 0)) : null,
        actualBillingUsd: null }
    };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      from: {type:"string"}, to: {type:"string"},
      snapshot: { type: "string" }, workspace: { type: "string" }, project: { type: "string", multiple: true },
      "bot-run": { type: "string", multiple: true }, annotations: { type: "string" }
    } });
    console.log(JSON.stringify(analyzeSnapshot({ ...values, botRun: values["bot-run"] }), null, 2));
  } catch {
    // SQLite and parser errors can include supplied paths or values.
    console.error("Analysis failed. Check the offline snapshot, current schema, scope flags and annotation format.");
    process.exitCode = 1;
  }
}
