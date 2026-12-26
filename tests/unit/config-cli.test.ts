import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const cleanup: string[] = [];

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-cli-"));
  cleanup.push(dir);
  return dir;
}

function measureConfigCliSubprocess(): number {
  const home = tempHome();
  const started = performance.now();
  const result = spawnSync("pnpm", ["exec", "tsx", "scripts/config-cli.ts", "--help"], {
    cwd: repoRoot,
    env: { ...process.env, NEXUS_HOME: home },
    encoding: "utf8",
    timeout: 30_000
  });
  if (result.error) {
    throw new Error(`config CLI calibration failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`config CLI calibration exited with status ${result.status}: ${result.stderr}`);
  }
  return Math.max(1, Math.ceil(performance.now() - started));
}

const measuredSubprocessMs = measureConfigCliSubprocess();
const subprocessTimeoutMs = Math.max(10_000, measuredSubprocessMs * 4);
const testTimeoutMs = Math.max(20_000, measuredSubprocessMs * 16);

function run(home: string, args: string[]) {
  const result = spawnSync("pnpm", ["exec", "tsx", "scripts/config-cli.ts", ...args], {
    cwd: repoRoot,
    env: { ...process.env, NEXUS_HOME: home },
    encoding: "utf8",
    timeout: subprocessTimeoutMs
  });
  if (result.error) {
    throw new Error(`config CLI subprocess failed for ${args.join(" ")}: ${result.error.message}`);
  }
  return result;
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("config CLI", () => {
  it("initializes the safe template and validates it", () => {
    const home = tempHome();
    expect(run(home, ["init"]).status).toBe(0);
    expect(run(home, ["validate"]).status).toBe(0);
    const summary = JSON.parse(run(home, ["show"]).stdout);
    expect(summary.config.features).toMatchObject({
      enabled: expect.arrayContaining(["browser", "cron"]),
    });
    const config = JSON.parse(run(home, ["show", "--full"]).stdout).config;
    expect(config.features.cron).toBe(true);
    expect(JSON.parse(run(home, ["explain","features.cron"]).stdout).restartRequired).toBe(false);
    expect(config.backends.default).toBe("claude");
    expect(config.backends.claude).toMatchObject({enabled:true,model:"claude-sonnet-5-6"});
    expect(config.features).not.toHaveProperty("controlUi");
    expect(config.backends.codex.sandboxMode).toBe("workspace-write");
    expect(config.security).not.toHaveProperty("sandboxMode");
  }, testTimeoutMs);

  it("sets a nested value and reports disabled state with exit code 3", () => {
    const home = tempHome();
    expect(run(home, ["init"]).status).toBe(0);
    expect(run(home, ["set", "skills.overrides.browser", "disabled"]).status).toBe(0);
    expect(JSON.parse(run(home, ["get", "skills.overrides.browser"]).stdout)).toBe("disabled");
    expect(JSON.parse(run(home, ["set", "server.port", "19999"]).stdout).restartRequired).toBe(true);
    expect(run(home, ["rollback"]).status).toBe(0);
    expect(JSON.parse(run(home, ["get", "server.port"]).stdout)).toBe(18889);
    expect(run(home, ["is-skill-enabled", "browser"]).status).toBe(3);
  }, testTimeoutMs);

  it("requires explicit init before mutating config", () => {
    const home = tempHome();
    const result = run(home, ["set", "skills.overrides.browser", "disabled"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Run 'nexusctl config init'");
    expect(fs.existsSync(path.join(home, "config.jsonc"))).toBe(false);
  }, testTimeoutMs);

  it("enables and disables features and enables a Skill-owned feature", () => {
    const home = tempHome();
    expect(run(home, ["init"]).status).toBe(0);
    expect(run(home, ["feature-enable", "cron"]).status).toBe(0);
    let config = JSON.parse(run(home, ["show", "--full"]).stdout).config;
    expect(config.features).toMatchObject({ cron: true });

    expect(run(home, ["feature-disable", "cron"]).status).toBe(0);
    config = JSON.parse(run(home, ["show", "--full"]).stdout).config;
    expect(config.features.cron).toBe(false);

    expect(run(home, ["skill-enable", "mobile"]).status).toBe(0);
    config = JSON.parse(run(home, ["show", "--full"]).stdout).config;
    expect(config.features.mobile).toBe(true);
    expect(config.skills.overrides.mobile).toBe("auto");
    expect(run(home, ["is-skill-enabled", "mobile"]).status).toBe(0);
    expect(run(home, ["feature-requires-skill-reload", "mobile"]).status).toBe(0);
    expect(run(home, ["feature-requires-skill-reload", "cron"]).status).toBe(3);
  }, testTimeoutMs);
});
