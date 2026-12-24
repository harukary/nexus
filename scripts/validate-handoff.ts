import fs from "node:fs";
import { taskHandoffSchema } from "../src/goals/handoff.js";
import { observeGoalProgress, groupCompletionEvidence } from "../src/goals/continuation-observation.js";
const file = process.argv[2];
if (!file) throw new Error("usage: pnpm handoff:validate <file> [previous-handoff.json]");
const state = taskHandoffSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
for (const item of state.completed) if (!fs.existsSync(item.path)) throw new Error(`missing evidence artifact: ${item.path}`);
const previousFile = process.argv[3];
const progress = previousFile ? observeGoalProgress(taskHandoffSchema.parse(JSON.parse(fs.readFileSync(previousFile, "utf8"))), state) : null;
console.log(JSON.stringify({ valid: true, objective: state.objective, completed: state.completed.length, remaining: state.remaining.length,
  jobs: groupCompletionEvidence(state.jobs), progress, sourceRevision: state.sourceRevision }));
