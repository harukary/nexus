import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ClaudeCliClient } from "../../src/backends/claude/client.js";
it("returns the actual fork ID and copies a local transcript without starting a Claude turn", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-fork-"));
  const sessionId = randomUUID(); const uuid = randomUUID();
  const dir = path.join(root, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const original = JSON.stringify({ type: "user", sessionId, uuid, parentUuid: null, cwd: process.cwd(), timestamp: new Date().toISOString(), message: { role: "user", content: "hello" } }) + "\n";
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), original);
  const client = new ClaudeCliClient({ command: "/no-llm-command", cwd: process.cwd(), env: { CLAUDE_HOME: root } });
  try {
    const fork = await client.forkThread({ sourceThreadId: sessionId });
    expect(fork.threadId).not.toBe(sessionId);
    const copy = fs.readFileSync(path.join(dir, `${fork.threadId}.jsonl`), "utf8");
    expect(copy).toContain("hello"); expect(copy).toContain(fork.threadId);
    expect(fs.readFileSync(path.join(dir, `${sessionId}.jsonl`), "utf8")).toBe(original);
  } finally { await client.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
