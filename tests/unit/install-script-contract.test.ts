import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { loadNexusConfig } from "../../src/config/product-config.js";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

describe("install script contract", () => {
  it("uses only the selected release's config helper and preserves source install dispatch", () => {
    // Execute only the command selector. Do not perform installation, modify
    // configuration, run a backend, or invoke either real CLI in this fixture.
    const installer=fs.readFileSync(path.join(repoRoot,"scripts/install.sh"),"utf8");
    const selector=installer.match(/^run_install_config\(\) \(\n[\s\S]*?^\)$/m);
    expect(selector).not.toBeNull();
    expect(installer).toContain("run_install_config validate\n");
    expect(installer).toContain('gateway_port="$(run_install_config get server.port)"');
    const fixture=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-install-config-route-")));
    try {
      const product=path.join(fixture,"selected release"),home=path.join(fixture,"test home");
      fs.mkdirSync(product);
      const script=[
        "set -eu",
        "repo_dir=$1; home_abs=$2; release_root=$3; shift 3",
        'node() { printf "node\\n%s\\n%s\\n" "$PWD" "$NEXUS_HOME"; printf "%s\\n" "$@"; exit 7; }',
        'pnpm() { printf "pnpm\\n%s\\n%s\\n" "$PWD" "$NEXUS_HOME"; printf "%s\\n" "$@"; }',
        selector![0],
        'run_install_config "$@"',
      ].join("\n");
      const invoke=(release:string,args:string[])=>spawnSync("/bin/bash",["-c",script,"fixture",product,home,release,...args],{
        env:{PATH:"/usr/bin:/bin",HOME:fixture,NEXUS_HOME:path.join(fixture,"other home")},cwd:fixture,encoding:"utf8",
      });
      for(const args of [["validate"],["get","server.port"]]){
        const packaged=invoke(product,args);
        expect(packaged.status,packaged.stderr).toBe(7); // Not swallowed or rerouted to TSX.
        expect(packaged.stdout.trimEnd().split("\n")).toEqual(["node",product,home,"dist/scripts/config-cli.js",...args]);
        const checkout=invoke("",args);
        expect(checkout.status,checkout.stderr).toBe(0);
        expect(checkout.stdout.trimEnd().split("\n")).toEqual(["pnpm",product,home,"exec","tsx","scripts/config-cli.ts",...args]);
      }
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      fs.rmSync(fixture,{recursive:true,force:true});
    }
  });

  it("preserves every selected Context destination for source and packaged dispatch", () => {
    const installer=fs.readFileSync(path.join(repoRoot,"scripts/install.sh"),"utf8");
    const selector=installer.match(/^run_install_context\(\) \(\n[\s\S]*?^\)$/m);
    expect(selector).not.toBeNull();
    const fixture=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-install-context-route-")));
    try {
      const product=path.join(fixture,"selected release"),home=path.join(fixture,"selected home");
      const context=path.join(fixture,"separate Context"),codex=path.join(home,".codex");
      fs.mkdirSync(product);
      const stub='printf "%s\\n" "$PWD" "$NEXUS_HOME" "$NEXUS_CONTEXT_HOME" "$CODEX_HOME" "$OPENCODE_HOME" "$CLAUDE_HOME" "$@"';
      const script=[
        "set -eu",
        "repo_dir=$1; home_abs=$2; nexus_runtime_root=$3; codex_home=$4; release_root=$5; shift 5",
        'node() { printf "node\\n"; '+stub+'; exit 7; }',
        'pnpm() { printf "pnpm\\n"; '+stub+'; }',
        selector![0],
        'run_install_context "$@"',
      ].join("\n");
      const values=[product,home,context,codex,path.join(home,".config/opencode"),path.join(home,".claude")];
      for(const name of ["migrate-context-layout","sync-shared-context"]){
        expect(installer).toContain("run_install_context "+name+"\n");
        for(const release of ["",product]){
          const r=spawnSync("/bin/bash",["-c",script,"fixture",product,home,context,codex,release,name],{
            env:{PATH:"/usr/bin:/bin",HOME:fixture,NEXUS_HOME:"/unused",NEXUS_CONTEXT_HOME:"/unused-context"},cwd:fixture,encoding:"utf8",
          });
          expect(r.status,r.stderr).toBe(release?7:0);
          expect(r.stdout.trimEnd().split("\n")).toEqual(release?
            ["node",...values,"dist/scripts/"+name+".js"]:["pnpm",...values,"exec","tsx","scripts/"+name+".ts"]);
        }
      }
      expect(fs.existsSync(home)).toBe(false);
      expect(fs.existsSync(context)).toBe(false);
    }finally{fs.rmSync(fixture,{recursive:true,force:true});}
  });

  it("has valid bash syntax", () => {
    execFileSync("bash", ["-n", path.join(repoRoot, "scripts", "install.sh")]);
  });

  it("refuses a clean local branch with unpushed commits without resetting it", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-install-branch-"));
    const origin = path.join(fixture, "origin"), checkout = path.join(fixture, "checkout");
    const git = (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      fs.mkdirSync(origin);
      git(origin, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(origin, "README.md"), "original\n");
      git(origin, ["add", "README.md"]);
      git(origin, ["commit", "-m", "initial"]);
      git(fixture, ["clone", origin, checkout]);
      fs.writeFileSync(path.join(checkout, "README.md"), "local work\n");
      git(checkout, ["add", "README.md"]);
      git(checkout, ["commit", "-m", "unpublished"]);
      const before = git(checkout, ["rev-parse", "HEAD"]);
      const home = path.join(fixture, "home");
      const result = spawnSync("bash", [path.join(repoRoot, "scripts/install.sh"), "--repo-url", origin, "--repo-dir", checkout, "--home", home, "--start", "false", "--link-local-bin", "false", "--link-common-bin", "false", "--write-shellrc", "false"], { encoding: "utf8", timeout: 20000 });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("local branch main has commits not in origin/main");
      expect(git(checkout, ["rev-parse", "HEAD"])).toBe(before);
      expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("local work\n");
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }, 30000);

  it("refuses an unresolved release handoff before changing the installation", () => {
    const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-install-handoff-")));
    try {
      const origin = path.join(fixture, "origin"), checkout = path.join(fixture, "checkout");
      const home = path.join(fixture, "home"), release = path.join(home, "runtime/releases/first");
      const git = (args: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { stdio: "pipe" });
      // Only the guard's own sources: reaching any later installer step fails differently.
      fs.mkdirSync(path.join(origin, "scripts"), { recursive: true });
      for (const name of ["runtime-release.mjs", "runtime-package.mjs"])
        fs.copyFileSync(path.join(repoRoot, "scripts", name), path.join(origin, "scripts", name));
      git(["init", "-b", "main"]);
      git(["add", "scripts"]);
      git(["commit", "-m", "initial"]);
      // The state left by `--start false`: selected, never started.
      fs.mkdirSync(release, { recursive: true });
      fs.symlinkSync("releases/first", path.join(home, "runtime/current"));
      const journal = path.join(home, "runtime/handoff.json");
      fs.writeFileSync(journal, JSON.stringify({ format: 1, operationId: "00000000-0000-4000-8000-000000000000", remote: false,
        phase: "selected", previous: null, previousRevision: null, candidate: release, revision: "a".repeat(40), pid: null }));
      const snapshot = () => (fs.readdirSync(home, { recursive: true }) as string[]).sort();
      const before = snapshot();
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NEXUS_|CODEX_HOME$|CLAUDE_HOME$|OPENCODE_HOME$)/.test(key)));
      const result = spawnSync("bash", [path.join(repoRoot, "scripts/install.sh"), "--repo-url", origin, "--repo-dir", checkout,
        "--home", home, "--start", "false", "--link-local-bin", "false", "--link-common-bin", "false", "--write-shellrc", "false"],
      { env: { ...env, LAUNCHD_LABEL: "com.nexus.test.install-handoff" }, encoding: "utf8", timeout: 20000 });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("release_handoff_unresolved");
      expect(result.stderr).toContain("previous release selection is unresolved");
      expect(snapshot()).toEqual(before);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }, 30000);

  it("installs both CLI wrappers together and preserves unrelated files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tools-"));
    try {
      const home = path.join(root, "user's runtime");
      fs.mkdirSync(path.join(home, "bin"), { recursive: true });
      const env = { ...process.env, HOME: root };
      const install = () => execFileSync("bash", [path.join(repoRoot, "scripts/install-cli.sh"), home, "true", "false"], { env });
      install();
      install();
      const tool = (name: string) => path.join(root, ".local/bin", name);
      expect(execFileSync(tool("nexus"), ["help"], {env, encoding:"utf8"})).toContain("nexus help");
      expect(execFileSync(tool("nexusctl"), ["help","pair"], {env, encoding:"utf8"})).toContain("nexusctl pair");
      // Reconcile a previous single-CLI installation without adding an unrelated PATH directory.
      fs.unlinkSync(tool("nexusctl"));
      fs.unlinkSync(path.join(home,"bin/nexusctl"));
      execFileSync("bash",[path.join(repoRoot,"scripts/install-cli.sh"),home,"preserve","preserve"],{env});
      expect(fs.readlinkSync(tool("nexusctl"))).toBe(path.join(home,"bin/nexusctl"));
      const other = path.join(home, "bin/nexusctl");
      fs.writeFileSync(other, "unrelated");
      expect(install).toThrow();
      expect(fs.readFileSync(other, "utf8")).toBe("unrelated");
    } finally {
      fs.rmSync(root, {recursive:true,force:true});
    }
  });

  it("preflights both CLI wrappers without writing and never half-updates them", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wrapper-preflight-")));
    try {
      const home = path.join(root, "home"), bin = path.join(home, "bin");
      fs.mkdirSync(bin, { recursive: true });
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: root };
      const run = (args: string[], runEnv = env) =>
        spawnSync("/bin/bash", [path.join(repoRoot, "scripts/install-cli.sh"), ...args], { env: runEnv, encoding: "utf8" });
      const check = () => run(["--check", home, "false", "false"]);
      const install = () => run([home, "false", "false"]);
      const nexus = path.join(bin, "nexus"), control = path.join(bin, "nexusctl");

      expect(check().status).toBe(0);
      expect(fs.readdirSync(bin)).toEqual([]);

      const noHome = { ...env };
      delete noHome.HOME;
      for (const args of [["--check", home, "true", "false"], [home, "true", "false"]]) {
        const result = run(args, noHome);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("HOME is not set");
      }
      expect(fs.readdirSync(bin)).toEqual([]);

      // A stale but owned nexus must stay untouched when nexusctl is rejected.
      const stale = ["#!/usr/bin/env bash", "set -euo pipefail", "NEXUS_HOME='" + home + "'",
        "REPO_DIR='" + repoRoot + "'", "export NEXUS_HOME", 'exec "${REPO_DIR}/bin/nexus" "$@"', ""].join("\n");
      fs.writeFileSync(nexus, stale, { mode: 0o700 });
      const conflicts: [string, () => void][] = [
        ["wrapper already exists and differs", () => fs.writeFileSync(control, "hand edited\n", { mode: 0o700 })],
        ["invalid wrapper", () => fs.symlinkSync(path.join(root, "elsewhere"), control)],
        ["invalid wrapper", () => fs.mkdirSync(control)],
      ];
      for (const [message, createConflict] of conflicts) {
        createConflict();
        for (const result of [check(), install()]) {
          expect(result.status).toBe(1);
          expect(result.stderr).toContain(message);
        }
        expect(fs.readFileSync(nexus, "utf8")).toBe(stale);
        expect(fs.readdirSync(bin).sort()).toEqual(["nexus", "nexusctl"]);
        fs.rmSync(control, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("preflights a staged release against the stable pointer for migration and upgrade", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wrapper-upgrade-")));
    try {
      const home = path.join(root, "home"), legacy = path.join(root, "legacy checkout");
      const current = path.join(home, "runtime/current");
      fs.mkdirSync(path.join(home, "bin"), { recursive: true });
      const release = (name: string) => {
        const dir = path.join(home, "runtime/releases", name);
        fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
        fs.mkdirSync(path.join(dir, "bin"));
        fs.copyFileSync(path.join(repoRoot, "scripts/install-cli.sh"), path.join(dir, "scripts/install-cli.sh"));
        for (const tool of ["nexus", "nexusctl"]) fs.writeFileSync(path.join(dir, "bin", tool), "#!/bin/bash\n", { mode: 0o700 });
        return dir;
      };
      const env = { ...process.env, HOME: root };
      const run = (dir: string, args: string[]) =>
        spawnSync("/bin/bash", [path.join(dir, "scripts/install-cli.sh"), ...args], { env, encoding: "utf8" });
      const check = (dir: string, migrateFrom = "") => run(dir, ["--check", home, "false", "false", migrateFrom]);
      const first = release("first"), second = release("second");
      for (const tool of ["nexus", "nexusctl"]) {
        fs.writeFileSync(path.join(home, "bin", tool), ["#!/usr/bin/env bash", "set -euo pipefail", "NEXUS_HOME='" + home + "'",
          "REPO_DIR='" + legacy + "'", "export NEXUS_HOME", 'exec "${REPO_DIR}/bin/' + tool + '" "$@"', ""].join("\n"), { mode: 0o700 });
      }

      // First activation: no pointer yet, only the named legacy checkout is owned.
      expect(check(first).status).toBe(1);
      const migration = check(first, legacy);
      expect(migration.status, migration.stderr).toBe(0);

      fs.symlinkSync(first, current);
      const installed = run(first, [home, "false", "false", legacy]);
      expect(installed.status, installed.stderr).toBe(0);
      // Upgrade: the pointer still selects the previous release during preflight.
      const upgrade = check(second);
      expect(upgrade.status, upgrade.stderr).toBe(0);

      const installer = fs.readFileSync(path.join(repoRoot, "scripts/install.sh"), "utf8");
      expect(installer).toContain('--check "$home_abs" "$link_local_bin" "$link_common_bin" "$legacy_root"');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains the exact managed Host and release when a login shell resolves another wrapper", () => {
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-cli-selection-")));
    try {
      const home=path.join(root,"default home"),other=path.join(root,"managed home"),release=path.join(root,"pinned release");
      for(const dir of [path.join(home,"bin"),other,path.join(release,"bin")])fs.mkdirSync(dir,{recursive:true});
      const env={...process.env,HOME:root,NEXUS_HOME:"",NEXUS_REPO_ROOT:""};
      // A byte-exact legacy wrapper may be upgraded; an unrelated wrapper may not.
      for(const name of ["nexus","nexusctl"]){
        fs.writeFileSync(path.join(home,"bin",name),
          ["#!/usr/bin/env bash","set -euo pipefail","NEXUS_HOME='"+home+"'","REPO_DIR='"+repoRoot+"'",
           "export NEXUS_HOME",'exec "${REPO_DIR}/bin/'+name+'" "$@"',""].join("\n"),{mode:0o700});
        fs.writeFileSync(path.join(release,"bin",name),'#!/bin/bash\nprintf "%s\\n" "$NEXUS_HOME" "$@"\n',{mode:0o700});
      }
      execFileSync("bash",[path.join(repoRoot,"scripts/install-cli.sh"),home,"true","false"],{env});
      const managedRelease=path.join(other,"runtime/releases/candidate");
      fs.mkdirSync(path.dirname(managedRelease),{recursive:true});
      fs.renameSync(release,managedRelease);
      for(const name of ["nexus","nexusctl"]){
        const tool=path.join(root,".local/bin",name);
        const invoke=(extra:Record<string,string>)=>spawnSync(tool,["help"],{env:{...env,...extra},encoding:"utf8"});
        const managed=invoke({NEXUS_HOME:other,NEXUS_REPO_ROOT:managedRelease});
        expect(managed.status,managed.stderr).toBe(0);
        expect(managed.stdout).toBe(other+"\nhelp\n");
        expect(invoke({NEXUS_HOME:other}).status).toBe(2);
        expect(invoke({NEXUS_REPO_ROOT:managedRelease}).status).toBe(2);
        expect(invoke({NEXUS_HOME:home,NEXUS_REPO_ROOT:managedRelease}).status).toBe(2);
        expect(invoke({NEXUS_HOME:other,NEXUS_REPO_ROOT:path.join(root,"missing")}).status).toBe(2);
        expect(invoke({NEXUS_HOME:home,NEXUS_REPO_ROOT:home}).status).toBe(2);
        expect(invoke({}).status).toBe(0);
      }
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  });

  it("exposes setup and pairing help without creating runtime state or issuing a code", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-install-help-"));
    try {
      const home = path.join(fixture, "runtime");
      const cli = (command: string) => execFileSync("bash", [path.join(repoRoot, "bin/nexusctl"), command, "--help"], {
        env: { ...process.env, NEXUS_HOME: home }, encoding: "utf8"
      });
      expect(cli("pair")).toContain("Connect manually");
      expect(cli("setup")).toContain("Existing configuration is retained");
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("ships a valid safe template", () => {
    const template = fs.readFileSync(path.join(repoRoot, "templates", "config.jsonc"), "utf8");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-install-config-"));
    try {
      fs.writeFileSync(path.join(home, "config.jsonc"), template, "utf8");
      const loaded = loadNexusConfig({ nexusHome: home });
      expect(loaded.config?.features).not.toHaveProperty("discord");
      expect(loaded.config?.features.browser).toBe(true);
      const backends = loaded.config!.backends;
      expect(backends[backends.default].enabled).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
