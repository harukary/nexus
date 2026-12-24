import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

const sourceRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

function prepareFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-repo-cli-"));
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  for (const name of [
    "bin/nexusctl",
    "scripts/lib/nexus-cli.sh",
    "scripts/lib/bitwarden-secrets.sh",
    "scripts/lib/launchd-common.sh",
    "scripts/lib/subagent-worker.sh",
    "scripts/setup.mjs",
    "env.sample",
    "templates/config.jsonc",
  ]) {
    const dest = path.join(repo, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(sourceRoot, name), dest);
  }
  const baseEnv: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C",
  };
  return { root, repo, home, baseEnv };
}

describe("repository CLI home selection", () => {
  it("uses the user home created by pnpm setup when no home is supplied", () => {
    const fixture = prepareFixture();
    try {
      execFileSync("node", [path.join(fixture.repo, "scripts/setup.mjs")], {
        cwd: fixture.repo,
        env: fixture.baseEnv,
      });
      const secretPath = path.join(fixture.home, ".nexus", ".env.secret");
      expect(fs.statSync(secretPath).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(secretPath, "utf8")).toMatch(/^GATEWAY_AUTH_TOKEN=[0-9a-f]{64}\n$/);
      expect(fs.readFileSync(path.join(fixture.home, ".nexus", ".env"), "utf8")).not.toMatch(/^GATEWAY_AUTH_TOKEN=/m);
      fs.appendFileSync(path.join(fixture.home, ".nexus", ".env"), "\nGATEWAY_PORT=19999\n");
      const output = execFileSync("bash", [path.join(fixture.repo, "bin/nexusctl"), "paths"], {
        cwd: fixture.repo,
        env: fixture.baseEnv,
        encoding: "utf8",
      });
      const paths = JSON.parse(output);
      expect(fs.realpathSync(paths.nexusHome)).toBe(fs.realpathSync(path.join(fixture.home, ".nexus")));
      expect(paths.codexHome).toBe(path.join(paths.nexusHome, ".codex"));
      expect(fs.realpathSync(paths.repoDir)).toBe(fs.realpathSync(fixture.repo));
      expect(paths.gatewayPort).toBe(19999);
      expect(paths.nexusHome).not.toBe(path.join(fixture.repo, ".nexus"));
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("does not switch homes based on a repository-local legacy env file", () => {
    const fixture = prepareFixture();
    try {
      fs.writeFileSync(path.join(fixture.repo, ".env"), "NEXUS_HOME=/tmp/another-installation\n");
      execFileSync("node", [path.join(fixture.repo, "scripts/setup.mjs")], {
        cwd: fixture.repo,
        env: fixture.baseEnv,
      });
      const output = execFileSync("bash", [path.join(fixture.repo, "bin/nexusctl"), "paths"], {
        cwd: fixture.repo,
        env: fixture.baseEnv,
        encoding: "utf8",
      });
      expect(JSON.parse(output).nexusHome).toBe(path.join(fixture.home, ".nexus"));
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("does not let a legacy secret configuration redirect an explicitly selected home", () => {
    const fixture = prepareFixture();
    try {
      execFileSync("node", [path.join(fixture.repo, "scripts/setup.mjs")], {
        cwd: fixture.repo,
        env: fixture.baseEnv,
      });
      fs.writeFileSync(path.join(fixture.home, ".nexus/.bitwarden.env"), "NEXUS_HOME=/tmp/old-runtime\n");
      const output = execFileSync("bash", [path.join(fixture.repo, "bin/nexusctl"), "paths"], {
        cwd: fixture.repo,
        env: fixture.baseEnv,
        encoding: "utf8",
      });
      const paths = JSON.parse(output);
      expect(fs.realpathSync(paths.nexusHome)).toBe(fs.realpathSync(path.join(fixture.home, ".nexus")));
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("routes explicit Context Hook publish/check to the same scoped Hook command", () => {
    const fixture=prepareFixture();
    try {
      const tool=path.join(fixture.repo,"scripts/cli/ops/hooks-tool.mjs");
      fs.mkdirSync(path.dirname(tool),{recursive:true});
      fs.writeFileSync(tool,"console.log(JSON.stringify(process.argv.slice(2)));");
      const invoke=(args:string[])=>JSON.parse(execFileSync("bash",[path.join(fixture.repo,"bin/nexusctl"),...args],{
        cwd:fixture.repo,env:fixture.baseEnv,encoding:"utf8"
      }));
      const scope=["--projectId","fixture","--rootId","checkout"];
      const approval=["--expected-revision","a".repeat(64),"--confirm","true"];
      expect(invoke(["context","publish","--hooks",...approval,...scope])).toEqual(invoke(["hooks","publish",...approval,...scope]));
      expect(invoke(["context","check","--hooks",...scope,"--pretty"])).toEqual(invoke(["hooks","check",...scope,"--pretty"]));
    } finally {
      fs.rmSync(fixture.root,{recursive:true,force:true});
    }
  });

  it("respects an explicitly selected installed home", () => {
    const fixture = prepareFixture();
    try {
      const installedHome = path.join(fixture.root, "installed-home");
      fs.writeFileSync(path.join(fixture.repo, ".env"), "GATEWAY_PORT=19999\n");
      const output = execFileSync("bash", [path.join(fixture.repo, "bin/nexusctl"), "paths"], {
        cwd: fixture.repo,
        env: { ...fixture.baseEnv, NEXUS_HOME: installedHome },
        encoding: "utf8",
      });
      const paths = JSON.parse(output);
      expect(paths.nexusHome).toBe(installedHome);
      expect(paths.codexHome).toBe(path.join(installedHome, ".codex"));
      expect(paths.gatewayPort).toBe(18889);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
