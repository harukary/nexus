import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const skillRoot = path.join(repoRoot, "global/skills/subagents");
const fixtures: string[] = [];
type Runner = "subagent-batch" | "parallel-exec";

function fixture() {
  // Keep fixtures outside global: context-sync tests copy that tree concurrently and must not see transient files.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sub01-test-"));
  fixtures.push(root);
  const bin = path.join(root, "bin");
  const cwd = path.join(root, "job-cwd");
  const output = path.join(root, "output");
  for (const dir of [bin, cwd, output]) fs.mkdirSync(dir);
  const prompt = path.join(root, "prompt.txt");
  const schema = path.join(root, "schema.json");
  const calls = path.join(root, "calls.txt");
  fs.writeFileSync(prompt, "fixture result\n");
  fs.writeFileSync(schema, "{}");
  const stub = `#!/usr/bin/env bash
set -eu
printf 'called\\n' >> "$STUB_CALLS"
output=""
prompt=""
while (( $# )); do
  case "$1" in
    -o) output="$2"; shift 2 ;;
    --prompt-file) prompt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "$prompt" ]]; then
  cat "$prompt"
else
  content=$(cat)
  if [[ -n "$output" ]]; then printf '%s\\n' "$content" > "$output"; fi
  printf '%s\\n' "$content"
fi
printf 'fixture log\\n' >&2
`;
  for (const name of ["codex", "nexus"]) {
    fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  }
  return { root, bin, cwd, output, prompt, schema, calls };
}

type Fixture = ReturnType<typeof fixture>;

function run(f: Fixture, runner: Runner, names: string[], outputs: string[] = []) {
  const jobs = path.join(f.root, "jobs.tsv");
  fs.writeFileSync(jobs, names.map((name, i) => (
    runner === "subagent-batch"
      ? [name, f.cwd, "codex:fixture", "high", "read-only", f.prompt]
      : [name, f.cwd, f.prompt, "read-only", f.schema, outputs[i] ?? ""]
  ).join("\t")).join("\n") + "\n");
  return spawnSync("bash", [
    path.join(skillRoot, "scripts", `${runner}.sh`),
    "--jobs", jobs, "--max-parallel", "2", "--poll-sec", "1",
    runner === "subagent-batch" ? "--output-dir" : "--log-dir", f.output,
  ], {
    cwd: f.root,
    env: {
      PATH: `${f.bin}:${process.env.PATH}`,
      NEXUS_BIN: path.join(f.bin, "nexus"),
      STUB_CALLS: f.calls,
    },
    encoding: "utf8",
    timeout: 10_000,
  });
}

function expectRejected(f: Fixture, result: ReturnType<typeof run>) {
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("output path collision:");
  expect(fs.existsSync(f.calls)).toBe(false);
}

afterEach(() => {
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("SUB-01 output destination preflight", () => {
  for (const runner of ["subagent-batch", "parallel-exec"] as const) {
    it(`${runner}: rejects sanitized name collisions before any launch or truncation`, () => {
      const f = fixture();
      const logDir = runner === "subagent-batch" ? path.join(f.output, "logs") : f.output;
      fs.mkdirSync(logDir, { recursive: true });
      const log = path.join(logDir, "a_b.log");
      fs.writeFileSync(log, "preserve me");
      expectRejected(f, run(f, runner, ["valid-first", "a/b", "a:b"]));
      expect(fs.readFileSync(log, "utf8")).toBe("preserve me");
    });

    it(`${runner}: preserves separate results and summaries for distinct jobs`, () => {
      const f = fixture();
      const result = run(f, runner, ["alpha", "beta"], ["alpha.out", "beta.out"]);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(2);
      for (const name of ["alpha", "beta"]) {
        const output = runner === "subagent-batch"
          ? path.join(f.output, "results", `${name}.out`)
          : path.join(f.root, `${name}.out`);
        const log = runner === "subagent-batch"
          ? path.join(f.output, "logs", `${name}.log`)
          : path.join(f.output, `${name}.log`);
        expect(fs.readFileSync(output, "utf8")).toBe("fixture result\n");
        expect(fs.readFileSync(log, "utf8")).toContain("fixture log");
      }
      const summary = fs.readFileSync(path.join(f.output, "summary.tsv"), "utf8");
      expect(summary.split("\n").slice(1, 3).map((row) => row.split("\t")[0]))
        .toEqual(["alpha", "beta"]);
      if (runner === "subagent-batch") {
        expect(JSON.parse(fs.readFileSync(path.join(f.output, "summary.json"), "utf8")))
          .toMatchObject({ total: 2, succeeded: 2, failed: 0 });
      }
    });
  }

  it.each(["identical", "relative", "symlink", "hardlink"])(
    "parallel-exec: rejects %s explicit output aliases",
    (kind) => {
      const f = fixture();
      const first = path.join(f.root, "shared.out");
      fs.writeFileSync(first, "preserve result");
      let second = first;
      if (kind === "relative") second = "./shared.out";
      if (kind === "symlink" || kind === "hardlink") {
        second = path.join(f.root, "alias.out");
        if (kind === "symlink") fs.symlinkSync(first, second);
        else fs.linkSync(first, second);
      }
      expectRejected(f, run(f, "parallel-exec", ["alpha", "beta"], [first, second]));
      expect(fs.readFileSync(first, "utf8")).toBe("preserve result");
    },
  );

  it.each(["alpha.log", "beta.log", "summary.tsv"])(
    "parallel-exec: rejects explicit output overlapping %s",
    (filename) => {
      const f = fixture();
      const target = path.join(f.output, filename);
      fs.writeFileSync(target, "preserve target");
      expectRejected(f, run(f, "parallel-exec", ["alpha", "beta"], [target]));
      expect(fs.readFileSync(target, "utf8")).toBe("preserve target");
    },
  );

  it("subagent-batch: rejects results aliased to the summary", () => {
    const f = fixture();
    const summary = path.join(f.output, "summary.json");
    fs.writeFileSync(summary, "preserve summary");
    fs.mkdirSync(path.join(f.output, "results"));
    fs.symlinkSync(summary, path.join(f.output, "results", "alpha.out"));
    expectRejected(f, run(f, "subagent-batch", ["alpha"]));
    expect(fs.readFileSync(summary, "utf8")).toBe("preserve summary");
  });

  it("parallel-exec: exits non-zero when any worker fails", () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.bin, "codex"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    const result = run(f, "parallel-exec", ["alpha"], ["alpha.out"]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("completed: ok=0 fail=1 total=1");
  });
});
