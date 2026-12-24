import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const repo = process.cwd();
const rows: Array<{ path: string; bytes: number; digest: string }> = [];
const collect = (file: string): void => {
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) throw new Error(`Context symlink is unsupported: ${file}`);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(file).sort()) collect(path.join(file, name));
  } else if (["AGENTS.md", "USER.md", "SKILL.md", "developer-instructions.ts"].includes(path.basename(file))) {
    const content = fs.readFileSync(file);
    rows.push({ path: path.relative(repo, file), bytes: content.length, digest: createHash("sha256").update(content).digest("hex") });
  }
};
for (const file of ["AGENTS.md", "global/AGENTS.md", "global/skills", "src/server/developer-instructions.ts"]) collect(path.join(repo, file));
const args = process.argv.slice(2);
const previous: typeof rows = args.includes("--baseline-head") ? rows.flatMap(row => {
  try {
    const content = execFileSync("git", ["show", `HEAD:${row.path}`], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] });
    return [{ path: row.path, bytes: content.length, digest: createHash("sha256").update(content).digest("hex") }];
  } catch { return []; }
}) : [];
const maxIndex = args.indexOf("--max-growth-bytes");
const maxGrowth = maxIndex >= 0 ? Number(args[maxIndex + 1]) : null;
if (maxGrowth !== null && (!Number.isFinite(maxGrowth) || maxGrowth < 0 || !args.includes("--baseline-head"))) throw new Error("--max-growth-bytes requires a nonnegative value and --baseline-head");
const baseline = new Map(previous.map(row => [row.path, row]));
const files = rows.map(row => ({ ...row, deltaBytes: baseline.has(row.path) ? row.bytes - baseline.get(row.path)!.bytes : null }));
const totalGrowthBytes = rows.reduce((n, row) => n + row.bytes, 0) - previous.reduce((n, row) => n + row.bytes, 0);
console.log(JSON.stringify({ revision: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
  totalGrowthBytes: args.includes("--baseline-head") ? totalGrowthBytes : null,
  unit: "UTF-8 bytes; not tokenizer counts", alwaysLoadedBytes: rows.filter(row => !row.path.endsWith("SKILL.md")).reduce((n, row) => n + row.bytes, 0),
  skillBodyBytes: rows.filter(row => row.path.endsWith("SKILL.md")).reduce((n, row) => n + row.bytes, 0), files }));
if (maxGrowth !== null && totalGrowthBytes > maxGrowth) process.exitCode = 1;
