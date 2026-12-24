import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const scriptPath = path.join(repoRoot, "scripts/cli/ops/recall-tool.mjs");

function createSourceDb(dbPath:string,answer="I found it at /Users/example/workspace/demo/menu.txt") {
  const store=new SqliteStore(dbPath);
  applyTestMigrations(store);
  const repo=store.conversations;
  const identity={workspaceId:"ws-1",conversationId:"conv-1",actorId:"operator",requestId:"input"};
  repo.reserveSend({...identity,requestHash:"hash"});
  repo.acceptedSend({...identity,inputKey:"input",origin:"human",text:"Please remember the lunch URL https://example.com/menu",backendKind:"codex",backendSessionId:"thread-1",turnId:"turn-1",mode:"start"});
  repo.upsertOutput({...identity,generation:0,backendKind:"codex",backendSessionId:"thread-1",turnId:"turn-1",itemKey:"answer",sourceKey:"answer:initial",phase:"final",text:answer,mediaUrls:[]});
  repo.markTurn({workspaceId:"ws-1",backendKind:"codex",backendSessionId:"thread-1",turnId:"turn-1",status:"completed"});
  return store;
}

function runNode(args: string[]) {
  return execFileSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8"
  });
}

describe("recall-tool", () => {
  it("segments Japanese and reconciles unchanged, edited and deleted messages", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-incremental-"));
    try {
      const source = path.join(root, "source.db");
      const recall = path.join(root, "recall.db");
      const store=createSourceDb(source,"トークン効率を改善する");
      const ingest = () => JSON.parse(runNode(["import", "--sqlite-path", source, "--db", recall]));
      expect(ingest().changedSources).toBe(1);
      expect(ingest().changedSources).toBe(0);
      const found = JSON.parse(runNode(["search", "--db", recall, "--query", "トークン", "--role", "assistant"]));
      expect(found.count).toBe(1);
      const id = found.results[0].chunkId;
      const annotation = JSON.parse(runNode(["annotate", "--db", recall, "--chunk-id", id, "--state", "current", "--kind", "decision", "--project", root]));
      expect(annotation.annotation.state).toBe("current");
      expect(JSON.parse(runNode(["search", "--db", recall, "--query", "トークン", "--state", "current", "--project", root])).count).toBe(1);
      const context = JSON.parse(runNode(["context", "--db", recall, "--chunk-id", id]));
      expect(context.results).toHaveLength(2);
      store.conversations.upsertOutput({workspaceId:"ws-1",conversationId:"conv-1",generation:0,backendKind:"codex",backendSessionId:"thread-1",turnId:"turn-1",itemKey:"answer",sourceKey:"answer:revised",phase:"final",text:"トークン検索を改善する",mediaUrls:[]});
      expect(ingest().changedSources).toBe(1);
      expect(JSON.parse(runNode(["search", "--db", recall, "--query", "トークン"])).results[0].chunkId).toBe(id);
      store.conversations.delete("ws-1","conv-1",0);
      expect(ingest().deletedSources).toBe(1);
      expect(JSON.parse(runNode(["search", "--db", recall, "--query", "トークン"])).count).toBe(0);
      store.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("imports conversation history and returns provenance-aware search results", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-recall-"));
    const sourceDb = path.join(tempDir, "source.sqlite3");
    const recallDb = path.join(tempDir, "recall.sqlite3");
    createSourceDb(sourceDb).close();

    const importOutput = JSON.parse(runNode(["import", "--sqlite-path", sourceDb, "--db", recallDb]));
    expect(importOutput.success).toBe(true);
    expect(importOutput.sourceCount).toBe(1);
    expect(importOutput.chunkCount).toBe(2);

    const searchOutput = JSON.parse(runNode(["search", "--db", recallDb, "--query", "lunch"]));
    expect(searchOutput.success).toBe(true);
    expect(searchOutput.count).toBeGreaterThan(0);
    expect(searchOutput.results[0].conversationId).toBe("conv-1");
    expect(searchOutput.results[0].provenance.path).toBe(sourceDb);

    const recentOutput = JSON.parse(runNode(["recent", "--db", recallDb, "--conversation-id", "conv-1", "--limit", "5"]));
    expect(recentOutput.success).toBe(true);
    expect(recentOutput.count).toBe(2);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});
