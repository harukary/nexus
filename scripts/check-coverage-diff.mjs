#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const COVERAGE_PATH = path.resolve("coverage/coverage-summary.json");
const BASELINE_PATH = path.resolve(".coverage-baseline/baseline-summary.json");

function loadJson(file) {
  if (!fs.existsSync(file)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const current = loadJson(COVERAGE_PATH);
if (!current) {
  console.error(`missing ${COVERAGE_PATH}; run "pnpm test:coverage" first`);
  process.exit(2);
}

const baseline = loadJson(BASELINE_PATH);
const args = new Set(process.argv.slice(2));
const updateBaseline = args.has("--update-baseline");

if (updateBaseline || !baseline) {
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2));
  console.log(`baseline ${baseline ? "updated" : "initialized"} at ${path.relative(process.cwd(), BASELINE_PATH)}`);
  process.exit(0);
}

const TOLERANCE_PCT = 0.5;

const dropped = [];
function compareTotal(key) {
  const cur = current.total?.[key]?.pct;
  const base = baseline.total?.[key]?.pct;
  if (typeof cur !== "number" || typeof base !== "number") return;
  if (cur + TOLERANCE_PCT < base) {
    dropped.push({ scope: "total", key, baseline: base, current: cur });
  }
}
compareTotal("lines");
compareTotal("branches");
compareTotal("statements");
compareTotal("functions");

if (dropped.length === 0) {
  console.log("coverage gate ok (no drop vs baseline)");
  process.exit(0);
}

console.error("coverage dropped vs baseline:");
for (const d of dropped) {
  console.error(`  ${d.scope}.${d.key}: baseline=${d.baseline.toFixed(2)}% -> current=${d.current.toFixed(2)}%`);
}
console.error('hint: write tests to cover the new gap, then run "pnpm test:coverage" again.');
console.error('hint: if the drop is intentional, run "node scripts/check-coverage-diff.mjs --update-baseline".');
process.exit(1);
