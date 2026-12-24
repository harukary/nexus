import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
// @ts-expect-error Shared runtime Skill implementation is JavaScript.
import { normalizeSearchText, literalSearchQuery } from "../scripts/cli/lib/recall-search.mjs";

const corpus = [
  { id: "goal", text: "トークン予算を削除する", query: "トークン" },
  { id: "quota", text: "利用量の残り10%で停止する", query: "利用" },
  { id: "recall", text: "日本語検索を改善する", query: "検索" },
  { id: "browser", text: "画面のボタンを確認する", query: "ボタン" },
  { id: "english", text: "Preserve MCP resource payloads", query: "resource" },
  { id: "mixed", text: "goal継続の前にusageを確認する", query: "usage" }
];
const results = ["baseline", "candidate"].map(variant => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE chunks USING fts5(id UNINDEXED, text, tokenize='unicode61')");
    const started = performance.now();
    const insert = db.prepare("INSERT INTO chunks VALUES (?, ?)");
    for (const row of corpus) insert.run(row.id, variant === "candidate" ? normalizeSearchText(row.text) : row.text);
    const items = corpus.map(row => {
      const query = variant === "candidate" ? literalSearchQuery(row.query) : `"${row.query}"`;
      const ids = db.prepare("SELECT id FROM chunks WHERE chunks MATCH ? ORDER BY bm25(chunks) LIMIT 5").all(query).map(hit => hit.id);
      return { id: row.id, passed: ids.includes(row.id), retrieved: ids };
    });
    return { variant, passed: items.filter(row => row.passed).length, count: items.length, durationMs: performance.now() - started, items };
  } finally { db.close(); }
});
console.log(JSON.stringify({ scope: "Local SQLite lexical retrieval fixtures, not real-model task success", results }));
if (results[1]!.passed !== corpus.length) process.exitCode = 1;
