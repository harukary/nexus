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
    expect(await migrateAntigravityHome(input)).toEqual({ copied: 1, present: 0, missing: 1, hooksCopied: false });
    expect(fs.readFileSync(path.join(target, brain), "utf8")).toBe("transcript\n");
    expect(fs.existsSync(nativeDb(legacy, "bound"))).toBe(true);
    expect(fs.existsSync(nativeDb(target, "personal"))).toBe(false);
    expect(fs.existsSync(path.join(target, "antigravity-cli", "settings.json"))).toBe(false);
    const copied = new DatabaseSync(nativeDb(target, "bound"));
    expect(copied.prepare("SELECT message FROM history").get()).toEqual({ message: "old history" });
    copied.exec("UPDATE history SET message = 'new history'");
    copied.close();
    expect(await migrateAntigravityHome(input)).toMatchObject({ copied: 0, present: 1, missing: 1 });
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
