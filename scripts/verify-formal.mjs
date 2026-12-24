import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { resolveTlcJar } from "./lib/formal-tool.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const formalRoot = path.join(root, "tests/formal");
const manifestPath = path.join(formalRoot, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const cache = path.join(root, "tmp/formal");
const args = process.argv.slice(2);
let modelId, mode = "all";
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--model" && args[i + 1] && !args[i + 1].startsWith("--") && !modelId) modelId = args[++i];
  else if (["--gate", "--check-sync", "--record-sync"].includes(arg) && mode === "all") mode = arg.slice(2);
  else throw new Error("Usage: pnpm verify:formal [--model ID] [--gate | --check-sync | --record-sync]");
}
if (mode === "record-sync" && !modelId) throw new Error("--record-sync requires one explicitly reviewed --model ID");
const selected = manifest.models.filter(model => !modelId || model.id === modelId);
if (!selected.length) throw new Error("Unknown formal model: " + modelId);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const relative = (model, file) => path.posix.join("tests/formal", model.id, file);

// Fingerprint the reviewed source contents, actual model/configuration, and
// contract/assumption metadata, not just HEAD. This detects uncommitted changes
// and avoids a self-referential commit hash when recording the review.
function fingerprint(model) {
  const { reviewedCommit: _commit, fingerprint: _fingerprint, ...contract } = model;
  const files = [...new Set([
    ...model.sources.map(source => source.path),
    relative(model, model.module),
    ...model.cases.map(test => relative(model, test.config))
  ])].sort();
  return hash(JSON.stringify({
    contract, tool: manifest.tool,
    files: files.map(file => [file, hash(readFileSync(path.join(root, file)))])
  }));
}

function inspectSync(model) {
  try {
    const actual = fingerprint(model);
    if (!model.reviewedCommit || model.fingerprint !== actual) {
      console.error("STALE " + model.id + " — source/model contract changed or has not been reviewed");
      return false;
    }
    console.log("SYNC " + model.id + " — reviewed against " + model.reviewedCommit.slice(0, 12));
    return true;
  } catch (error) {
    console.error("BLOCKED " + model.id + " — " + error.message);
    return false;
  }
}

// Require the exact expected property and TLC exit category. Parse/config,
// timeout and internal errors must never count as a negative control.
function matchesExpected(test, result, output, config) {
  if (result.error || result.signal) return false;
  if (test.expect === "pass") return result.status === 0 && /Model checking completed\. No error has been found\./.test(output);
  if (test.expect === "simulation") {
    const completed = [...output.matchAll(/(\d+) states checked, (\d+) traces generated/g)].at(-1);
    return result.status === 0 && Number(completed?.[2]) === test.simulation.traces
      && output.includes("Simulation using seed " + test.simulation.seed + " and aril");
  }
  if (test.expect === "invariant") return result.status === 12 && output.includes("Invariant " + test.property + " is violated.");
  if (test.expect === "temporal") {
    const declarations = [...config.matchAll(/^\s*PROPERTY\s+(\w+)\s*$/gm)];
    return result.status === 13 && declarations.length === 1 && declarations[0][1] === test.property
      && output.includes("Temporal property " + test.property + " was violated.");
  }
  return false;
}

function runCase(model, test, jar, resultDir) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "nexus-tlc-"));
  try {
    const sourceDir = path.join(formalRoot, model.id);
    copyFileSync(path.join(sourceDir, model.module), path.join(scratch, model.module));
    const config = readFileSync(path.join(sourceDir, test.config), "utf8");
    writeFileSync(path.join(scratch, test.config), config);
    const simulation = test.simulation;
    if (simulation && (![simulation.traces, simulation.depth].every(n => Number.isSafeInteger(n) && n > 0)
      || !Number.isSafeInteger(simulation.seed) || test.kind !== "simulation" || test.expect !== "simulation")) {
      throw new Error("Invalid simulation case: " + test.id);
    }
    if (test.kind === "simulation" && !simulation) throw new Error("Missing simulation bounds: " + test.id);
    const result = spawnSync("java", [
      "-Xmx512m", "-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "1",
      "-config", test.config,
      ...(simulation ? ["-seed", String(simulation.seed), "-depth", String(simulation.depth), "-simulate", "num=" + simulation.traces] : []),
      model.module
    ], { cwd: scratch, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "") + "\n" + (result.error?.message ?? "");
    const log = path.join(resultDir, model.id + "." + test.id + ".log");
    writeFileSync(log, output);
    const matched = matchesExpected(test, result, output, config);
    const summary = simulation ? output.match(/\d+ states checked, \d+ traces generated[^\n]*/g)?.at(-1)
      : output.match(/\d+ states generated, \d+ distinct states found[^\n]*/g)?.at(-1);
    const label = !matched ? (result.error || result.signal ? "BLOCKED" : "UNEXPECTED")
      : test.kind === "negative" ? "NEGATIVE_CONTROL_DETECTED"
      : test.kind === "known-violation" ? "VIOLATION (known #" + test.issue + ")"
      : test.kind === "design" ? "DESIGN_PASS (not shipped behavior)"
      : test.kind === "simulation" ? "SIMULATION_PASS (sampled safety traces)" : "PASS (bounded model)";
    console.log(label + " " + model.id + "/" + test.id + (summary ? " — " + summary : ""));
    if (test.expect !== "pass" || !matched) console.log("  Evidence: " + path.relative(root, log));
    if (!matched) console.error(output.split("\n").filter(Boolean).slice(-12).join("\n"));
    return matched;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  if (mode !== "record-sync") {
    const sync = selected.map(inspectSync).every(Boolean);
    if (!sync) { process.exitCode = 2; return; }
  }
  if (mode === "check-sync") return;
  const cases = selected.flatMap(model => model.cases.map(test => ({ model, test })));
  const activeCases = mode === "gate" ? cases.filter(({ test }) => test.kind === "gate" || test.kind === "negative") : cases;
  for (const { model, test } of cases) {
    if (!activeCases.some(item => item.test === test)) {
      console.log("NOT IN GATE " + model.id + "/" + test.id +
        (test.kind === "known-violation" ? " — known violation #" + test.issue : test.kind === "extended" ? " — expanded bounds" : test.kind === "simulation" ? " — sampled safety traces" : " — proposed design"));
    }
  }
  if (!activeCases.length) {
    if (mode !== "gate") throw new Error("No verification cases selected");
    return;
  }
  const jar = await resolveTlcJar(manifest, cache, process.env.TLA2TOOLS_JAR);
  mkdirSync(cache, { recursive: true });
  const resultDir = mkdtempSync(path.join(cache, "results-"));
  const before = new Map(selected.map(model => [model.id, fingerprint(model)]));
  const ok = activeCases.map(({ model, test }) => runCase(model, test, jar, resultDir)).every(Boolean);
  if (!ok || selected.some(model => before.get(model.id) !== fingerprint(model))) {
    console.error("Verification failed or reviewed inputs changed during execution.");
    process.exitCode = 1;
    return;
  }
  if (mode === "record-sync") {
    const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
    if (git.status !== 0 || !/^[a-f0-9]{40}$/.test(git.stdout.trim())) throw new Error("Cannot record review base commit");
    const model = selected[0];
    model.reviewedCommit = git.stdout.trim();
    model.fingerprint = before.get(model.id);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log("RECORDED " + model.id + " — assumes the implementation/model mapping was explicitly reviewed");
  } else if (activeCases.some(({ test }) => test.kind === "known-violation")) {
    // Reproducing a real, tracked counterexample is not a passing verification.
    process.exitCode = 1;
  }
}
main().catch(error => { console.error("BLOCKED — " + error.message); process.exitCode = 2; });
