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

async function copySession(legacyHome: string, targetHome: string, id: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid Antigravity session ID in Nexus database");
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
      fs.cpSync(sourceBrain, copy, { recursive: true, filter: (file) => {
        const stat = fs.lstatSync(file);
        if (!stat.isDirectory() && !stat.isFile()) throw new Error("Unsupported Antigravity brain entry");
        return true;
      } });
      fs.renameSync(copy, targetBrain);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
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
    for (const { id } of sessions) counts[await copySession(legacyHome, targetHome, id)]++;
    const hooksCopied = migrateLegacyAntigravityHooks(nexusHome, legacyHome, targetHome, false);
    return { ...counts, hooksCopied };
  } finally {
    owner.close();
  }
}
