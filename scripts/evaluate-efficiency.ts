import fs from "node:fs";
import { z } from "zod";
import { compareEfficiencyRuns, efficiencyRunSchema } from "../src/evaluation/efficiency.js";

const file = process.argv[2];
if (!file) throw new Error("Usage: pnpm efficiency:evaluate <paired-runs.json>");
const runs = z.array(efficiencyRunSchema).parse(JSON.parse(fs.readFileSync(file, "utf8")));
for (const run of runs) if (!fs.existsSync(run.artifact)) throw new Error(`Missing evidence artifact: ${run.artifact}`);
const results = compareEfficiencyRuns(runs);
console.log(JSON.stringify({ results, qualityGatePassed: results.every(row => row.candidatePassed && !row.regression) }));
if (results.some(row => row.regression || !row.candidatePassed)) process.exitCode = 1;
