import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cli = path.resolve("scripts/cli/bitwarden/bitwarden-tool.mjs");
const marker = "SYNTHETIC_SECRET_MUST_NOT_ESCAPE";
let fixture: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  // Child cwd resolves symlinks (macOS /tmp -> /private/tmp); compare canonical paths.
  fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bw-priority-")));
  cwd = path.join(fixture, "workspace", "nexus");
  const home = path.join(fixture, "home");
  const app = path.join(fixture, "workspace", "app");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(home, "user", "config"), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(home, "user", "config", "workspace-secrets.json"), JSON.stringify({
    version: 1,
    workspaceRoot: path.join(fixture, "workspace"),
    repos: [{
      id: "app", repoPath: "app", mode: "project", description: "Synthetic fixture",
      sync: { runner: process.execPath, script: "sync.cjs", args: [marker] },
      mappings: [
        { bitwardenKey: "APP_KEY", envKey: "API_KEY", target: ".env", required: true },
        { bitwardenKey: "OPTIONAL_KEY", envKey: "OPTIONAL_KEY", target: ".env", required: false },
      ],
    }],
  }));
  fs.writeFileSync(path.join(app, "sync.cjs"), `
    console.log(${JSON.stringify(marker)});
    console.error(${JSON.stringify(marker)});
    process.exit(process.env.SYNC_FAIL === "true" ? 7 : 0);
  `);
  const bws = path.join(fixture, "bws");
  fs.writeFileSync(bws, `#!${process.execPath}
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(path.join(fixture, "bws-called"))}, "called");
    fs.appendFileSync(${JSON.stringify(path.join(fixture, "bws-args"))}, JSON.stringify(process.argv.slice(2)) + String.fromCharCode(10));
    const marker = ${JSON.stringify(marker)};
    console.error(marker);
    switch (fs.readFileSync(${JSON.stringify(path.join(fixture, "scenario"))}, "utf8")) {
      case "auth": console.log(marker); console.error("Unauthorized " + marker); process.exit(1);
      case "failure": console.log(marker); process.exit(9);
      case "invalid-json": console.log(marker); break;
      case "invalid-shape": console.log(JSON.stringify({ value: marker })); break;
      case "invalid-item": console.log(JSON.stringify([{ value: marker }])); break;
      case "empty": console.log("[]"); break;
      case "missing": console.log(JSON.stringify([{ key: "OTHER_KEY", id: "other-id", value: marker }])); break;
      case "duplicate": console.log(JSON.stringify([{ key: "APP_KEY", id: "a", value: marker }, { key: "APP_KEY", id: "b", value: marker }])); break;
      default: console.log(JSON.stringify([{ key: "APP_KEY", id: "fixture-id", value: marker, note: marker, extra: { value: marker } }]));
    }
  `, { mode: 0o700 });
  // No inherited credentials, profile, runtime home, or keychain account.
  env = {
    PATH: "/usr/bin:/bin", HOME: home, NEXUS_HOME: home, NEXUS_CONTEXT_HOME: home,
    BWS_ACCESS_TOKEN: "synthetic-access-token",
    BWS_CALLED: path.join(fixture, "bws-called"),
  };
});

afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

function configure(scenario = env.BWS_SCENARIO ?? "present") {
  fs.writeFileSync(path.join(fixture, "scenario"), scenario);
  const settings = scenario === "disabled" ? { provider: "local" } : {
    provider: "bitwarden",
    ...(scenario === "no-project" ? {} : { projectId: "fixture-project" }),
    executable: path.join(fixture, scenario === "no-executable" ? "absent-bws" : "bws"),
    accessToken: { source: "environment" }
  };
  fs.writeFileSync(path.join(env.NEXUS_HOME!, "config.jsonc"), JSON.stringify({ secrets: settings }));
}
function run(...args: string[]) {
  configure();
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.stdout + result.stderr).not.toContain(marker);
  expect(result.stderr).toBe("");
  return result;
}

describe("BW-01: public diagnostics and sync output", () => {
  it.each([false, true])("doctor allowlists output (json=%s)", (json) => {
    const result = run("doctor", ...(json ? ["--json"] : []));
    expect(result.status).toBe(0);
    if (json) {
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({ available: true, secretCount: 1, failure: null });
      expect(payload).not.toHaveProperty("secretItems");
    } else {
      expect(result.stdout).toContain("available: true");
      expect(result.stdout).toContain("secretCount: 1");
    }
  });

  for (const mode of [[], ["--verbose"], ["--json"]]) {
    it.each([false, true])(`suppresses helper streams and command arguments (${mode.join(" ") || "text"}, failed=%s)`, (failed) => {
      env.SYNC_FAIL = String(failed);
      const result = run("sync", "app", ...mode);
      expect(result.status).toBe(failed ? 1 : 0);
      if (mode.includes("--json")) {
        const [payload] = JSON.parse(result.stdout);
        expect(payload).toMatchObject({
          repo: "app", status: failed ? "failed" : "synced", exitCode: failed ? 7 : 0,
          scriptPath: path.join(fixture, "workspace", "app", "sync.cjs"),
        });
        for (const field of ["command", "output", "stdout", "stderr"]) expect(payload).not.toHaveProperty(field);
        if (failed) expect(payload.reason).toBe("sync_command_failed");
      } else {
        expect(result.stdout).toContain(failed ? "[app] failed" : "[app] synced");
        if (mode.includes("--verbose")) expect(result.stdout).toContain(`exitCode: ${failed ? 7 : 0}`);
      }
    });
  }
});

describe("BW-02: unavailable inventory is not missing inventory", () => {
  const failures = [
    ["auth", "bitwarden_auth_failed"],
    ["failure", "bitwarden_cli_failed"],
    ["invalid-json", "bitwarden_invalid_response"],
    ["invalid-shape", "bitwarden_invalid_response"],
    ["invalid-item", "bitwarden_invalid_response"],
    ["no-executable", "bitwarden_executable_not_found"],
    ["disabled", "bitwarden_disabled"],
    ["no-token", "bitwarden_access_token_missing"],
    ["no-project", "invalid_secret_settings"],
  ];
  // Inventory classification is shared by both commands and both renderers.
  // Exercise each failure once, then each public failure renderer separately.
  function unavailable(scenario: string, code: string, command: "check" | "doctor", json: boolean) {
    env.BWS_SCENARIO = scenario;
    if (scenario === "no-token") delete env.BWS_ACCESS_TOKEN;
    const result = run(command, ...(json ? ["--json"] : []));
    expect(result.status).toBe(2);
    if (json) {
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({ available: false, failure: { code } });
      expect(payload.failure).not.toHaveProperty("detail");
      expect(payload).not.toHaveProperty("secretItems");
      expect(payload).not.toHaveProperty("missingRequired");
      if (command === "doctor") expect(payload.secretCount).toBeNull();
      else expect(payload.status).toBe("unavailable");
    } else {
      expect(result.stdout).toContain(code);
      expect(result.stdout).not.toContain("missing required:");
      expect(result.stdout).not.toContain("[app] missing");
      expect(result.stdout).toContain(command === "doctor" ? "available: false" : "unavailable");
    }
    if (["no-executable", "disabled", "no-token", "no-project"].includes(scenario)) {
      expect(fs.existsSync(env.BWS_CALLED!)).toBe(false);
    }
  }

  it.each(failures)("classifies unavailable inventory: %s", (scenario, code) => {
    unavailable(scenario!, code!, "check", true);
  });

  it.each([["doctor", true], ["doctor", false], ["check", false]] as const)(
    "%s renders unavailable inventory without disclosure (json=%s)",
    (command, json) => unavailable("auth", "bitwarden_auth_failed", command, json)
  );

  for (const json of [false, true]) {
    it.each(json ? ["present", "missing", "empty"] : ["present", "missing"])(`checks only retrieved inventory (json=${json}, %s)`, (scenario) => {
      env.BWS_SCENARIO = scenario;
      const result = run("check", "app", "--include-optional", "true", ...(json ? ["--json"] : []));
      expect(result.status).toBe(scenario === "present" ? 0 : 1);
      if (json) {
        const [report] = JSON.parse(result.stdout);
        expect(report.complete).toBe(scenario === "present");
        expect(report.missingRequired.map((item: { bitwardenKey: string }) => item.bitwardenKey))
          .toEqual(scenario === "present" ? [] : ["APP_KEY"]);
        expect(report.missingOptional).toHaveLength(1);
      } else {
        expect(result.stdout).toContain(scenario === "present" ? "[app] ok" : "[app] missing");
      }
    });
  }
});

describe("BW-04: sync resolves projects from the mapping, not from where Nexus runs", () => {
  const mappingFile = () => path.join(fixture, "home", "user", "config", "workspace-secrets.json");
  const rewrite = (workspaceRoot: string | undefined) => {
    const manifest = JSON.parse(fs.readFileSync(mappingFile(), "utf8"));
    fs.writeFileSync(mappingFile(), JSON.stringify({ ...manifest, workspaceRoot }));
    configure();
  };
  const sync = (from: string) => spawnSync(process.execPath, [cli, "sync", "app", "--json"], { cwd: from, env, encoding: "utf8" });

  it("finds the project when run from an unrelated directory", () => {
    fs.mkdirSync(path.join(fixture, "home", "release", "current"), { recursive: true });
    fs.cpSync(path.join(fixture, "workspace"), path.join(fixture, "home", "projects"), { recursive: true });
    rewrite("~/projects");
    const result = sync(path.join(fixture, "home", "release", "current"));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)[0].scriptPath).toBe(path.join(fixture, "home", "projects", "app", "sync.cjs"));
  });

  it.each([undefined, "relative/path"])("refuses to sync when workspaceRoot is %s", (workspaceRoot) => {
    rewrite(workspaceRoot);
    const result = sync(cwd);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("workspaceRoot");
    expect(result.stdout + result.stderr).not.toContain(marker);
  });
});
