#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { fail, firstNonEmpty, loadNexusDotenv, parseArgs, resolvePathLike } from "../lib/cli-common.mjs";

function usage() {
  console.log(`Usage:
  nexus history render --conversation-id <id> [--output <path>] [--limit <n>] [--full]
  nexus history search --keyword <word> [--conversation-id <id>] [--workspace-id <id>] [--limit <n>] [--full]
  nexus history rollout --conversation-id <id> [--limit <n>] [--full]
  nexus history jsonl-render --file <path> [--output <path>] [--limit <n>] [--full]

Notes:
  - Defaults SQLITE_PATH from $NEXUS_HOME/.env when omitted.
  - stdout is compact and bounded by default; --full preserves message or event payloads.
  - If --output is omitted, result is printed to stdout.
`);
}

function flagEnabled(flags, name) {
  return String(getFlag(flags, name) ?? "").trim().toLowerCase() === "true";
}

function clipText(value, max = 240) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function boundedLimit(flags, fallback, max = 1000) {
  const raw = Number.parseInt(String(getFlag(flags, "limit") ?? fallback), 10);
  const limit = Number.isInteger(raw) && raw > 0 ? raw : fallback;
  return Math.min(limit, max);
}

function getFlag(flags, key) {
  const kebab = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
  return flags[key] ?? flags[kebab];
}

function resolveSqlitePath(flags, dotenv, nexusHome) {
  const explicit = firstNonEmpty(getFlag(flags, "sqlitePath"), process.env.SQLITE_PATH, dotenv.SQLITE_PATH);
  if (explicit) {
    return resolvePathLike(explicit);
  }
  return path.join(nexusHome, "data", "nexus.sqlite3");
}

function openDb(sqlitePath) {
  if (!fs.existsSync(sqlitePath)) {
    fail(`sqlite file not found: ${sqlitePath}`);
  }
  return new DatabaseSync(sqlitePath, { open: true, readOnly: true });
}

function writeOutput(text, outputPathRaw) {
  if (!outputPathRaw) {
    process.stdout.write(`${text}\n`);
    return;
  }
  const outputPath = resolvePathLike(outputPathRaw);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${text}\n`, "utf8");
  process.stdout.write(`wrote: ${outputPath}\n`);
}

function normalizeText(value) {
  return String(value ?? "")
    .replace(/\r/g, "")
    .replace(/\n/g, " ")
    .trim();
}

function workspace(flags) {
  return String(getFlag(flags,"workspaceId")??process.env.NEXUS_WORKSPACE_ID??"default");
}

function renderHistory(db,flags) {
  const conversationId=String(getFlag(flags,"conversationId")??"").trim();
  if (!conversationId) fail("--conversation-id is required");
  const full=flagEnabled(flags,"full");
  const limit=boundedLimit(flags,full?5000:200,5000);
  const ws=workspace(flags);
  if (!db.prepare("SELECT 1 FROM conversations WHERE workspace_id=? AND conversation_id=?").get(ws,conversationId)) fail("conversation_not_found");
  const rows=db.prepare(`
    SELECT m.created_at AS createdAt,m.kind,m.phase,COALESCE(b.text,m.draft_text) AS text
    FROM conversation_messages m LEFT JOIN conversation_message_bodies b ON b.id=m.body_id
    WHERE m.workspace_id=? AND m.conversation_id=? ORDER BY m.id LIMIT ?
  `).all(ws,conversationId,limit+1);
  const lines=[`# Thread ${conversationId}`,...rows.slice(0,limit).map(row=>
    `[${row.createdAt}] ${row.kind.toUpperCase()} (${row.phase}): ${full?row.text:clipText(normalizeText(row.text))}`)];
  if (rows.length>limit) lines.push(`truncated: true limit=${limit}`);
  writeOutput(lines.join("\n"),String(getFlag(flags,"output")??""));
}

function searchHistory(db,flags) {
  const keyword=String(getFlag(flags,"keyword")??"").trim();
  if (!keyword) fail("--keyword is required");
  const full=flagEnabled(flags,"full");
  const limit=boundedLimit(flags,full?1000:100,1000);
  const conversationId=String(getFlag(flags,"conversationId")??"").trim();
  const where=["m.workspace_id=?","LOWER(COALESCE(b.text,m.draft_text)) LIKE LOWER(?)"];
  const params=[workspace(flags),`%${keyword}%`];
  if (conversationId) {where.push("m.conversation_id=?");params.push(conversationId);}
  const rows=db.prepare(`
    SELECT m.conversation_id AS conversationId,m.created_at AS createdAt,m.kind,m.phase,COALESCE(b.text,m.draft_text) AS text
    FROM conversation_messages m LEFT JOIN conversation_message_bodies b ON b.id=m.body_id
    WHERE ${where.join(" AND ")} ORDER BY m.id DESC LIMIT ?
  `).all(...params,limit);
  const lines=[`keyword: ${keyword}`,`hits: ${rows.length}`,...rows.map((row,i)=>
    `${i+1}. [${row.createdAt}] thread=${row.conversationId} kind=${row.kind} phase=${row.phase} text=${full?row.text:clipText(normalizeText(row.text))}`)];
  process.stdout.write(lines.join("\n")+"\n");
}

function rolloutHistory(db, flags) {
  const conversationId = String(getFlag(flags, "conversationId") ?? "").trim();
  if (!conversationId) {
    fail("--conversation-id is required");
  }
  const rows = db
    .prepare(
      `SELECT created_at AS createdAt,
              event_type AS eventType,
              payload_json AS payloadJson
       FROM event_log
       WHERE event_type IN ('codex.rollout_path_missing_detected', 'codex.conversation_thread_rebound', 'codex.startup_resume_completed')
       ORDER BY id ASC`
    )
    .all();

  const full = flagEnabled(flags, "full");
  const maxHits = boundedLimit(flags, full ? 1000 : 100, 1000);
  const lines = [`conversation: ${conversationId}`];
  let hits = 0;
  let truncated = false;
  for (const row of rows) {
    let include = false;
    let payload = null;
    try {
      payload = JSON.parse(String(row.payloadJson));
    } catch {
      payload = null;
    }
    if (payload && typeof payload === "object") {
      const value = JSON.stringify(payload);
      include = value.includes(conversationId);
    } else {
      include = String(row.payloadJson).includes(conversationId);
    }
    if (!include) {
      continue;
    }
    if (hits >= maxHits) {
      truncated = true;
      break;
    }
    hits += 1;
    lines.push(`${hits}. [${row.createdAt}] ${row.eventType}${full ? ` ${normalizeText(row.payloadJson)}` : ""}`);
  }
  lines.unshift(`hits: ${hits}`);
  if (truncated) lines.push(`truncated: true limit=${maxHits}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function pickMessageFromJson(value) {
  if (!value || typeof value !== "object") {
    return normalizeText(value);
  }
  const obj = value;
  const candidate =
    obj.text ??
    obj.message ??
    obj.content ??
    obj.summary ??
    obj.delta?.text ??
    obj.item?.text ??
    obj.payload?.text ??
    obj.payload?.message;
  return normalizeText(candidate ?? JSON.stringify(obj));
}

function renderJsonl(flags) {
  const fileRaw = String(getFlag(flags, "file") ?? "").trim();
  if (!fileRaw) {
    fail("--file is required");
  }
  const filePath = resolvePathLike(fileRaw);
  if (!fs.existsSync(filePath)) {
    fail(`jsonl file not found: ${filePath}`);
  }
  const full = flagEnabled(flags, "full");
  const limit = boundedLimit(flags, full ? 10000 : 200, 10000);
  const output = getFlag(flags, "output") ? String(getFlag(flags, "output")) : "";

  const lines = [];
  const rawLines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  let count = 0;
  for (const raw of rawLines) {
    if (!raw.trim()) {
      continue;
    }
    count += 1;
    if (count > limit) {
      break;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      lines.push(`[line ${count}] INVALID_JSON: ${full ? normalizeText(raw) : clipText(normalizeText(raw))}`);
      continue;
    }
    const ts = normalizeText(parsed.timestamp ?? parsed.created_at ?? parsed.time ?? parsed.ts ?? "");
    const role = normalizeText(parsed.direction ?? parsed.role ?? parsed.source ?? parsed.level ?? "event");
    const message = pickMessageFromJson(parsed);
    lines.push(`[line ${count}]${ts ? ` [${ts}]` : ""} ${role.toUpperCase()}: ${full ? message : clipText(message)}`);
  }
  writeOutput(lines.join("\n"), output);
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (!command || command === "help" || command === "-h" || command === "--help") {
    usage();
    return;
  }

  const { nexusHome, dotenv } = loadNexusDotenv();
  if (command === "jsonl-render") {
    renderJsonl(flags);
    return;
  }

  const sqlitePath = resolveSqlitePath(flags, dotenv, nexusHome);
  const db = openDb(sqlitePath);
  try {
    if (command === "render") {
      renderHistory(db, flags);
      return;
    }
    if (command === "search") {
      searchHistory(db, flags);
      return;
    }
    if (command === "rollout") {
      rolloutHistory(db, flags);
      return;
    }
    fail(`unknown command: ${command}`);
  } finally {
    db.close();
  }
}

main();
