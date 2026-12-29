#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { buildGatewayEnv, CliInputError, loadNexusDotenv, requestJson } from "../lib/cli-common.mjs";

export const VALID_RANGES = ["24h", "7d", "30d", "all"];
export const VALID_BACKENDS = ["codex", "claude", "opencode", "antigravity"];
export const VALID_SORTS = ["weighted", "cost", "cache_write", "cache_read", "context_load", "turns", "recent"];
export const VALID_SCOPES = ["common", "user", "repository", "unlisted"];
export const VALID_MODES = ["auto", "manual", "disabled"];

export const usage = `Usage:
  nexusctl usage summary [--range 24h|7d|30d|all] [--from ISO] [--to ISO] [--backend codex|claude|opencode|antigravity] [--project <id>] [--bot <id>] [--origin <origin>] [--json] [--pretty]
  nexusctl usage bots [--range 24h|7d|30d|all] [--from ISO] [--to ISO] [--backend codex|claude|opencode|antigravity] [--json] [--pretty]
  nexusctl usage threads [--range 24h|7d|30d|all] [--from ISO] [--to ISO] [--backend codex|claude|opencode|antigravity] [--project <id>] [--bot <id>] [--origin <origin>] [--sort weighted|cost|cache_write|cache_read|context_load|turns|recent] [--limit N] [--json] [--pretty]
  nexusctl usage thread <conversation-id> [--range 24h|7d|30d|all] [--from ISO] [--to ISO] [--json] [--pretty]
  nexusctl usage skills [--range 24h|7d|30d|all] [--from ISO] [--to ISO] [--backend codex|claude|opencode|antigravity] [--project <id>] [--scope common|user|repository|unlisted] [--mode auto|manual|disabled] [--unused-only] [--json] [--pretty]

Options:
  --range        Rolling time window (UTC): 24h, 7d (default), 30d, or all
  --from         ISO-8601 start timestamp override
  --to           ISO-8601 end timestamp override
  --backend      Filter by backend: codex, claude, opencode, or antigravity
  --project      Filter by project ID
  --bot          Filter by bot ID
  --origin       Filter by trigger origin (e.g. human, cron, system, task, goal)
  --sort         Thread sort order: weighted, cost (API equivalent), cache_write, cache_read, context_load, turns, recent
  --limit        Max threads to return (1-200)
  --scope        Filter skills by scope: common, user, repository, or unlisted
  --mode         Filter skills by mode: auto, manual, or disabled
  --unused-only  Only show skills with zero reads and explicit invocations
  --json         Emit raw compact JSON from the Host API
  --pretty       Emit pretty-printed raw JSON from the Host API`;

const ALLOWED_FLAGS = {
  summary: ["range", "from", "to", "backend", "project", "bot", "origin", "json", "pretty"],
  bots: ["range", "from", "to", "backend", "json", "pretty"],
  threads: ["range", "from", "to", "backend", "project", "bot", "origin", "sort", "limit", "json", "pretty"],
  thread: ["range", "from", "to", "json", "pretty"],
  skills: ["range", "from", "to", "backend", "project", "scope", "mode", "unused-only", "json", "pretty"]
};

const BOOLEAN_FLAGS = new Set(["json", "pretty", "unused-only"]);

function invalid(message) {
  throw new CliInputError(message);
}

export function parseUsageArgv(argv) {
  const positional = [];
  const flags = Object.create(null);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      return { help: true, positional, flags };
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const raw = token.slice(2);
    if (!raw) invalid("Invalid flag: --");

    let key;
    let value;
    const eqIndex = raw.indexOf("=");
    if (eqIndex >= 0) {
      key = raw.slice(0, eqIndex);
      value = raw.slice(eqIndex + 1);
      if (!key) invalid(`Invalid flag: ${token}`);
    } else {
      key = raw;
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key)) {
        if (next === "true" || next === "false") {
          value = next;
          i += 1;
        } else {
          value = "true";
        }
      } else {
        if (next === undefined || next.startsWith("--")) {
          invalid(`Flag --${key} requires a value`);
        }
        value = next;
        i += 1;
      }
    }

    if (Object.hasOwn(flags, key)) {
      invalid(`Duplicate flag: --${key}`);
    }
    flags[key] = value;
  }

  return { help: false, positional, flags };
}

function parseBoolFlag(flags, key) {
  const value = flags[key];
  if (value === undefined) return false;
  if (value !== "true" && value !== "false") {
    invalid(`--${key} expects true or false`);
  }
  return value === "true";
}

function validateIsoTimestamp(value, flagName) {
  if (!value || !value.trim() || !Number.isFinite(Date.parse(value))) {
    invalid(`--${flagName} must be a valid ISO-8601 timestamp`);
  }
  return value.trim();
}

export function buildUsageRequest(argv) {
  const parsed = parseUsageArgv(argv);
  if (parsed.help || parsed.positional.length === 0 || parsed.positional[0] === "help") {
    return { help: true };
  }

  const [command, ...rest] = parsed.positional;
  if (!Object.hasOwn(ALLOWED_FLAGS, command)) {
    invalid(`Unknown usage subcommand: ${command}\n\n${usage}`);
  }

  if (command === "thread") {
    if (rest.length !== 1 || !rest[0].trim()) {
      invalid("usage thread requires a <conversation-id>");
    }
  } else if (rest.length > 0) {
    invalid(`Unexpected positional argument for usage ${command}: ${rest[0]}`);
  }

  const allowed = ALLOWED_FLAGS[command];
  for (const key of Object.keys(parsed.flags)) {
    if (!allowed.includes(key)) {
      invalid(`Unknown flag for usage ${command}: --${key}`);
    }
  }

  const json = parseBoolFlag(parsed.flags, "json");
  const pretty = parseBoolFlag(parsed.flags, "pretty");
  const params = new URLSearchParams();

  if (parsed.flags.range !== undefined) {
    if (!VALID_RANGES.includes(parsed.flags.range)) {
      invalid(`--range must be one of: ${VALID_RANGES.join(", ")}`);
    }
    params.set("range", parsed.flags.range);
  }

  let fromMs;
  let toMs;
  if (parsed.flags.from !== undefined) {
    const from = validateIsoTimestamp(parsed.flags.from, "from");
    fromMs = Date.parse(from);
    params.set("from", from);
  }
  if (parsed.flags.to !== undefined) {
    const to = validateIsoTimestamp(parsed.flags.to, "to");
    toMs = Date.parse(to);
    params.set("to", to);
  }
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    invalid("--from must be earlier than or equal to --to");
  }

  if (parsed.flags.backend !== undefined) {
    if (!VALID_BACKENDS.includes(parsed.flags.backend)) {
      invalid(`--backend must be one of: ${VALID_BACKENDS.join(", ")}`);
    }
    params.set("backend", parsed.flags.backend);
  }

  if (parsed.flags.project !== undefined) {
    if (!parsed.flags.project.trim()) invalid("--project must not be empty");
    params.set("projectId", parsed.flags.project.trim());
  }

  if (parsed.flags.bot !== undefined) {
    if (!parsed.flags.bot.trim()) invalid("--bot must not be empty");
    params.set("botId", parsed.flags.bot.trim());
  }

  if (parsed.flags.origin !== undefined) {
    if (!parsed.flags.origin.trim()) invalid("--origin must not be empty");
    params.set("origin", parsed.flags.origin.trim());
  }

  if (parsed.flags.sort !== undefined) {
    if (!VALID_SORTS.includes(parsed.flags.sort)) {
      invalid(`--sort must be one of: ${VALID_SORTS.join(", ")}`);
    }
    params.set("sort", parsed.flags.sort);
  }

  if (parsed.flags.limit !== undefined) {
    if (!/^[1-9]\d*$/.test(parsed.flags.limit)) {
      invalid("--limit must be an integer between 1 and 200");
    }
    const limit = Number(parsed.flags.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      invalid("--limit must be an integer between 1 and 200");
    }
    params.set("limit", String(limit));
  }

  if (parsed.flags.scope !== undefined) {
    if (!VALID_SCOPES.includes(parsed.flags.scope)) {
      invalid(`--scope must be one of: ${VALID_SCOPES.join(", ")}`);
    }
    params.set("scope", parsed.flags.scope);
  }

  if (parsed.flags.mode !== undefined) {
    if (!VALID_MODES.includes(parsed.flags.mode)) {
      invalid(`--mode must be one of: ${VALID_MODES.join(", ")}`);
    }
    params.set("mode", parsed.flags.mode);
  }

  const unusedOnly = parseBoolFlag(parsed.flags, "unused-only");
  if (unusedOnly) {
    params.set("unusedOnly", "true");
  }

  const query = params.toString();
  const suffix = query ? `?${query}` : "";
  const base = "/api/monitoring/analytics";
  let endpoint;
  if (command === "summary") endpoint = `${base}/summary${suffix}`;
  else if (command === "bots") endpoint = `${base}/bots${suffix}`;
  else if (command === "threads") endpoint = `${base}/threads${suffix}`;
  else if (command === "skills") endpoint = `${base}/skills${suffix}`;
  else endpoint = `${base}/threads/${encodeURIComponent(rest[0].trim())}${suffix}`;

  return {
    help: false,
    command,
    method: "GET",
    endpoint,
    json: json || pretty,
    pretty
  };
}

export function formatTokenCount(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatCacheHitRate(rate) {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatGapDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  const hours = seconds / 3600;
  if (hours < 24) return `${hours.toFixed(hours >= 10 ? 0 : 1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

export function formatByteSize(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 10_000) return `${(bytes / 1_000).toFixed(0)} KB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function contextPeakPercent(peak, windowSize) {
  if (!peak || !windowSize || windowSize <= 0) return null;
  return Math.min(100, Math.round((peak / windowSize) * 100));
}

function formatShare(part, total) {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

function clip(value, max = 32) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "—";
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function formatWindow(window) {
  if (!window) return "range=—";
  const range = `range=${window.range ?? "—"}`;
  if (window.from || window.to) {
    const from = window.from ? String(window.from) : "…";
    const to = window.to ? String(window.to) : "now";
    return `${range}, ${from}..${to}`;
  }
  return range;
}

function isContextOnlyTotals(totals) {
  return Boolean(totals && totals.exactTokenTurns === 0 && totals.contextOnlyTurns > 0);
}

function formatCacheWritePair(total, write5m, write1h, contextOnly = false) {
  if (contextOnly || total === null || total === undefined) return "—";
  const base = formatTokenCount(total);
  const w5 = write5m ?? 0;
  const w1 = write1h ?? 0;
  if (w5 > 0 || w1 > 0) {
    return `${base} (${formatTokenCount(w5)}/${formatTokenCount(w1)})`;
  }
  return base;
}

function formatPeakContext(peak, windowSize) {
  if (!peak) return "—";
  if (!windowSize) return formatTokenCount(peak);
  const pct = contextPeakPercent(peak, windowSize);
  return `${formatTokenCount(peak)}/${formatTokenCount(windowSize)}${pct !== null ? ` (${pct}%)` : ""}`;
}

function formatContextLoad(sumStepContext, { contextOnly = false, stepCount = 0 } = {}) {
  if (!sumStepContext || sumStepContext <= 0) return "—";
  const base = formatTokenCount(sumStepContext);
  if (contextOnly) {
    return stepCount > 0 ? `${base} (ctx, ${stepCount}s)` : `${base} (ctx)`;
  }
  return base;
}

function formatTable(headers, rows, rightAlign = []) {
  const alignSet = new Set(rightAlign);
  const widths = headers.map((header, idx) =>
    Math.max(header.length, ...rows.map((row) => String(row[idx] ?? "").length))
  );
  const renderRow = (cells) =>
    "  " +
    cells
      .map((cell, idx) => {
        const text = String(cell ?? "");
        return alignSet.has(idx) ? text.padStart(widths[idx]) : text.padEnd(widths[idx]);
      })
      .join("  ")
      .trimEnd();
  return [renderRow(headers), ...rows.map(renderRow)];
}

function apiEquivalent(totals) {
  const usd = Number.isFinite(totals.estimatedUsd) ? "$" + totals.estimatedUsd.toFixed(4) : "—";
  return usd + " (" + (totals.pricedTurns ?? "?") + "/" + totals.turns + " priced)";
}

function formatTotalsBlock(totals) {
  if (!totals) return ["  (no totals)"];
  const ctxOnly = isContextOnlyTotals(totals);
  const weighted = ctxOnly ? "—" : formatTokenCount(totals.weightedTokens);
  const cacheHit = ctxOnly ? "—" : formatCacheHitRate(totals.cacheHitRate);
  const cacheWrite = formatCacheWritePair(
    totals.cacheWriteTokens,
    totals.cacheWrite5mTokens,
    totals.cacheWrite1hTokens,
    ctxOnly
  );
  const input = ctxOnly ? "—" : formatTokenCount(totals.uncachedInputTokens);
  const cacheRead = ctxOnly ? "—" : formatTokenCount(totals.cacheReadTokens);
  const output = ctxOnly ? "—" : formatTokenCount(totals.outputTokens);
  const reasoning = ctxOnly ? "—" : formatTokenCount(totals.reasoningTokens);

  return [
    `  API equivalent (not billed): ${apiEquivalent(totals)}  uncertain usage turns=${totals.uncertainUsageTurns ?? "?"}`,
    `  weighted=${weighted}  turns=${totals.turns} (exact=${totals.exactTokenTurns}, ctx-only=${totals.contextOnlyTurns})  cache-hit=${cacheHit}  >1h-gap=${totals.over1hTurns}`,
    `  input=${input}  cache-read=${cacheRead}  cache-write=${cacheWrite}  output=${output}  reasoning=${reasoning}`,
    `  context-load=${formatContextLoad(totals.sumStepContext, { contextOnly: ctxOnly })}  steps=${totals.stepCount}  peak-ctx=${formatPeakContext(totals.peakContextUsed, totals.contextWindow)}  tools=${totals.toolCalls}`
  ];
}

export function renderSummary(data) {
  const lines = [`Usage Analytics Summary (${formatWindow(data?.window)})`];
  if (data?.recovery?.length) {
    lines.push("Active Threads and quota stops by backend (shared quota unconfirmed). Check history before retrying.");
    for (const item of data.recovery) {
      lines.push(`  ${item.backend} ${item.status} ${item.conversationId} last-completed=${item.lastCompletedAt ?? "?"} reset=${item.resetAt ?? "?"} tools=${item.toolCalls ?? "?"}`);
    }
  }
  const totals = data?.totals;
  if (!totals || totals.turns === 0) {
    lines.push("No usage turns recorded for this window.");
    return lines.join("\n");
  }

  lines.push("Totals:", ...formatTotalsBlock(totals));

  for (const group of data.resumption ?? []) {
    lines.push(`  ${group.kind}: ${group.turns} turns, uncached=${group.uncachedInputTokens ?? "—"}, tools=${group.toolCalls}`);
  }
  const buckets = Array.isArray(data.cacheGapBuckets) ? data.cacheGapBuckets.filter((b) => b.turns > 0) : [];
  if (buckets.length > 0) {
    lines.push(
      "",
      "Cache Gap Buckets:",
      ...formatTable(
        ["BUCKET", "TURNS", "CACHE HIT", "CACHE WRITE", "5M WRITE", "1H WRITE", "AVG WRITE"],
        buckets.map((b) => [
          b.bucket,
          b.turns,
          formatCacheHitRate(b.cacheHitRate),
          formatTokenCount(b.cacheWriteTokens),
          formatTokenCount(b.cacheWrite5mTokens),
          formatTokenCount(b.cacheWrite1hTokens),
          formatTokenCount(b.avgCacheWritePerTurn)
        ]),
        [1, 2, 3, 4, 5, 6]
      )
    );
  }

  const byBackend = Array.isArray(data.byBackend) ? data.byBackend : [];
  if (byBackend.length > 0) {
    lines.push(
      "",
      "By Backend:",
      ...formatTable(
        ["BACKEND", "TURNS", "WEIGHTED", "CACHE HIT", "CACHE WRITE (5m/1h)", "OUTPUT", ">1H", "CONTEXT LOAD", "PEAK CTX"],
        byBackend.map((entry) => {
          const t = entry.totals;
          const ctxOnly = isContextOnlyTotals(t);
          return [
            entry.backend,
            t.turns,
            ctxOnly ? "—" : formatTokenCount(t.weightedTokens),
            ctxOnly ? "—" : formatCacheHitRate(t.cacheHitRate),
            formatCacheWritePair(t.cacheWriteTokens, t.cacheWrite5mTokens, t.cacheWrite1hTokens, ctxOnly),
            ctxOnly ? "—" : formatTokenCount(t.outputTokens),
            t.over1hTurns,
            formatContextLoad(t.sumStepContext, { contextOnly: ctxOnly }),
            formatPeakContext(t.peakContextUsed, t.contextWindow)
          ];
        }),
        [1, 2, 3, 5, 6]
      )
    );
  }

  const byOrigin = Array.isArray(data.byOrigin) ? data.byOrigin : [];
  if (byOrigin.length > 0) {
    lines.push(
      "",
      "By Origin:",
      ...formatTable(
        ["ORIGIN", "TURNS", "WEIGHTED", "CACHE HIT", "CACHE WRITE (5m/1h)", "OUTPUT", ">1H", "CONTEXT LOAD"],
        byOrigin.map((entry) => {
          const t = entry.totals;
          const ctxOnly = isContextOnlyTotals(t);
          return [
            entry.origin,
            t.turns,
            ctxOnly ? "—" : formatTokenCount(t.weightedTokens),
            ctxOnly ? "—" : formatCacheHitRate(t.cacheHitRate),
            formatCacheWritePair(t.cacheWriteTokens, t.cacheWrite5mTokens, t.cacheWrite1hTokens, ctxOnly),
            ctxOnly ? "—" : formatTokenCount(t.outputTokens),
            t.over1hTurns,
            formatContextLoad(t.sumStepContext, { contextOnly: ctxOnly })
          ];
        }),
        [1, 2, 3, 5, 6]
      )
    );
  }

  if (data.attribution?.length) {
    lines.push("", "By actor (Bot Home + Work, direct by project, direct unassigned):",
      ...formatTable(["ACTOR", "TURNS", "API EQUIV."], data.attribution.map(item => [
        item.kind === "bot" ? "Bot " + item.label : item.kind === "project" ? "Direct " + item.label : "Direct (no project)",
        item.totals.turns, apiEquivalent(item.totals)
      ]), [1]));
  }
  const byProject = Array.isArray(data.byProject) ? data.byProject : [];
  if (byProject.length > 0) {
    lines.push(
      "",
      "By Project:",
      ...formatTable(
        ["PROJECT", "TURNS", "WEIGHTED", "CACHE HIT", "CACHE WRITE (5m/1h)", "OUTPUT", ">1H", "CONTEXT LOAD"],
        byProject.map((entry) => {
          const t = entry.totals;
          const ctxOnly = isContextOnlyTotals(t);
          return [
            clip(entry.projectName || entry.projectId || "(No project)", 28),
            t.turns,
            ctxOnly ? "—" : formatTokenCount(t.weightedTokens),
            ctxOnly ? "—" : formatCacheHitRate(t.cacheHitRate),
            formatCacheWritePair(t.cacheWriteTokens, t.cacheWrite5mTokens, t.cacheWrite1hTokens, ctxOnly),
            ctxOnly ? "—" : formatTokenCount(t.outputTokens),
            t.over1hTurns,
            formatContextLoad(t.sumStepContext, { contextOnly: ctxOnly })
          ];
        }),
        [1, 2, 3, 5, 6]
      )
    );
  }

  const insights = Array.isArray(data.insights) ? data.insights : [];
  if (insights.length > 0) {
    lines.push("", "Insights:");
    for (const insight of insights) {
      const level = insight.severity === "warn" ? "WARN" : "INFO";
      const refs = [
        insight.botId ? `bot=${insight.botId}` : null,
        insight.conversationId ? `thread=${insight.conversationId}` : null
      ].filter(Boolean);
      const refSuffix = refs.length ? ` [${refs.join(", ")}]` : "";
      lines.push(`  [${level}] ${insight.title} (${insight.code})${refSuffix}: ${insight.detail}`);
    }
  }

  return lines.join("\n");
}

export function renderBots(data) {
  const lines = [`Bot Usage Analytics (${formatWindow(data?.window)})`];
  const items = Array.isArray(data?.items) ? data.items : [];
  if (items.length === 0) {
    lines.push("No bot usage recorded for this window.");
    return lines.join("\n");
  }

  const rows = [];
  for (const bot of items) {
    const t = bot.totals;
    const ctxOnly = isContextOnlyTotals(t);
    const label = `${bot.name} (${bot.slug})${bot.isLeader ? "*" : ""}`;
    rows.push([
      clip(label, 26),
      bot.status,
      bot.wakeCount,
      t.turns,
      ctxOnly ? "—" : formatTokenCount(t.weightedTokens),
      ctxOnly ? "—" : formatCacheHitRate(t.cacheHitRate),
      formatCacheWritePair(t.cacheWriteTokens, t.cacheWrite5mTokens, t.cacheWrite1hTokens, ctxOnly),
      ctxOnly ? "—" : formatTokenCount(t.outputTokens),
      t.over1hTurns,
      formatContextLoad(t.sumStepContext, { contextOnly: ctxOnly })
    ]);
    for (const [scopeLabel, scopeTotals] of [
      ["  └ home", bot.home],
      ["  └ work", bot.work]
    ]) {
      if (!scopeTotals || scopeTotals.turns === 0) continue;
      const scopeCtx = isContextOnlyTotals(scopeTotals);
      rows.push([
        scopeLabel,
        "",
        "—",
        scopeTotals.turns,
        scopeCtx ? "—" : formatTokenCount(scopeTotals.weightedTokens),
        scopeCtx ? "—" : formatCacheHitRate(scopeTotals.cacheHitRate),
        formatCacheWritePair(
          scopeTotals.cacheWriteTokens,
          scopeTotals.cacheWrite5mTokens,
          scopeTotals.cacheWrite1hTokens,
          scopeCtx
        ),
        scopeCtx ? "—" : formatTokenCount(scopeTotals.outputTokens),
        scopeTotals.over1hTurns,
        formatContextLoad(scopeTotals.sumStepContext, { contextOnly: scopeCtx })
      ]);
    }
  }

  lines.push(
    ...formatTable(
      ["BOT", "STATUS", "WAKES", "TURNS", "WEIGHTED", "CACHE HIT", "CACHE WRITE (5m/1h)", "OUTPUT", ">1H", "CONTEXT LOAD"],
      rows,
      [2, 3, 4, 5, 7, 8]
    )
  );

  for (const bot of items) {
    const threads = Array.isArray(bot.threads) ? bot.threads : [];
    if (threads.length === 0) continue;
    lines.push("", `  Threads for ${bot.name} (${bot.slug}):`);
    for (const thread of threads) {
      const t = thread.totals;
      const ctxOnly = isContextOnlyTotals(t);
      const role = thread.botRole ?? "—";
      const backends = Array.isArray(thread.backends) && thread.backends.length ? thread.backends.join(",") : "—";
      const metrics = ctxOnly
        ? `ctx=${formatContextLoad(t.sumStepContext, { contextOnly: true })} peak=${formatPeakContext(t.peakContextUsed, t.contextWindow)}`
        : `weighted=${formatTokenCount(t.weightedTokens)} hit=${formatCacheHitRate(t.cacheHitRate)} write=${formatCacheWritePair(t.cacheWriteTokens, t.cacheWrite5mTokens, t.cacheWrite1hTokens)} out=${formatTokenCount(t.outputTokens)} >1h=${t.over1hTurns}`;
      lines.push(`    [${role}] ${clip(thread.title, 28)} (${thread.conversationId})  ${backends}  turns=${t.turns}  ${metrics}`);
    }
  }

  return lines.join("\n");
}

export function renderThreads(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  const sort = data?.sort ?? "weighted";
  const lines = [`Thread Usage Analytics (${formatWindow(data?.window)}, sort=${sort}, count=${items.length}, total=${data?.totalCount ?? "?"}, omitted=${Number.isInteger(data?.totalCount) ? Math.max(0, data.totalCount - items.length) : "?"})`];
  if (items.length === 0) {
    lines.push("No thread usage recorded for this window.");
    return lines.join("\n");
  }

  lines.push(
    ...formatTable(
      ["THREAD ID", "TITLE", "BACKENDS", "SCOPE", "TURNS", "API EQUIV.", "WEIGHTED", "CACHE HIT", "CACHE WRITE (5m/1h)", "OUTPUT", ">1H", "CONTEXT LOAD", "PEAK CTX"],
      items.map((item) => {
        const t = item.totals;
        const ctxOnly = isContextOnlyTotals(t);
        const scope = item.botSlug
          ? `bot:${item.botSlug}${item.botRole ? `/${item.botRole}` : ""}`
          : item.projectName || item.projectId || "—";
        const backends = Array.isArray(item.backends) && item.backends.length ? item.backends.join(",") : "—";
        return [
          item.conversationId,
          clip(item.title, 28),
          backends,
          clip(scope, 20),
          t.turns,
          apiEquivalent(t),
          ctxOnly ? "—" : formatTokenCount(t.weightedTokens),
          ctxOnly ? "—" : formatCacheHitRate(t.cacheHitRate),
          formatCacheWritePair(t.cacheWriteTokens, t.cacheWrite5mTokens, t.cacheWrite1hTokens, ctxOnly),
          ctxOnly ? "—" : formatTokenCount(t.outputTokens),
          t.over1hTurns,
          formatContextLoad(t.sumStepContext, { contextOnly: ctxOnly }),
          formatPeakContext(t.peakContextUsed, t.contextWindow)
        ];
      }),
      [4, 5, 6, 8, 9]
    )
  );

  return lines.join("\n");
}

export function renderThreadDetail(data) {
  const thread = data?.thread;
  if (!thread) {
    return `Thread Usage Detail (${formatWindow(data?.window)})\nThread not found or no usage turns recorded for this window.`;
  }

  const backends = Array.isArray(thread.backends) && thread.backends.length ? thread.backends.join(",") : "—";
  const models = Array.isArray(thread.models) && thread.models.length ? thread.models.join(",") : "—";
  const project = thread.projectName || thread.projectId || "—";
  const bot = thread.botSlug ? `${thread.botName ?? thread.botSlug} (${thread.botSlug}${thread.botRole ? `/${thread.botRole}` : ""})` : "—";
  const lines = [
    `Thread Usage Detail: ${thread.title} (${thread.conversationId})`,
    `Window: ${formatWindow(data?.window)}`,
    `Meta:   backends=${backends}  models=${models}  project=${project}  bot=${bot}  last=${thread.lastActivityAt ?? "—"}`,
    "Totals:",
    ...formatTotalsBlock(thread.totals)
  ];

  const turns = Array.isArray(data?.turns) ? data.turns : [];
  if (turns.length === 0) {
    lines.push("", "Turns: none");
    return lines.join("\n");
  }

  lines.push(
    "",
    `Turns (${turns.length}):`,
    ...formatTable(
      ["#", "STARTED", "BACKEND", "ORIGIN", "GAP", "KIND", "WEIGHTED", "CACHE HIT", "CACHE WRITE (5m/1h)", "OUTPUT", "CONTEXT LOAD", "PEAK CTX", "MODEL", "RESUMPTION", "RESULTS"],
      turns.map((turn, idx) => {
        const ctxOnly = turn.tokenMetricsKind === "context_only";
        const origin = turn.causalOrigin || turn.inputOrigin || "—";
        return [
          idx + 1,
          String(turn.startedAt ?? "—").replace(/\.\d+Z$/, "Z"),
          turn.backend,
          origin,
          formatGapDuration(turn.prevTurnGapSec),
          turn.tokenMetricsKind,
          ctxOnly ? "—" : formatTokenCount(turn.weightedTokens),
          ctxOnly ? "—" : formatCacheHitRate(turn.cacheHitRate),
          formatCacheWritePair(turn.cacheWriteTokens, turn.cacheWrite5mTokens, turn.cacheWrite1hTokens, ctxOnly),
          ctxOnly ? "—" : formatTokenCount(turn.outputTokens),
          formatContextLoad(turn.sumStepContext, { contextOnly: ctxOnly, stepCount: turn.stepCount }),
          formatPeakContext(turn.peakContextUsed, turn.contextWindow),
          clip(turn.model || "—", 24),
          turn.resumption ?? "unknown",
          String(turn.resultCount ?? "—") + (turn.usageUncertain ? " (uncertain)" : "")
        ];
      }),
      [0, 4, 6, 7, 9]
    )
  );

  return lines.join("\n");
}

export function renderSkills(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  const lines = [`Skill Usage Analytics (${formatWindow(data?.window)}, count=${items.length})`];

  const tax = data?.catalogTax;
  lines.push("Observed loads only. Older or redacted events may be missing. Catalog sizes cover the host.");
  if (tax) {
    const shareDenom = tax.totalAutoFrontmatterBytes > 0 ? tax.totalAutoFrontmatterBytes : tax.autoSkillCount;
    const zeroUseNum = tax.totalAutoFrontmatterBytes > 0 ? tax.zeroUseAutoFrontmatterBytes : tax.zeroUseAutoCount;
    const rareNum = tax.totalAutoFrontmatterBytes > 0 ? tax.rareAutoFrontmatterBytes : tax.rareAutoCount;
    const zeroUseShare = formatShare(zeroUseNum, shareDenom);
    const rareShare = formatShare(rareNum, shareDenom);
    lines.push(
      "Catalog Tax:",
      `  skills=${tax.totalSkills} (auto=${tax.autoSkillCount}, manual=${tax.manualSkillCount}, disabled=${tax.disabledSkillCount})  auto-fm=${formatByteSize(tax.totalAutoFrontmatterBytes)}`,
      `  zero-use-auto=${tax.zeroUseAutoCount} (${formatByteSize(tax.zeroUseAutoFrontmatterBytes)}, ${zeroUseShare})  rare-auto=${tax.rareAutoCount} (${formatByteSize(tax.rareAutoFrontmatterBytes)}, ${rareShare})`,
      `  monolithic=${tax.monolithicSkillCount}  heavy-fm=${tax.heavyFrontmatterCount}`
    );
  }

  if (items.length === 0) {
    if (tax) lines.push("");
    lines.push("No skills matched for this window.");
  } else {
    lines.push(
      "",
      ...formatTable(
        ["SKILL", "SCOPE/MODE", "READS", "EXPLICIT", "CONVS", "REFS READ", "FM", "SKILL.MD", "REFS", "FLAGS", "LAST USED"],
        items.map((item) => {
          const scopeMode = item.mode ? `${item.scope}/${item.mode}` : item.scope || "—";
          const skillMd =
            item.totalBytes !== null && item.totalBytes !== undefined
              ? item.lines !== null && item.lines !== undefined
                ? `${formatByteSize(item.totalBytes)} (${item.lines}L)`
                : formatByteSize(item.totalBytes)
              : "—";
          const refs = item.refCount > 0 ? `${item.refCount} (${formatByteSize(item.refBytes)})` : "0";
          const flags = Array.isArray(item.flags) && item.flags.length > 0 ? item.flags.join(",") : "—";
          const lastUsed = item.lastUsedAt ? String(item.lastUsedAt).replace(/\.\d+Z$/, "Z") : "—";
          return [
            clip(item.name, 28),
            scopeMode,
            item.readCount ?? 0,
            item.explicitCount ?? 0,
            item.conversationCount ?? 0,
            item.referenceReadCount ?? 0,
            formatByteSize(item.frontmatterBytes),
            skillMd,
            refs,
            flags,
            lastUsed
          ];
        }),
        [2, 3, 4, 5, 6]
      )
    );
  }

  const insights = Array.isArray(data?.insights) ? data.insights : [];
  if (insights.length > 0) {
    lines.push("", "Insights:");
    for (const insight of insights) {
      const level = insight.severity === "warn" ? "WARN" : "INFO";
      const refSuffix = insight.skillName ? ` [skill=${insight.skillName}]` : "";
      lines.push(`  [${level}] ${insight.title} (${insight.code})${refSuffix}: ${insight.detail}`);
    }
  }

  return lines.join("\n");
}

export function renderUsageOutput(command, data, { json = false, pretty = false } = {}) {
  if (json || pretty) {
    return JSON.stringify(data, null, pretty ? 2 : undefined);
  }
  if (command === "summary") return renderSummary(data);
  if (command === "bots") return renderBots(data);
  if (command === "threads") return renderThreads(data);
  if (command === "thread") return renderThreadDetail(data);
  if (command === "skills") return renderSkills(data);
  return JSON.stringify(data);
}

export async function runUsageCli(
  argv = process.argv.slice(2),
  {
    request = requestJson,
    loadEnv = () => buildGatewayEnv(loadNexusDotenv().dotenv),
    stdout = (text) => console.log(text)
  } = {}
) {
  const req = buildUsageRequest(argv);
  if (req.help) {
    stdout(usage);
    return { help: true };
  }
  const env = loadEnv();
  const data = await request({ method: req.method, endpoint: req.endpoint, env });
  const output = renderUsageOutput(req.command, data, { json: req.json, pretty: req.pretty });
  stdout(output);
  return { help: false, data, output, request: req };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runUsageCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof CliInputError ? 2 : 1;
  });
}
