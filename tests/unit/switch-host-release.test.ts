import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeSwitchSequence,
  inspectMigrationDiff,
  parseSwitchArgs,
  validateSwitchPaths
// @ts-expect-error JS script module without declaration file
} from "../../scripts/switch-host-release.mjs";

const tempDirs: string[] = [];

function makeRuntimeLayout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-switch-test-"));
  tempDirs.push(base);
  const home = path.join(base, "home");
  const releases = path.join(home, "runtime", "releases");
  const oldRelease = path.join(releases, "old-rel");
  const newRelease = path.join(releases, "new-rel");
  for (const dir of [oldRelease, newRelease]) {
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "bin", "nexusctl"), "#!/usr/bin/env bash\n");
    fs.writeFileSync(path.join(dir, "scripts", "runtime-release.mjs"), "");
  }
  const current = path.join(home, "runtime", "current");
  fs.symlinkSync(oldRelease, current);
  return { home, oldRelease, newRelease, current };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("switch-host-release", () => {
  const rev = "a".repeat(40);

  it("parses valid arguments and enforces confirm/sha/delay constraints", () => {
    expect(parseSwitchArgs(["/tmp/rel", "--revision", rev, "--delay", "3", "--confirm", "true"])).toMatchObject({
      candidate: "/tmp/rel",
      revision: rev,
      delaySeconds: 3,
      runWorker: false
    });
    expect(() => parseSwitchArgs(["/tmp/rel", "--revision", rev])).toThrow("confirm_true_required");
    expect(() => parseSwitchArgs(["/tmp/rel", "--revision", "short", "--confirm", "true"])).toThrow("invalid_candidate_or_revision");
    expect(() => parseSwitchArgs(["/tmp/rel", "--revision", rev, "--delay", "99", "--confirm", "true"])).toThrow("invalid_delay");
  });

  it("validates that candidate is inside runtime/releases and differs from active", () => {
    const { home, oldRelease, newRelease } = makeRuntimeLayout();
    const resolved = validateSwitchPaths({ home, candidate: newRelease, expected: oldRelease });
    expect(resolved.candidateAbs).toBe(fs.realpathSync(newRelease));
    expect(resolved.expectedAbs).toBe(fs.realpathSync(oldRelease));
    expect(() => validateSwitchPaths({ home, candidate: oldRelease, expected: oldRelease })).toThrow("candidate_already_active");
    expect(() => validateSwitchPaths({ home, candidate: os.tmpdir(), expected: oldRelease })).toThrow("candidate_outside_releases");
  });

  it("runs check -> stop -> activate -> ensure in order and records status", () => {
    const { home, oldRelease, newRelease, current } = makeRuntimeLayout();
    const statusFile = path.join(home, "logs", "switch-release-latest.json");
    const calls: string[] = [];
    const result = executeSwitchSequence(
      {
        homeAbs: fs.realpathSync(home),
        candidateAbs: fs.realpathSync(newRelease),
        expectedAbs: fs.realpathSync(oldRelease),
        currentLink: current,
        revision: rev,
        delaySeconds: 0,
        statusFile
      },
      {
        sleep: () => undefined,
        exec: (cmd: string, args: string[]) => {
          calls.push(`${cmd} ${args.join(" ")}`);
        }
      }
    );
    expect(result.status).toBe("succeeded");
    expect(calls).toHaveLength(4);
    expect(calls[0]).toContain("runtime-release.mjs check");
    expect(calls[1]).toContain("old-rel/bin/nexusctl stop");
    expect(calls[2]).toContain("new-rel/scripts/runtime-release.mjs activate");
    expect(calls[3]).toContain("new-rel/bin/nexusctl ensure");
    expect(JSON.parse(fs.readFileSync(statusFile, "utf8")).status).toBe("succeeded");
  });

  it("stops before activate when drain/stop fails", () => {
    const { home, oldRelease, newRelease, current } = makeRuntimeLayout();
    const statusFile = path.join(home, "logs", "switch-release-latest.json");
    const calls: string[] = [];
    expect(() =>
      executeSwitchSequence(
        {
          homeAbs: fs.realpathSync(home),
          candidateAbs: fs.realpathSync(newRelease),
          expectedAbs: fs.realpathSync(oldRelease),
          currentLink: current,
          revision: rev,
          delaySeconds: 0,
          statusFile
        },
        {
          sleep: () => undefined,
          exec: (cmd: string, args: string[]) => {
            calls.push(`${cmd} ${args.join(" ")}`);
            if (args[0] === "stop") throw new Error("busy_drain");
          }
        }
      )
    ).toThrow("busy_drain");
    expect(calls).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(statusFile, "utf8"))).toMatchObject({
      status: "failed",
      step: "stop",
      error: "busy_drain"
    });
  });

  it.each([
    { failing: "check", expectedCalls: ["check"] },
    { failing: "activate", expectedCalls: ["check", "stop", "activate", "ensure"] }
  ])("keeps the previous Host available when $failing fails", ({ failing, expectedCalls }) => {
    const { home, oldRelease, newRelease, current } = makeRuntimeLayout();
    const statusFile = path.join(home, "logs", "switch-release-latest.json");
    const calls: Array<{ cmd: string; action: string }> = [];
    expect(() =>
      executeSwitchSequence(
        {
          homeAbs: fs.realpathSync(home),
          candidateAbs: fs.realpathSync(newRelease),
          expectedAbs: fs.realpathSync(oldRelease),
          currentLink: current,
          revision: rev,
          delaySeconds: 0,
          statusFile
        },
        {
          sleep: () => undefined,
          exec: (cmd: string, args: string[]) => {
            const action = args[0]!.endsWith("runtime-release.mjs") ? args[1]! : args[0]!;
            calls.push({ cmd, action });
            if (action === failing) throw new Error("host_package_platform_mismatch");
          }
        }
      )
    ).toThrow("host_package_platform_mismatch");
    expect(calls.map(call => call.action)).toEqual(expectedCalls);
    if (failing === "activate") expect(calls.at(-1)!.cmd).toContain("old-rel/bin/nexusctl");
    expect(JSON.parse(fs.readFileSync(statusFile, "utf8"))).toMatchObject({ status: "failed", step: failing });
  });

  it("reports schema migration additions, removals, and modifications with downgrade warning", () => {
    const { home, oldRelease, newRelease, current } = makeRuntimeLayout();
    const writeMig = (root: string, name: string, sql: string) => {
      const dir = path.join(root, "src", "storage", "migrations");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), sql);
    };
    writeMig(oldRelease, "001_init.sql", "CREATE TABLE a(id INT);");
    writeMig(oldRelease, "002_extra.sql", "CREATE TABLE b(id INT);");
    writeMig(newRelease, "001_init.sql", "CREATE TABLE a(id INT, x INT);");
    writeMig(newRelease, "003_new.sql", "CREATE TABLE c(id INT);");

    const diff = inspectMigrationDiff(oldRelease, newRelease);
    expect(diff).toEqual({
      added: ["003_new.sql"],
      removed: ["002_extra.sql"],
      modified: ["001_init.sql"],
      downgradeWarning: true,
    });

    const logs: string[] = [];
    const warnings: string[] = [];
    const statusFile = path.join(home, "logs", "switch-release-latest.json");
    const done = executeSwitchSequence(
      {
        homeAbs: fs.realpathSync(home),
        candidateAbs: fs.realpathSync(newRelease),
        expectedAbs: fs.realpathSync(oldRelease),
        currentLink: current,
        revision: rev,
        delaySeconds: 0,
        statusFile,
      },
      {
        sleep: () => undefined,
        exec: () => undefined,
        log: (msg: string) => logs.push(msg),
        warn: (msg: string) => warnings.push(msg),
      }
    );
    expect(done.migrations).toEqual(diff);
    expect(logs.some((line) => line.includes("schema_migrations_diff"))).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("WARNING: schema_migrations differ incompatibly");
    expect(JSON.parse(fs.readFileSync(statusFile, "utf8")).migrations).toEqual(diff);
  });
});
