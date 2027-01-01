import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { resolveAntigravityHome } from "../../config/paths.js";
import { removeLegacyAntigravityPlugin } from "../../context/antigravity-context.js";
import { migrateLegacyAntigravityHooks } from "../../context/hook-publication.js";
import { assertSyncPathWithinRoot } from "../../context/sync-tree.js";
import { acquireRuntimeOwner } from "../../storage/runtime-owner.js";

function regularDatabase(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid Antigravity conversation database");
  return true;
}

function validId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id);
}

/**
 * Links are recreated with their original text, including dangling, absolute and outward ones.
 * They are never followed, so nothing outside the session is read, and a link grants the same
 * user no access that the original did not. Rejecting them would block ordinary cloned repositories.
 */
function copyTree(source: string, target: string): void {
  fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter: (file) => {
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink()) {
      throw new Error("Unsupported Antigravity brain entry: " + file);
    }
    return true;
  } });
}

/** Per-session files beside the database: the title, and the older protobuf conversation form. */
function copyCompanionFiles(legacyHome: string, targetHome: string, id: string): void {
  for (const relative of [path.join("annotations", id + ".pbtxt"), path.join("conversations", id + ".pb")]) {
    const source = path.join(legacyHome, "antigravity-cli", relative);
    const target = path.join(targetHome, "antigravity-cli", relative);
    assertSyncPathWithinRoot(path.dirname(legacyHome), source);
    assertSyncPathWithinRoot(targetHome, target);
    if (!regularDatabase(source) || fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target, 0o600);
  }
}

const summaryFile = (home: string) => path.join(home, "antigravity-cli", "conversation_summaries.db");

function columns(db: DatabaseSync, schema: string, table: string): string[] {
  return (db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

/** Subagent conversations spawned, directly or indirectly, by the given sessions. */
function subagentSessions(legacyHome: string, ids: string[]): string[] {
  const file = summaryFile(legacyHome);
  assertSyncPathWithinRoot(path.dirname(legacyHome), file);
  if (!regularDatabase(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  const children = new Map<string, string[]>();
  try {
    const known = columns(db, "main", "conversation_summaries");
    const queries = ["parent_conversation_id", "spawner_conversation_id"].filter((name) => known.includes(name))
      .map((name) => `SELECT conversation_id AS child, ${name} AS parent FROM conversation_summaries`);
    if (columns(db, "main", "conversation_parents").length) {
      queries.push("SELECT conversation_id AS child, parent_id AS parent FROM conversation_parents");
    }
    for (const query of queries) {
      for (const { child, parent } of db.prepare(query).all() as Array<{ child: string; parent: string }>) {
        if (parent) children.set(parent, [...children.get(parent) ?? [], child]);
      }
    }
  } finally {
    db.close();
  }
  const seen = new Set(ids);
  // A Set iterates entries added during iteration, which walks the whole tree.
  for (const id of seen) for (const child of children.get(id) ?? []) seen.add(child);
  return [...seen].filter((id) => !ids.includes(id));
}

/**
 * Carries the history list, search index and subagent links for the migrated sessions only.
 * The legacy index also covers standalone conversations, which stay where they are.
 */
async function copySummaries(legacyHome: string, targetHome: string, ids: string[]): Promise<number> {
  const source = summaryFile(legacyHome);
  const target = summaryFile(targetHome);
  assertSyncPathWithinRoot(targetHome, target);
  if (!regularDatabase(source)) return 0;
  const tables = ["conversation_summaries", "conversations_fts", "conversation_parents"];
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(path.dirname(target), ".migration-"));
  try {
    const copy = path.join(stage, "summaries.db");
    const original = new DatabaseSync(source, { readOnly: true });
    try {
      if (!columns(original, "main", "conversation_summaries").length) return 0;
      await backup(original, copy);
    } finally {
      original.close();
    }
    fs.chmodSync(copy, 0o600);
    const pruned = new DatabaseSync(copy);
    let count: number;
    try {
      pruned.exec("PRAGMA secure_delete = ON; CREATE TEMP TABLE keep (id TEXT PRIMARY KEY)");
      const keep = pruned.prepare("INSERT OR IGNORE INTO keep VALUES (?)");
      for (const id of ids) keep.run(id);
      for (const table of tables) {
        if (!columns(pruned, "main", table).length) continue;
        pruned.exec(`DELETE FROM ${table} WHERE conversation_id NOT IN (SELECT id FROM keep)`);
      }
      // Rebuild and vacuum so that removed text does not remain in index segments or free pages.
      if (columns(pruned, "main", "conversations_fts").length) {
        pruned.exec("INSERT INTO conversations_fts(conversations_fts) VALUES ('rebuild')");
      }
      pruned.exec("VACUUM");
      count = Number((pruned.prepare("SELECT count(*) AS n FROM conversation_summaries").get() as { n: number }).n);
    } finally {
      pruned.close();
    }
    if (!regularDatabase(target)) {
      fs.linkSync(copy, target);
      return count;
    }
    const existing = new DatabaseSync(target);
    try {
      existing.prepare("ATTACH DATABASE ? AS legacy").run(copy);
      existing.exec("BEGIN IMMEDIATE");
      let added = 0;
      for (const table of tables) {
        const from = columns(existing, "legacy", table);
        const shared = columns(existing, "main", table).filter((name) => from.includes(name)).join(", ");
        if (!shared) continue;
        const result = existing.prepare(`INSERT INTO main.${table} (${shared}) SELECT ${shared} FROM legacy.${table}
          WHERE conversation_id NOT IN (SELECT conversation_id FROM main.${table})`).run();
        if (table === "conversation_summaries") added = Number(result.changes);
      }
      existing.exec("COMMIT");
      return added;
    } finally {
      existing.close();
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function copySession(legacyHome: string, targetHome: string, id: string) {
  if (!validId(id)) throw new Error("Invalid Antigravity session ID in Nexus database");
  const dbPath = path.join("antigravity-cli", "conversations", id + ".db");
  const brainPath = path.join("antigravity-cli", "brain", id);
  const sourceDb = path.join(legacyHome, dbPath);
  const targetDb = path.join(targetHome, dbPath);
  const sourceBrain = path.join(legacyHome, brainPath);
  const targetBrain = path.join(targetHome, brainPath);
  for (const file of [sourceDb, sourceDb + "-wal", sourceDb + "-shm", sourceDb + "-journal", sourceBrain]) {
    assertSyncPathWithinRoot(path.dirname(legacyHome), file);
  }
  for (const file of [targetDb, targetBrain]) assertSyncPathWithinRoot(targetHome, file);
  const exists = regularDatabase(targetDb);
  if (!exists && !regularDatabase(sourceDb)) return "missing";
  if (fs.existsSync(sourceBrain) && !fs.existsSync(targetBrain)) {
    fs.mkdirSync(path.dirname(targetBrain), { recursive: true, mode: 0o700 });
    const stage = fs.mkdtempSync(path.join(path.dirname(targetBrain), ".migration-"));
    try {
      const copy = path.join(stage, "brain");
      copyTree(sourceBrain, copy);
      fs.renameSync(copy, targetBrain);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  copyCompanionFiles(legacyHome, targetHome, id);
  if (exists) return "present";

  fs.mkdirSync(path.dirname(targetDb), { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(path.dirname(targetDb), ".migration-"));
  try {
    const source = new DatabaseSync(sourceDb, { readOnly: true });
    const copy = path.join(stage, "session.db");
    try {
      // SQLite backup includes committed changes in a WAL, if present.
      await backup(source, copy);
    } finally {
      source.close();
    }
    fs.chmodSync(copy, 0o600);
    fs.linkSync(copy, targetDb); // Atomic publication without replacing a destination.
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return "copied";
}

export async function migrateAntigravityHome(input: {
  nexusHome: string;
  osHome: string;
  sqlitePath: string;
  userRoot: string;
  cleanup: boolean;
}) {
  const { nexusHome, sqlitePath, userRoot, cleanup } = input;
  const legacyHome = path.resolve(input.osHome, ".gemini");
  const targetHome = resolveAntigravityHome(nexusHome);
  const realNexus = fs.realpathSync(nexusHome);
  const realOsHome = fs.realpathSync(input.osHome);
  const relative = path.relative(path.join(realOsHome, ".gemini"), path.join(realNexus, ".gemini"));
  if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Nexus Antigravity directory must be outside the legacy directory");
  }
  assertSyncPathWithinRoot(nexusHome, targetHome);
  if (!fs.statSync(sqlitePath).isFile()) throw new Error("Nexus database is required");
  const owner = acquireRuntimeOwner(sqlitePath);
  try {
    if (cleanup) {
      const hooksRemoved = migrateLegacyAntigravityHooks(nexusHome, legacyHome, targetHome, true);
      const pluginRemoved = removeLegacyAntigravityPlugin(legacyHome, userRoot);
      return { hooksRemoved, pluginRemoved };
    }

    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    let sessions: Array<{ id: string }>;
    try {
      sessions = db.prepare(`
        SELECT backend_session_id AS id FROM conversation_backend_sessions WHERE backend_kind = 'antigravity'
        UNION
        SELECT backend_session_id AS id FROM conversation_turns WHERE backend_kind = 'antigravity'
        ORDER BY id
      `).all() as Array<{ id: string }>;
    } finally {
      db.close();
    }
    fs.mkdirSync(targetHome, { recursive: true, mode: 0o700 });
    const counts = { copied: 0, present: 0, missing: 0 };
    const bound = sessions.map(({ id }) => id);
    for (const id of bound) counts[await copySession(legacyHome, targetHome, id)]++;
    const related = subagentSessions(legacyHome, bound).filter(validId);
    // A subagent that was already removed natively does not block resuming its parent.
    const subagents = { copied: 0, present: 0, missing: 0 };
    for (const id of related) subagents[await copySession(legacyHome, targetHome, id)]++;
    const summaries = await copySummaries(legacyHome, targetHome, [...bound, ...related]);
    const hooksCopied = migrateLegacyAntigravityHooks(nexusHome, legacyHome, targetHome, false);
    return { ...counts, subagents, summaries, hooksCopied };
  } finally {
    owner.close();
  }
}
