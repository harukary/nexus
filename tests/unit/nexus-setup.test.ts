import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const sourceRoot = path.resolve(import.meta.dirname, "../..");
const fixtures: string[] = [];

function fixtureRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-setup-"));
  fixtures.push(root);
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "templates"), { recursive: true });
  fs.mkdirSync(path.join(root, "global", "skills", "github"), { recursive: true });
  fs.mkdirSync(path.join(root, "global", "skills", "verify"), { recursive: true });
  fs.copyFileSync(path.join(sourceRoot, "scripts", "setup.mjs"), path.join(root, "scripts", "setup.mjs"));
  fs.copyFileSync(path.join(sourceRoot, "env.sample"), path.join(root, "env.sample"));
  fs.copyFileSync(path.join(sourceRoot, "templates", "config.jsonc"), path.join(root, "templates", "config.jsonc"));
  fs.writeFileSync(path.join(root, "global", "skills", "github", "SKILL.md"), "---\nname: github\n---\n");
  fs.writeFileSync(path.join(root, "global", "skills", "verify", "SKILL.md"), "---\nname: verify\n---\n");
  return root;
}

function runtimeHome(root: string): string {
  return path.join(root, "user-home", ".nexus");
}

function runSetup(root: string, args: string[] = [], selectedHome = ""): string {
  return execFileSync(process.execPath, [path.join(root, "scripts", "setup.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, HOME: path.join(root, "user-home"), NEXUS_HOME: selectedHome, GATEWAY_AUTH_TOKEN: "" },
  });
}

afterEach(() => {
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("nexusctl setup", () => {
  it("lists available Skills without writing runtime files", () => {
    const root = fixtureRoot();
    expect(runSetup(root, ["--list-skills"])).toBe("github\nverify\n");
    expect(fs.existsSync(runtimeHome(root))).toBe(false);
  });

  it("creates a private local runtime and the selected Skills", () => {
    const root = fixtureRoot();
    const output = runSetup(root, ["--skills", "verify,github"]);
    expect(output).not.toContain("GATEWAY_AUTH_TOKEN=");
    const home = runtimeHome(root);
    const config = JSON.parse(fs.readFileSync(path.join(home, "config.jsonc"), "utf8"));
    const env = fs.readFileSync(path.join(home, ".env"), "utf8");
    const entries = Object.fromEntries(env.split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    const secretEnv = fs.readFileSync(path.join(home, ".env.secret"), "utf8");
    const secretEntries = Object.fromEntries(secretEnv.split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    expect(JSON.parse(entries.NEXUS_HOME ?? '""')).toBe(path.resolve(home));
    expect(JSON.parse(entries.NEXUS_CONTEXT_HOME ?? '""')).toBe(path.resolve(home));
    expect(/^[a-f0-9]{64}$/.test(secretEntries.GATEWAY_AUTH_TOKEN ?? "")).toBe(true);
    expect(config.skills).toEqual({ defaultMode: "disabled", overrides: { github: "auto", verify: "auto" } });
    expect(fs.statSync(path.join(home, ".env")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(home, ".env.secret")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(home, "config.jsonc")).mode & 0o777).toBe(0o600);
  });

  it("enables only the browser tool by default and toggles optional tools at first setup", () => {
    const defaultRoot = fixtureRoot();
    runSetup(defaultRoot);
    const defaults = JSON.parse(fs.readFileSync(path.join(runtimeHome(defaultRoot), "config.jsonc"), "utf8"));
    expect(defaults.features).toMatchObject({ browser: true, computer: false, mobile: false });

    const customRoot = fixtureRoot();
    runSetup(customRoot, ["--disable", "browser", "--enable=computer", "--skills", "github"]);
    const configured = JSON.parse(fs.readFileSync(path.join(runtimeHome(customRoot), "config.jsonc"), "utf8"));
    expect(configured.features).toMatchObject({ browser: false, computer: true, mobile: false });
    expect(configured.skills).toEqual({ defaultMode: "disabled", overrides: { github: "auto" } });
    expect(() => runSetup(customRoot, ["--disable", "computer"])).toThrow();
  });

  it("rejects unknown or contradictory feature flags before creating state", () => {
    const root = fixtureRoot();
    expect(() => runSetup(root, ["--disable", "repo-actions"])).toThrow();
    expect(() => runSetup(root, ["--enable", "repo-actions"])).toThrow();
    expect(() => runSetup(root, ["--enable", "mobile", "--disable", "mobile"])).toThrow();
    expect(fs.existsSync(runtimeHome(root))).toBe(false);
  });

  it("gives the actual selected home and backend login instructions, not a false readiness claim", () => {
    const root = fixtureRoot();
    const selected = path.join(root, "new home");
    const output = runSetup(root, ["--backend", "claude"], selected);
    expect(output).toContain("Nexus configuration ready: " + selected);
    expect(output).toContain("Selected backend: claude");
    const config = JSON.parse(fs.readFileSync(path.join(selected, "config.jsonc"), "utf8"));
    expect(config.backends.claude.model).toBe("claude-sonnet-5-6");
    expect(config.features.cron).toBe(true);
    expect(output).toContain("CLAUDE_CONFIG_DIR='" + path.join(selected, ".claude") + "' claude auth login");
    expect(output).toContain("does not indicate backend authentication or server readiness");
    expect(output).not.toContain("pnpm dev");
    expect(runSetup(root, [], selected)).toContain("Existing backend selection retained");
  });

  it("prefers Claude when both CLIs exist and honors an explicit Codex selection", () => {
    const root = fixtureRoot();
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    for (const cli of ["claude","codex"]) fs.writeFileSync(path.join(bin,cli),"#!/bin/sh\nexit 0\n",{mode:0o700});
    for (const backend of ["claude","codex"]) {
      const home=path.join(root,backend);
      execFileSync(process.execPath, [path.join(root,"scripts/setup.mjs"),...(backend==="codex"?["--backend","codex"]:[])],
        {env:{...process.env,PATH:bin+path.delimiter+process.env.PATH,NEXUS_HOME:home}});
      const config=JSON.parse(fs.readFileSync(path.join(home,"config.jsonc"),"utf8"));
      expect(config.backends.default).toBe(backend);
      expect(config.backends[backend].enabled).toBe(true);
    }
  });

  it("writes restrictive Antigravity permissions when it is the chosen backend", () => {
    const root = fixtureRoot();
    runSetup(root, ["--backend", "antigravity"]);
    const config = JSON.parse(fs.readFileSync(path.join(runtimeHome(root), "config.jsonc"), "utf8"));
    expect(config.backends.antigravity).toMatchObject({ enabled: true, permissions: { approvalPolicy: "on-request", terminalSandbox: true } });
  });

  it("is idempotent and never overwrites existing config", () => {
    const root = fixtureRoot();
    runSetup(root);
    const env = fs.readFileSync(path.join(runtimeHome(root), ".env"));
    const config = fs.readFileSync(path.join(runtimeHome(root), "config.jsonc"));
    runSetup(root);
    expect(fs.readFileSync(path.join(runtimeHome(root), ".env"))).toEqual(env);
    expect(fs.readFileSync(path.join(runtimeHome(root), "config.jsonc"))).toEqual(config);
    expect(() => runSetup(root, ["--skills", "none"])).toThrow();
  });

  it("rejects invalid Skills before creating any state", () => {
    const root = fixtureRoot();
    expect(() => runSetup(root, ["--skills=unknown"])).toThrow();
    expect(fs.existsSync(runtimeHome(root))).toBe(false);
  });

  it.each(["~", "~/.custom"])("expands the selected home %s consistently with runtime", (selectedHome) => {
    const root = fixtureRoot();
    runSetup(root, [], selectedHome);
    const home = path.join(root, "user-home", selectedHome === "~" ? "" : ".custom");
    expect(fs.existsSync(path.join(home, "config.jsonc"))).toBe(true);
    expect(fs.readFileSync(path.join(home, ".env"), "utf8"))
      .toContain("NEXUS_HOME=" + JSON.stringify(home));
    expect(fs.existsSync(path.join(root, "~"))).toBe(false);
  });
});
