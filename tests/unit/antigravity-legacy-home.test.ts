import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrateAntigravityHome } from "../../src/backends/antigravity/legacy-home.js";
import { acquireRuntimeOwner } from "../../src/storage/runtime-owner.js";

it("copies only bound conversations and their brain trees, preserves destinations, and cleans only owned files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-agy-migration-"));
  const osHome = path.join(root, "home");
  const nexusHome = path.join(root, "nexus");
  const sqlitePath = path.join(nexusHome, "nexus.sqlite");
  const userRoot = path.join(nexusHome, "user");
  const legacy = path.join(osHome, ".gemini");
  const target = path.join(nexusHome, ".gemini");
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const nativeDb = (home: string, id: string) => path.join(home, "antigravity-cli", "conversations", id + ".db");
  const brain = path.join("antigravity-cli", "brain", "bound", ".system_generated", "logs", "transcript.jsonl");
  try {
    fs.mkdirSync(nexusHome);
    const db = new DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE conversation_backend_sessions (backend_kind TEXT, backend_session_id TEXT);
      CREATE TABLE conversation_turns (backend_kind TEXT, backend_session_id TEXT);
      INSERT INTO conversation_backend_sessions VALUES ('antigravity','bound'), ('codex','personal');
      INSERT INTO conversation_turns VALUES ('antigravity','bound'), ('antigravity','missing');
    `);
    db.close();
    for (const [id, message] of [["bound", "old history"], ["personal", "private history"]]) {
      const file = nativeDb(legacy, id!);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const native = new DatabaseSync(file);
      native.exec("CREATE TABLE history (message TEXT)");
      native.prepare("INSERT INTO history VALUES (?)").run(message!);
      native.close();
    }
    write(path.join(legacy, brain), "transcript\n");
    const cli = path.join(legacy, "antigravity-cli");
    const targetCli = path.join(target, "antigravity-cli");
    // Relative, dangling, absolute and outward links are kept as written and never followed.
    write(path.join(cli, "outside", "secret"), "outside content");
    const links = { dir: "logs", dangling: "../nowhere", absolute: path.join(cli, "outside"), outward: "../../outside/secret" };
    for (const [name, value] of Object.entries(links)) {
      fs.symlinkSync(value, path.join(cli, "brain", "bound", ".system_generated", name));
    }
    write(path.join(cli, "annotations", "bound.pbtxt"), "title");
    write(path.join(cli, "annotations", "personal.pbtxt"), "private title");
    for (const id of ["child", "grandchild"]) {
      fs.copyFileSync(nativeDb(legacy, "personal"), nativeDb(legacy, id));
      write(path.join(cli, "brain", id, "note"), id);
    }
    const summaries = new DatabaseSync(path.join(cli, "conversation_summaries.db"));
    summaries.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT,
        parent_conversation_id TEXT NOT NULL DEFAULT '', spawner_conversation_id TEXT NOT NULL DEFAULT '');
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, user_body);
      INSERT INTO conversation_summaries VALUES ('bound','kept title','',''), ('child','child title','bound',''),
        ('grandchild','grandchild title','','child'), ('personal','private title','','');
      INSERT INTO conversations_fts VALUES ('bound','keptword'), ('personal','privateword');
    `);
    summaries.close();
    write(path.join(legacy, "antigravity-cli", "settings.json"), "personal settings");
    const personalPlugin = path.join(legacy, "config", "plugins", "personal", "plugin.json");
    const plugin = path.join(legacy, "config", "plugins", "nexus-interactive");
    write(personalPlugin, "personal plugin");
    write(path.join(plugin, ".nexus-owner"), path.resolve(userRoot) + "\n");
    write(path.join(plugin, ".nexus-files"), "plugin.json\n");
    write(path.join(plugin, "plugin.json"), "{}");
    const input = { nexusHome, osHome, sqlitePath, userRoot, cleanup: false };
    const owner = acquireRuntimeOwner(sqlitePath);
    try {
      await expect(migrateAntigravityHome(input)).rejects.toThrow("runtime_database_already_owned");
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      owner.close();
    }
    expect(await migrateAntigravityHome(input)).toEqual({ copied: 1, present: 0, missing: 1,
      subagents: { copied: 2, present: 0, missing: 0 }, summaries: 3, hooksCopied: false });
    for (const [name, value] of Object.entries(links)) {
      expect(fs.readlinkSync(path.join(targetCli, "brain", "bound", ".system_generated", name))).toBe(value);
    }
    expect(fs.existsSync(path.join(targetCli, "outside"))).toBe(false);
    expect(fs.readFileSync(path.join(targetCli, "annotations", "bound.pbtxt"), "utf8")).toBe("title");
    expect(fs.existsSync(path.join(targetCli, "annotations", "personal.pbtxt"))).toBe(false);
    expect(fs.readFileSync(path.join(targetCli, "brain", "grandchild", "note"), "utf8")).toBe("grandchild");
    const index = path.join(targetCli, "conversation_summaries.db");
    expect(fs.readFileSync(index).includes("private")).toBe(false);
    const listed = new DatabaseSync(index);
    expect(listed.prepare("SELECT conversation_id FROM conversations_fts WHERE conversations_fts MATCH 'keptword'").all())
      .toEqual([{ conversation_id: "bound" }]);
    // A later run adds only rows the destination does not have.
    listed.exec("UPDATE conversation_summaries SET title = 'newer' WHERE conversation_id = 'bound'");
    listed.exec("DELETE FROM conversation_summaries WHERE conversation_id = 'child'");
    listed.close();
    expect(fs.readFileSync(path.join(target, brain), "utf8")).toBe("transcript\n");
    expect(fs.existsSync(nativeDb(legacy, "bound"))).toBe(true);
    expect(fs.existsSync(nativeDb(target, "personal"))).toBe(false);
    expect(fs.existsSync(path.join(target, "antigravity-cli", "settings.json"))).toBe(false);
    const copied = new DatabaseSync(nativeDb(target, "bound"));
    expect(copied.prepare("SELECT message FROM history").get()).toEqual({ message: "old history" });
    copied.exec("UPDATE history SET message = 'new history'");
    copied.close();
    expect(await migrateAntigravityHome(input)).toMatchObject({ copied: 0, present: 1, missing: 1, summaries: 1 });
    const merged = new DatabaseSync(index, { readOnly: true });
    expect(merged.prepare("SELECT title FROM conversation_summaries WHERE conversation_id IN ('bound','child') ORDER BY conversation_id").all())
      .toEqual([{ title: "newer" }, { title: "child title" }]);
    merged.close();
    const confirmed = new DatabaseSync(nativeDb(target, "bound"), { readOnly: true });
    expect(confirmed.prepare("SELECT message FROM history").get()).toEqual({ message: "new history" });
    confirmed.close();

    write(path.join(plugin, "user-file"), "keep");
    await expect(migrateAntigravityHome({ ...input, cleanup: true })).rejects.toThrow("unmanaged files");
    expect(fs.readFileSync(path.join(plugin, "user-file"), "utf8")).toBe("keep");
    fs.rmSync(path.join(plugin, "user-file"));
    expect(await migrateAntigravityHome({ ...input, cleanup: true })).toEqual({ hooksRemoved: false, pluginRemoved: true });
    expect(await migrateAntigravityHome({ ...input, cleanup: true })).toEqual({ hooksRemoved: false, pluginRemoved: false });
    expect(fs.readFileSync(personalPlugin, "utf8")).toBe("personal plugin");
    expect(fs.existsSync(nativeDb(legacy, "bound"))).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("names the entry it cannot copy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-agy-entry-"));
  try {
    const nexusHome = path.join(root, "nexus");
    const cli = path.join(root, "home", ".gemini", "antigravity-cli");
    const sqlitePath = path.join(nexusHome, "nexus.sqlite");
    fs.mkdirSync(path.join(cli, "conversations"), { recursive: true });
    fs.mkdirSync(path.join(cli, "brain", "bound"), { recursive: true });
    fs.mkdirSync(nexusHome);
    new DatabaseSync(path.join(cli, "conversations", "bound.db")).close();
    const db = new DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE conversation_backend_sessions (backend_kind TEXT, backend_session_id TEXT);
      CREATE TABLE conversation_turns (backend_kind TEXT, backend_session_id TEXT);
      INSERT INTO conversation_turns VALUES ('antigravity','bound');
    `);
    db.close();
    const pipe = path.join(cli, "brain", "bound", "pipe");
    execFileSync("mkfifo", [pipe]);
    await expect(migrateAntigravityHome({ nexusHome, osHome: path.join(root, "home"), sqlitePath,
      userRoot: path.join(nexusHome, "user"), cleanup: false })).rejects.toThrow(pipe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
