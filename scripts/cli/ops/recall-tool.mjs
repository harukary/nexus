#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeSearchText, literalSearchQuery, addRecallFilters } from "../lib/recall-search.mjs";

import {
  fail,
  firstNonEmpty,
  loadNexusDotenv,
  parseArgs,
  resolvePathLike,
  resolveSharedRecallRoot
} from "../lib/cli-common.mjs";

function usage() {
  console.log(`Usage:
  nexus recall import [--sqlite-path <path>] [--db <path>] [--pretty]
  nexus recall search --query <text> [--db <path>] [--limit <n>] [--conversation-id <id>] [--full] [--pretty]
  nexus recall recent [--db <path>] [--limit <n>] [--conversation-id <id>] [--full] [--pretty]
  nexus recall context --chunk-id <id> [--before <n>] [--after <n>] [--db <path>] [--full]
  nexus recall annotate --chunk-id <id> --state <current|superseded> --kind <decision|constraint|evidence|note> [--superseded-by <id>] [--project <path>] [--db <path>]
  search/recent filters: --since <timestamp> --until <timestamp> --role <user|assistant> --project <absolute-path> --kind <kind>
`);
}

function flagEnabled(flags, name) {
  return String(getFlag(flags, name) ?? "").trim().toLowerCase() === "true";
}

function clipText(value, max = 240) {
  const text = String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function printJson(value, flags, compactValue = value) {
  const output = flagEnabled(flags, "full") ? value : compactValue;
  process.stdout.write(`${JSON.stringify(output, null, flagEnabled(flags, "pretty") ? 2 : 0)}\n`);
}

function compactResult(result, mode) {
  const compact = {
    chunkId: result.chunkId,
    ...(mode === "search" ? { excerpt: clipText(result.excerpt) } : { text: clipText(result.text) }),
    ...(result.timestamp ? { timestamp: result.timestamp } : {}),
    role: result.role,
    ...(result.conversationId ? { conversationId: result.conversationId } : {}),
    provenance: result.provenance,
    ...(result.annotation ? { annotation: result.annotation } : {}),
    ...(result.promotionTargets?.length ? { promotionTargets: result.promotionTargets } : {})
  };
  return compact;
}

function getFlag(flags, key) {
  const kebab = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
  return flags[key] ?? flags[kebab];
}

function resolveSourceSqlitePath(flags, dotenv, nexusHome) {
  const explicit = firstNonEmpty(getFlag(flags, "sqlitePath"), process.env.SQLITE_PATH, dotenv.SQLITE_PATH);
  if (explicit) {
    return resolvePathLike(explicit);
  }
  return path.join(nexusHome, "data", "nexus.sqlite3");
}

function resolveRecallRoot(flags, nexusHome) {
  return resolveSharedRecallRoot({
    explicit: getFlag(flags, "recallRoot"),
    nexusHome
  });
}

function resolveRecallDbPath(flags, nexusHome) {
  const explicit = firstNonEmpty(getFlag(flags, "db"), process.env.NEXUS_RECALL_DB);
  if (explicit) {
    return resolvePathLike(explicit);
  }
  return path.join(resolveRecallRoot(flags, nexusHome), "recall.db");
}

function resolveRecallStatePath(flags, nexusHome) {
  if (getFlag(flags, "db")) return `${resolveRecallDbPath(flags, nexusHome)}.import-state.json`;
  return path.join(resolveRecallRoot(flags, nexusHome), "import-state.json");
}

function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function openSourceDb(sqlitePath) {
  if (!fs.existsSync(sqlitePath)) {
    fail(`sqlite file not found: ${sqlitePath}`);
  }
  return new DatabaseSync(sqlitePath, { open: true, readOnly: true });
}

function openRecallDb(dbPath) {
  ensureParentDir(dbPath);
  return new DatabaseSync(dbPath);
}

function initRecallDb(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sources (
      source_id TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL,
      provider TEXT,
      conversation_id TEXT,
      thread_id TEXT,
      run_id TEXT,
      channel_key TEXT,
      path TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      content_hash TEXT NOT NULL,
      imported_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sources_kind ON sources(source_kind);
    CREATE INDEX IF NOT EXISTS idx_sources_conversation ON sources(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_sources_thread ON sources(thread_id);
    CREATE TABLE IF NOT EXISTS chunks (
      chunk_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      timestamp TEXT,
      tool_name TEXT,
      event_type TEXT,
      path_ref TEXT,
      line_ref TEXT,
      importance_hint INTEGER NOT NULL DEFAULT 0,
      origin_row_id INTEGER,
      text TEXT NOT NULL,
      text_normalized TEXT,
      FOREIGN KEY (source_id) REFERENCES sources(source_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_source_seq ON chunks(source_id, seq);
    CREATE INDEX IF NOT EXISTS idx_chunks_role ON chunks(role);
    CREATE INDEX IF NOT EXISTS idx_chunks_timestamp ON chunks(timestamp);
    CREATE INDEX IF NOT EXISTS idx_chunks_path_ref ON chunks(path_ref);
    CREATE TABLE IF NOT EXISTS chunk_links (
      link_id TEXT PRIMARY KEY,
      chunk_id TEXT NOT NULL,
      link_kind TEXT NOT NULL,
      target TEXT NOT NULL,
      FOREIGN KEY (chunk_id) REFERENCES chunks(chunk_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_chunk_links_chunk ON chunk_links(chunk_id);
    CREATE INDEX IF NOT EXISTS idx_chunk_links_kind_target ON chunk_links(link_kind, target);
    CREATE TABLE IF NOT EXISTS promotions (
      promotion_id TEXT PRIMARY KEY,
      source_id TEXT,
      chunk_id TEXT,
      target_kind TEXT NOT NULL,
      target_path TEXT NOT NULL,
      promoted_at TEXT NOT NULL,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_promotions_target ON promotions(target_kind, target_path);
    CREATE INDEX IF NOT EXISTS idx_promotions_chunk ON promotions(chunk_id);
    CREATE TABLE IF NOT EXISTS import_runs (
      import_run_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      status TEXT NOT NULL,
      source_count INTEGER NOT NULL DEFAULT 0,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      note TEXT
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      chunk_id UNINDEXED,
      text,
      text_normalized
    );
    CREATE TABLE IF NOT EXISTS annotations (
      chunk_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK(state IN ('current','superseded')),
      kind TEXT NOT NULL CHECK(kind IN ('decision','constraint','evidence','note')),
      project TEXT,
      superseded_by TEXT,
      recorded_at TEXT NOT NULL
    );
  `);
}

function hashText(value) {
  return crypto.createHash("sha1").update(String(value)).digest("hex");
}

function normalizeText(value) {
  return String(value ?? "").replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function normalizeForSearch(value) {
  return normalizeSearchText(value);
}

function roleFromDirection(direction) {
  return String(direction) === "inbound" ? "user" : "assistant";
}

function extractLinks(text) {
  const links = [];
  const seen = new Set();
  const push = (kind, target) => {
    const normalized = String(target ?? "").trim();
    if (!normalized) return;
    const key = `${kind}:${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ kind, target: normalized });
  };
  const urlRegex = /https?:\/\/[^\s)\]}>"']+/g;
  for (const match of text.matchAll(urlRegex)) {
    push("url", match[0]);
  }
  const absPathRegex = /(?:^|\s)(\/[A-Za-z0-9._~\-\/]+(?:\.[A-Za-z0-9._-]+)?)/g;
  for (const match of text.matchAll(absPathRegex)) {
    push("file", match[1]);
  }
  return links;
}

function loadConversationRows(sourceDb) {
  return sourceDb.prepare(
    `SELECT m.id,m.workspace_id AS workspaceId,m.conversation_id AS conversationId,m.direction,COALESCE(b.text,m.draft_text) AS text,m.created_at AS createdAt
     FROM conversation_messages m LEFT JOIN conversation_message_bodies b ON b.id=m.body_id
     WHERE m.body_id IS NOT NULL AND m.kind IN ('user','assistant')
     ORDER BY m.workspace_id,m.conversation_id,m.id`
  ).all();
}

function rebuildConversationImport(sourceDb, recallDb, sourceSqlitePath, flags, nexusHome) {
  initRecallDb(recallDb);
  const startedAt = new Date().toISOString();
  const importRunId = `import-${Date.now()}`;
  const rows = loadConversationRows(sourceDb);
  const grouped = new Map();
  for (const rawRow of rows) {
    const row = {
      id: Number(rawRow.id),
      workspaceId: String(rawRow.workspaceId),
      conversationId: String(rawRow.conversationId),
      direction: String(rawRow.direction),
      text: String(rawRow.text),
      createdAt: String(rawRow.createdAt)
    };
    const sourceId = `${hashText(sourceSqlitePath)}:${row.workspaceId}:conversation:${row.conversationId}`;
    const existing = grouped.get(sourceId);
    if (existing) {
      existing.rows.push(row);
      existing.startedAt = existing.startedAt < row.createdAt ? existing.startedAt : row.createdAt;
      existing.endedAt = existing.endedAt > row.createdAt ? existing.endedAt : row.createdAt;
      continue;
    }
    grouped.set(sourceId, {
      sourceId,
      sourceKind: "conversation",
      conversationId: row.conversationId,
      path: sourceSqlitePath,
      startedAt: row.createdAt,
      endedAt: row.createdAt,
      rows: [row]
    });
  }
  recallDb.exec("BEGIN");
  let committed = false;
  try {
    const previousChunks = new Map(recallDb.prepare("SELECT c.chunk_id, c.origin_row_id, c.text FROM chunks c JOIN sources s ON s.source_id = c.source_id WHERE s.path = ?").all(sourceSqlitePath).map(row => [Number(row.origin_row_id), row]));
    const deleteSource = (id) => {
      recallDb.prepare("DELETE FROM chunk_links WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE source_id = ?)").run(id);
      recallDb.prepare("DELETE FROM chunks_fts WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE source_id = ?)").run(id);
      recallDb.prepare("DELETE FROM chunks WHERE source_id = ?").run(id);
      recallDb.prepare("DELETE FROM sources WHERE source_id = ?").run(id);
    };
    let changedSources = 0;
    let deletedSources = 0;
    const existingSources = new Map(recallDb.prepare("SELECT source_id, content_hash FROM sources WHERE path = ?").all(sourceSqlitePath).map(row => [row.source_id, row.content_hash]));
    for (const id of existingSources.keys()) {
      if (!grouped.has(id)) { deleteSource(id); deletedSources++; }
    }
    const insertSource = recallDb.prepare(`INSERT INTO sources (source_id, source_kind, provider, conversation_id, thread_id, run_id, channel_key, path, started_at, ended_at, content_hash, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertChunk = recallDb.prepare(`INSERT INTO chunks (chunk_id, source_id, seq, role, timestamp, tool_name, event_type, path_ref, line_ref, importance_hint, origin_row_id, text, text_normalized) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertFts = recallDb.prepare("INSERT INTO chunks_fts (chunk_id, text, text_normalized) VALUES (?, ?, ?)");
    const insertLink = recallDb.prepare("INSERT INTO chunk_links (link_id, chunk_id, link_kind, target) VALUES (?, ?, ?, ?)");
    const insertRun = recallDb.prepare(`INSERT INTO import_runs (import_run_id, started_at, ended_at, status, source_count, chunk_count, error_count, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    let chunkCount = 0;
    for (const source of grouped.values()) {
      const sourceText = "segmented-v1\n" + source.rows.map((row) => `${row.id}|${row.createdAt}|${row.direction}|${row.text}`).join("\n");
      if (existingSources.get(source.sourceId) === hashText(sourceText)) {
        chunkCount += source.rows.length;
        continue;
      }
      deleteSource(source.sourceId);
      changedSources++;
      insertSource.run(source.sourceId, source.sourceKind, null, source.conversationId, null, null, null, source.path, source.startedAt, source.endedAt, hashText(sourceText), startedAt);
      let seq = 0;
      for (const row of source.rows) {
        seq += 1;
        const chunkId = hashText(`${source.sourceId}:${row.id}`);
        const text = normalizeText(row.text);
        const previous = previousChunks.get(row.id);
        if (previous && previous.chunk_id !== chunkId && previous.text === text) {
          recallDb.prepare("UPDATE annotations SET chunk_id = ? WHERE chunk_id = ?").run(chunkId, previous.chunk_id);
          recallDb.prepare("UPDATE annotations SET superseded_by = ? WHERE superseded_by = ?").run(chunkId, previous.chunk_id);
          recallDb.prepare("UPDATE promotions SET chunk_id = ? WHERE chunk_id = ?").run(chunkId, previous.chunk_id);
        } else if (previous && previous.text !== text) {
          recallDb.prepare("DELETE FROM annotations WHERE chunk_id = ?").run(previous.chunk_id);
        }
        const textNormalized = normalizeForSearch(text);
        const links = extractLinks(text);
        const firstFileLink = links.find((entry) => entry.kind === "file");
        insertChunk.run(chunkId, source.sourceId, seq, roleFromDirection(row.direction), row.createdAt, null, null, firstFileLink ? firstFileLink.target : null, null, 0, row.id, text, textNormalized);
        insertFts.run(chunkId, text, textNormalized);
        for (const link of links) {
          insertLink.run(hashText(`${chunkId}:${link.kind}:${link.target}`), chunkId, link.kind, link.target);
        }
        chunkCount += 1;
      }
    }
    recallDb.exec("DELETE FROM annotations WHERE chunk_id NOT IN (SELECT chunk_id FROM chunks)");
    insertRun.run(importRunId, startedAt, new Date().toISOString(), "ok", grouped.size, chunkCount, 0, "conversation history incremental reconciliation");
    recallDb.exec("COMMIT");
    committed = true;
    const statePath = resolveRecallStatePath(flags, nexusHome);
    ensureParentDir(statePath);
    fs.writeFileSync(statePath, JSON.stringify({ lastImportRunId: importRunId, importedAt: new Date().toISOString(), sourceKind: "conversation", mode: "incremental", sourceCount: grouped.size, chunkCount }, null, 2), "utf8");
    printJson({ success: true, mode: "import", sourceKind: "conversation", sourceCount: grouped.size, chunkCount, changedSources, deletedSources, sourceSqlitePath, recallDbPath: resolveRecallDbPath(flags, nexusHome) }, flags);
  } catch (error) {
    if (!committed) recallDb.exec("ROLLBACK");
    throw error;
  }
}

function openExistingRecallDb(flags, nexusHome) {
  const dbPath = resolveRecallDbPath(flags, nexusHome);
  if (!fs.existsSync(dbPath)) fail(`recall db not found: ${dbPath} (run 'nexus recall import' first)`);
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'annotations'").get()) {
    db.close();
    fail("recall schema needs an upgrade; run 'nexus recall import' first");
  }
  return { db, dbPath };
}

function searchRecall(flags, nexusHome) {
  const query = String(getFlag(flags, "query") ?? "").trim();
  if (!query) fail("--query is required");
  const limit = Math.min(1000, Math.max(1, Number.parseInt(String(getFlag(flags, "limit") ?? "20"), 10) || 20));
  const conversationId = String(getFlag(flags, "conversationId") ?? "").trim();
  const { db, dbPath } = openExistingRecallDb(flags, nexusHome);
  const where = ["chunks_fts MATCH ?"];
  const params = [literalSearchQuery(query)];
  addRecallFilters(flags, where, params);
  if (conversationId) { where.push("s.conversation_id = ?"); params.push(conversationId); }
  params.push(limit);
  const rows = db.prepare(
    `SELECT c.chunk_id AS chunkId, c.source_id AS sourceId, s.source_kind AS sourceKind, s.path AS path, s.conversation_id AS conversationId, c.timestamp AS timestamp, c.role AS role, c.origin_row_id AS originRowId, snippet(chunks_fts, 1, '>>>', '<<<', '...', 18) AS excerpt,
            (SELECT json_group_array(json_object('targetKind', p.target_kind, 'targetPath', p.target_path)) FROM promotions p WHERE p.chunk_id = c.chunk_id) AS promotionTargets,
            (SELECT json_object('state', a.state, 'kind', a.kind, 'project', a.project, 'supersededBy', a.superseded_by, 'recordedAt', a.recorded_at) FROM annotations a WHERE a.chunk_id = c.chunk_id) AS annotationJson
     FROM chunks_fts
     INNER JOIN chunks c ON c.chunk_id = chunks_fts.chunk_id
     INNER JOIN sources s ON s.source_id = c.source_id
     WHERE ${where.join(" AND ")}
     ORDER BY bm25(chunks_fts), c.timestamp DESC
     LIMIT ?`
  ).all(...params);
  const results = rows.map((row) => ({
    chunkId: String(row.chunkId),
    sourceId: String(row.sourceId),
    sourceKind: String(row.sourceKind),
    excerpt: String(row.excerpt ?? ""),
    timestamp: row.timestamp ? String(row.timestamp) : null,
    role: String(row.role),
    path: String(row.path),
    conversationId: row.conversationId ? String(row.conversationId) : null,
    provenance: { path: String(row.path), originRowId: row.originRowId !== null && row.originRowId !== undefined ? Number(row.originRowId) : null },
    promotionTargets: row.promotionTargets ? JSON.parse(String(row.promotionTargets)) : [],
    annotation: row.annotationJson ? JSON.parse(row.annotationJson) : null
  }));
  printJson(
    { success: true, mode: "search", query, count: results.length, recallDbPath: dbPath, results },
    flags,
    { success: true, mode: "search", query, count: results.length, results: results.map((result) => compactResult(result, "search")) }
  );
}

function recentRecall(flags, nexusHome) {
  const limit = Math.min(1000, Math.max(1, Number.parseInt(String(getFlag(flags, "limit") ?? "20"), 10) || 20));
  const conversationId = String(getFlag(flags, "conversationId") ?? "").trim();
  const { db, dbPath } = openExistingRecallDb(flags, nexusHome);
  const where = [];
  const params = [];
  addRecallFilters(flags, where, params);
  if (conversationId) { where.push("s.conversation_id = ?"); params.push(conversationId); }
  params.push(limit);
  const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db.prepare(
    `SELECT c.chunk_id AS chunkId, c.source_id AS sourceId, s.source_kind AS sourceKind, s.path AS path, s.conversation_id AS conversationId, c.timestamp AS timestamp, c.role AS role, c.text AS text, c.origin_row_id AS originRowId
     FROM chunks c
     INNER JOIN sources s ON s.source_id = c.source_id
     ${whereClause}
     ORDER BY c.timestamp DESC, c.seq DESC
     LIMIT ?`
  ).all(...params);
  const results = rows.map((row) => ({
    chunkId: String(row.chunkId),
    sourceId: String(row.sourceId),
    sourceKind: String(row.sourceKind),
    text: String(row.text),
    timestamp: row.timestamp ? String(row.timestamp) : null,
    role: String(row.role),
    path: String(row.path),
    conversationId: row.conversationId ? String(row.conversationId) : null,
    provenance: { path: String(row.path), originRowId: row.originRowId !== null && row.originRowId !== undefined ? Number(row.originRowId) : null }
  }));
  printJson(
    { success: true, mode: "recent", count: results.length, recallDbPath: dbPath, results },
    flags,
    { success: true, mode: "recent", count: results.length, results: results.map((result) => compactResult(result, "recent")) }
  );
}

function contextRecall(flags, nexusHome) {
  const id = getFlag(flags, "chunkId");
  if (!id) fail("--chunk-id is required");
  const range = (name) => {
    const value = Number(flags[name] ?? 2);
    if (!Number.isInteger(value) || value < 0 || value > 50) fail(`--${name} must be 0-50`);
    return value;
  };
  const { db } = openExistingRecallDb(flags, nexusHome);
  try {
    const anchor = db.prepare("SELECT source_id, seq FROM chunks WHERE chunk_id = ?").get(id);
    if (!anchor) fail("recall chunk not found");
    const rows = db.prepare(`SELECT c.chunk_id AS chunkId, c.role, c.text, c.timestamp,
      c.origin_row_id AS originRowId, s.path, s.conversation_id AS conversationId
      FROM chunks c JOIN sources s ON s.source_id = c.source_id
      WHERE c.source_id = ? AND c.seq BETWEEN ? AND ? ORDER BY c.seq`).all(anchor.source_id, anchor.seq - range("before"), anchor.seq + range("after"));
    const results = rows.map(row => ({ ...row, provenance: { path: row.path, originRowId: row.originRowId } }));
    printJson({ success: true, mode: "context", anchor: id, results }, flags,
      { success: true, mode: "context", anchor: id, results: results.map(row => compactResult(row, "recent")) });
  } finally { db.close(); }
}

function annotateRecall(flags, nexusHome) {
  const id = getFlag(flags, "chunkId");
  if (!id || !["current", "superseded"].includes(flags.state) || !["decision", "constraint", "evidence", "note"].includes(flags.kind)) fail("annotate requires --chunk-id, --state and --kind");
  const dbPath = resolveRecallDbPath(flags, nexusHome);
  if (!fs.existsSync(dbPath)) fail("recall db not found; import first");
  const db = new DatabaseSync(dbPath);
  try {
    if (!db.prepare("SELECT 1 FROM chunks WHERE chunk_id = ?").get(id)) fail("recall chunk not found");
    const supersededBy = getFlag(flags, "supersededBy") ?? null;
    if (supersededBy && (supersededBy === id || !db.prepare("SELECT 1 FROM chunks WHERE chunk_id = ?").get(supersededBy))) fail("invalid replacement chunk");
    if (flags.state === "current" && supersededBy) fail("current entries cannot have --superseded-by");
    db.prepare(`INSERT INTO annotations (chunk_id,state,kind,project,superseded_by,recorded_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(chunk_id) DO UPDATE SET state=excluded.state,kind=excluded.kind,project=excluded.project,superseded_by=excluded.superseded_by,recorded_at=excluded.recorded_at`)
      .run(id, flags.state, flags.kind, flags.project ? path.resolve(flags.project) : null, supersededBy, new Date().toISOString());
    printJson({ success: true, chunkId: id, annotation: db.prepare("SELECT * FROM annotations WHERE chunk_id = ?").get(id) }, flags);
  } finally { db.close(); }
}

function main() {
  const { nexusHome, dotenv } = loadNexusDotenv();
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? "";
  if (!command || command === "help" || getFlag(flags, "help") === "true") { usage(); return; }
  if (command === "import") {
    const sourceSqlitePath = resolveSourceSqlitePath(flags, dotenv, nexusHome);
    const sourceDb = openSourceDb(sourceSqlitePath);
    const recallDb = openRecallDb(resolveRecallDbPath(flags, nexusHome));
    try { rebuildConversationImport(sourceDb, recallDb, sourceSqlitePath, flags, nexusHome); } finally { sourceDb.close(); recallDb.close(); }
    return;
  }
  if (command === "search") { searchRecall(flags, nexusHome); return; }
  if (command === "recent") { recentRecall(flags, nexusHome); return; }
  if (command === "context") { contextRecall(flags, nexusHome); return; }
  if (command === "annotate") { annotateRecall(flags, nexusHome); return; }
  fail(`unknown recall command: ${command}`);
}

main();
