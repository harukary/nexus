import fs from "node:fs";
import { z } from "zod";
import { rankEmbeddings, retrievalScore } from "../src/evaluation/efficiency.js";

const file = process.argv[2];
if (!file) throw new Error("Usage: pnpm retrieval:evaluate <labelled-embeddings.json>");
const schema = z.object({ model: z.string().min(1), revision: z.string().min(1), k: z.number().int().positive(),
  items: z.array(z.object({ id: z.string(), vector: z.array(z.number()) })).min(1),
  queries: z.array(z.object({ id: z.string(), vector: z.array(z.number()), relevant: z.array(z.string()).min(1), lexical: z.array(z.string()) })).min(1) });
const data = schema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
const items = data.queries.map(query => {
  const ranked = rankEmbeddings(query.vector, data.items).map(row => row.id);
  return { id: query.id, lexical: retrievalScore(query.lexical, query.relevant, data.k), semantic: retrievalScore(ranked, query.relevant, data.k) };
});
console.log(JSON.stringify({ model: data.model, revision: data.revision, k: data.k, items,
  regressions: items.filter(row => row.semantic.recallAtK < row.lexical.recallAtK).map(row => row.id),
  productionEnabled: false }));
