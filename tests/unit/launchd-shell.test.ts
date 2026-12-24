import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const launchdCommonPath = path.join(repoRoot, "scripts", "lib", "launchd-common.sh");
const watchdogScriptPath = path.join(repoRoot, "scripts", "setup-launchd-watchdog.sh");
const serviceScriptPath = path.join(repoRoot, "scripts", "setup-launchd-service.sh");

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runBash(script: string, env?: NodeJS.ProcessEnv): string {
  return execFileSync("/bin/bash", ["-lc", script], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...env
    },
    encoding: "utf8"
  }).trim();
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("launchd-common helpers", () => {
  it("clears inherited installation coordinates before reading the registered home", () => {
    const target = makeTempDir("nexus-managed-home-");
    const keys = ["NEXUS_CONTEXT_HOME","NEXUS_REPO_DIR","NEXUS_REPO_ROOT","NEXUS_WORKSPACE_DIR","NEXUS_BASE_URL",
      "GATEWAY_HOST","GATEWAY_PORT","PUBLIC_BASE_URL","GATEWAY_AUTH_TOKEN","SQLITE_PATH",
      "CODEX_HOME","CODEX_WORKSPACE_PATH","CLAUDE_HOME","CLAUDE_CONFIG_DIR",
      "OPENCODE_HOME","OPENCODE_CONFIG","OPENCODE_CONFIG_DIR"];
    const output=runBash([
      "set -euo pipefail",
      `source ${JSON.stringify(launchdCommonPath)}`,
      ...keys.map(key=>`export ${key}=other-installation`),
      "export BWS_ACCESS_TOKEN=fixture-bootstrap",
      `launchd_select_installation_env ${JSON.stringify(target)}`,
      ...keys.map(key=>`test -z "\${${key}+set}"`),
      'test "$BWS_ACCESS_TOKEN" = fixture-bootstrap',
      'printf "%s" "$NEXUS_HOME"'
    ].join("\n"));
    expect(output).toBe(target);
  });

  it("resolves tilde, env files, and repo roots consistently", () => {
    const tempHome = makeTempDir("nexus-launchd-home-");
    const runtimeHome = path.join(tempHome, ".nexus");
    const repoDir = path.join(tempHome, "repo");
    fs.mkdirSync(runtimeHome, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(runtimeHome, ".env"), `NEXUS_REPO_DIR=${repoDir}\n`, "utf8");

    const output = runBash(
      [
        "set -euo pipefail",
        `export HOME=${JSON.stringify(tempHome)}`,
        "unset NEXUS_REPO_DIR",
        `source ${JSON.stringify(launchdCommonPath)}`,
        'printf "tilde=%s\\n" "$(launchd_expand_tilde ~/)logs"',
        'printf "service=%s\\n" "$(launchd_service_target "com.nexus.gateway")"',
        `printf "env=%s\\n" "$(launchd_env_value_from_file ${JSON.stringify(path.join(runtimeHome, ".env"))} NEXUS_REPO_DIR)"`,
        `printf "repo=%s\\n" "$(launchd_resolve_repo_dir ${JSON.stringify(runtimeHome)} "")"`
      ].join("\n")
    );

    expect(output).toContain(`tilde=${path.join(tempHome, "logs")}`);
    expect(output).toContain(`service=gui/${process.getuid?.() ?? 0}/com.nexus.gateway`);
    expect(output).toContain(`env=${repoDir}`);
    expect(output).toContain(`repo=${fs.realpathSync.native(repoDir)}`);
  });
});

describe("launchd setup scripts", () => {
  it("passes the supervision flag to the gateway without using any checkout CLI", () => {
    const fixture = makeTempDir("nexus-supervised-");
    const node = path.join(fixture,"node");
    // Isolate port observation; the actual supervisor starts and waits for its child.
    fs.writeFileSync(node,'#!/bin/bash\nif [[ "$1" == "-e" ]]; then exit 1; fi\nprintf "args=%s\\n" "$*"\n',{mode:0o755});
    const run=(...args:string[])=>execFileSync("/bin/bash",[
      path.join(repoRoot,"scripts","run-supervised-server.sh"),fixture,...args
    ],{env:{...process.env,NEXUS_HOME:fixture,NODE_BIN:node},encoding:"utf8"});
    expect(run("--launchd-supervised")).toContain("args=dist/src/server/index.js --launchd-supervised");
    expect(run()).toMatch(/args=dist\/src\/server\/index\.js\n/);
    expect(fs.readFileSync(path.join(fixture,"logs","supervisor.log"),"utf8")).toContain("server.exit code=0");
  });

  it("reconciles legacy wrappers from the verified successor before starting its gateway",()=>{
    const home=fs.realpathSync(makeTempDir("nexus-wrapper-handoff-"));
    const root=path.join(home,"runtime/releases/candidate");
    const active=path.join(home,"runtime/current");
    fs.mkdirSync(path.join(root,"scripts"),{recursive:true});
    fs.mkdirSync(path.join(root,"bin"),{recursive:true});
    fs.mkdirSync(path.join(home,"bin"));
    fs.symlinkSync(root,active);
    fs.copyFileSync(path.join(repoRoot,"scripts/install-cli.sh"),path.join(root,"scripts/install-cli.sh"));
    for(const name of ["nexus","nexusctl"]){
      fs.writeFileSync(path.join(root,"bin",name),'#!/bin/bash\nprintf READY\\\\n\n',{mode:0o700});
      fs.writeFileSync(path.join(home,"bin",name),[
        "#!/usr/bin/env bash","set -euo pipefail","NEXUS_HOME='"+home+"'",
        "REPO_DIR='"+active+"'","export NEXUS_HOME",'exec "${REPO_DIR}/bin/'+name+'" "$@"',""
      ].join("\n"),{mode:0o700});
    }
    const node=path.join(home,"node");
    fs.writeFileSync(node,[
      "#!/bin/bash",'if [[ "$1" == "-e" ]]; then exit 1; fi',
      'if [[ "$2" == "preflight" ]]; then printf "verified\\n"; exit 0; fi',
      'grep -q "default_repo=" "$NEXUS_HOME/bin/nexus" || exit 9',
      'grep -q "default_repo=" "$NEXUS_HOME/bin/nexusctl" || exit 9',
      'printf "gateway-started\\n"',""
    ].join("\n"),{mode:0o755});
    const result=execFileSync("/bin/bash",[path.join(repoRoot,"scripts/run-supervised-server.sh"),root,"--launchd-supervised"],{
      env:{...process.env,HOME:home,NEXUS_HOME:home,NODE_BIN:node},encoding:"utf8"});
    expect(result).toContain("verified");
    expect(result).toContain("gateway-started");
    expect(fs.readFileSync(path.join(home,"bin/nexus"),"utf8")).toContain(active);
    // A conflicting, non-owned wrapper must survive unchanged; the gateway
    // cannot spawn after a failed reconciliation.
    fs.writeFileSync(path.join(home,"bin/nexusctl"),"unrelated\n");
    const blocked=spawnSync("/bin/bash",[path.join(repoRoot,"scripts/run-supervised-server.sh"),root,"--launchd-supervised"],{
      env:{...process.env,HOME:home,NEXUS_HOME:home,NODE_BIN:node},encoding:"utf8"});
    expect(blocked.status).toBe(78);
    expect(blocked.stdout).not.toContain("gateway-started");
    expect(fs.readFileSync(path.join(home,"bin/nexusctl"),"utf8")).toBe("unrelated\n");
  });

  it("spawns the gateway directly under the preflight supervisor PID and flushes stderr", () => {
    const home = fs.realpathSync(makeTempDir("nexus-ppid-handoff-"));
    const root = path.join(home, "runtime/releases/candidate");
    const active = path.join(home, "runtime/current");
    const pidFile = path.join(home, "preflight-pid");
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(root, "bin"), { recursive: true });
    fs.mkdirSync(path.join(home, "bin"));
    fs.symlinkSync(root, active);
    fs.copyFileSync(path.join(repoRoot, "scripts/install-cli.sh"), path.join(root, "scripts/install-cli.sh"));
    for (const name of ["nexus", "nexusctl"]) {
      fs.writeFileSync(path.join(root, "bin", name), '#!/bin/bash\nexit 0\n', { mode: 0o700 });
    }
    const node = path.join(home, "node");
    fs.writeFileSync(node, [
      "#!/bin/bash",
      'if [[ "$1" == "-e" ]]; then exit 1; fi',
      `if [[ "$2" == "preflight" ]]; then printf "%s" "$5" > ${JSON.stringify(pidFile)}; exit 0; fi`,
      `expected="$(cat ${JSON.stringify(pidFile)})"`,
      'actual="$PPID"',
      'printf "ppid_match=%s expected=%s actual=%s\\n" "$([[ "$expected" == "$actual" ]] && echo yes || echo no)" "$expected" "$actual"',
      'printf "fatal_stderr_line\\n" >&2',
      'exit 42',
      ""
    ].join("\n"), { mode: 0o755 });
    const result = spawnSync("/bin/bash", [path.join(repoRoot, "scripts/run-supervised-server.sh"), root, "--launchd-supervised"], {
      env: { ...process.env, HOME: home, NEXUS_HOME: home, NODE_BIN: node },
      encoding: "utf8"
    });
    expect(result.status).toBe(42);
    expect(result.stdout).toMatch(/\[stdout\] ppid_match=yes /);
    expect(result.stderr).toMatch(/\[stderr\] fatal_stderr_line/);
  });

  it("resolves shim NODE_BIN wrappers via process.execPath so ppid matches supervisor PID", () => {
    const home = fs.realpathSync(makeTempDir("nexus-shim-node-"));
    const root = path.join(home, "runtime/releases/candidate");
    const active = path.join(home, "runtime/current");
    const pidFile = path.join(home, "preflight-pid");
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(root, "bin"), { recursive: true });
    fs.mkdirSync(path.join(home, "bin"));
    fs.symlinkSync(root, active);
    fs.copyFileSync(path.join(repoRoot, "scripts/install-cli.sh"), path.join(root, "scripts/install-cli.sh"));
    for (const name of ["nexus", "nexusctl"]) {
      fs.writeFileSync(path.join(root, "bin", name), '#!/bin/bash\nexit 0\n', { mode: 0o700 });
    }
    const realNode = path.join(home, "real-node");
    const shimNode = path.join(home, "shim-node");
    fs.writeFileSync(realNode, [
      "#!/bin/bash",
      'if [[ "$1" == "-e" ]]; then',
      `  if [[ "$2" == "process.stdout.write(process.execPath)" ]]; then printf "%s" ${JSON.stringify(realNode)}; exit 0; fi`,
      "  exit 1",
      "fi",
      `if [[ "$2" == "preflight" ]]; then printf "%s" "$5" > ${JSON.stringify(pidFile)}; exit 0; fi`,
      `expected="$(cat ${JSON.stringify(pidFile)})"`,
      'actual="$PPID"',
      'printf "shim_bypassed=%s\\n" "$([[ "$expected" == "$actual" ]] && echo yes || echo no)"',
      "exit 0",
      ""
    ].join("\n"), { mode: 0o755 });
    // Mimic Volta: spawn the real node as a child instead of using exec.
    fs.writeFileSync(shimNode, `#!/bin/bash\n${JSON.stringify(realNode)} "$@"\nexit $?\n`, { mode: 0o755 });
    const result = spawnSync("/bin/bash", [path.join(repoRoot, "scripts/run-supervised-server.sh"), root, "--launchd-supervised"], {
      env: { ...process.env, HOME: home, NEXUS_HOME: home, NODE_BIN: shimNode },
      encoding: "utf8"
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/\[stdout\] shim_bypassed=yes/);
  });

  it("installs the watchdog plist and uses shared launchctl flow", () => {
    const tempHome = makeTempDir("nexus-watchdog-home-");
    const runtimeHome = path.join(tempHome, ".nexus");
    const runtimeBin = path.join(runtimeHome, "bin");
    const mockBin = path.join(tempHome, "bin");
    const launchctlLog = path.join(tempHome, "launchctl.log");
    fs.mkdirSync(runtimeBin, { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });
    fs.writeFileSync(path.join(runtimeBin, "nexusctl"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(mockBin, "launchctl"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(launchctlLog)}\n`,
      { mode: 0o755 }
    );

    execFileSync("/bin/bash", [watchdogScriptPath, "install", "--home", runtimeHome, "--interval-sec", "45", "--label", "com.test.watchdog"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: tempHome,
        PATH: `${mockBin}:${process.env.PATH ?? ""}`
      },
      encoding: "utf8"
    });

    const plistPath = path.join(tempHome, "Library", "LaunchAgents", "com.test.watchdog.plist");
    expect(fs.existsSync(plistPath)).toBe(true);
    const plist = fs.readFileSync(plistPath, "utf8");
    expect(plist).toContain("<integer>45</integer>");
    expect(plist).toContain(`NEXUS_HOME=${runtimeHome}`);
    expect(plist).toContain(`${runtimeHome}/bin/nexusctl`);

    const launchctlCalls = fs.readFileSync(launchctlLog, "utf8");
    expect(launchctlCalls).toContain(`bootstrap gui/${process.getuid?.() ?? 0} ${plistPath}`);
    expect(launchctlCalls).toContain(`kickstart -k gui/${process.getuid?.() ?? 0}/com.test.watchdog`);
  });

  it.skipIf(process.platform !== "darwin")("owns the gateway label and never restarts another installation", () => {
    const tempHome = fs.realpathSync(makeTempDir("nexus-service-home-"));
    const runtimeHome = path.join(tempHome, ".nexus");
    const mockBin = path.join(tempHome, "bin");
    const launchctlLog = path.join(tempHome, "launchctl.log");
    const tempRepo = path.join(tempHome, "repo");
    const tempScripts = path.join(tempRepo, "scripts");
    fs.mkdirSync(runtimeHome, { recursive: true });
    fs.mkdirSync(mockBin, { recursive: true });
    fs.mkdirSync(tempScripts, { recursive: true });
    fs.mkdirSync(path.join(tempScripts, "lib"), { recursive: true });
    for (const name of ["launchd-common.sh", "bitwarden-secrets.sh"]) fs.copyFileSync(path.join(repoRoot, "scripts", "lib", name), path.join(tempScripts, "lib", name));
    fs.copyFileSync(serviceScriptPath, path.join(tempScripts, "setup-launchd-service.sh"));
    fs.writeFileSync(path.join(tempRepo, "package.json"), '{"type":"module"}');
    fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tempRepo, "node_modules"), "dir");
    for (const file of ["scripts/load-runtime-env.ts", ...["runtime-env", "env", "paths", "product-config", "feature-registry"].map((name) => `src/config/${name}.ts`), "src/backends/contract.ts", "src/backends/antigravity/policy.ts", "src/backends/send-error.ts", "src/core/time-zone.ts"]) {
      const output = path.join(tempRepo, "dist", file.replace(/\.ts$/, ".js"));
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, ts.transpileModule(fs.readFileSync(path.join(repoRoot, file), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText);
    }
    fs.copyFileSync(path.join(repoRoot, "src/config/secret-resolver.mjs"), path.join(tempRepo, "dist/src/config/secret-resolver.mjs"));
    fs.writeFileSync(path.join(tempScripts, "run-gateway-launchd.sh"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(mockBin, "launchctl"), "#!/bin/bash\nprintf '%s\\n' \"$*\" >> "+JSON.stringify(launchctlLog)+"\nif [[ \"$1\" == print ]]; then [[ \"${MOCK_LOADED:-false}\" == true ]]; fi\n", {mode:0o755});
    fs.writeFileSync(path.join(mockBin,"lsof"),"#!/bin/bash\nexit 1\n",{mode:0o755});

    // Maintenance removes an existing legacy proxy plist and does not recreate it.
    const retiredProxy=path.join(tempHome,"Library","LaunchAgents","com.test.gateway.control-proxy.plist");
    fs.mkdirSync(path.dirname(retiredProxy),{recursive:true});
    fs.writeFileSync(retiredProxy,"retired");
    execFileSync("/bin/bash", [path.join(tempScripts, "setup-launchd-service.sh"), "install", "--home", runtimeHome, "--repo-dir", tempRepo, "--label", "com.test.gateway"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: tempHome,
        BITWARDEN_SECRETS_ENABLED: "false",
        BITWARDEN_ALLOW_FILE_SECRET_FALLBACK: "false",
        PATH: `${mockBin}:${process.env.PATH ?? ""}`
      },
      encoding: "utf8"
    });

    const plistPath = path.join(tempHome, "Library", "LaunchAgents", "com.test.gateway.plist");
    expect(fs.existsSync(plistPath)).toBe(true);
    const plist = fs.readFileSync(plistPath, "utf8");
    expect(plist).toContain(path.join(tempRepo, "scripts", "run-gateway-launchd.sh"));
    expect(plist).toContain(runtimeHome);
    expect(execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :KeepAlive", plistPath], {encoding:"utf8"}).trim()).toBe("true");
    expect(execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :ProgramArguments:4", plistPath], {encoding:"utf8"}).trim()).toBe("com.test.gateway");
    expect(fs.existsSync(retiredProxy)).toBe(false);
    expect(fs.readFileSync(launchctlLog,"utf8")).not.toContain("bootstrap gui/"+(process.getuid?.()??0)+" "+retiredProxy);

    expect(fs.readFileSync(launchctlLog, "utf8")).toContain(`bootstrap gui/${process.getuid?.() ?? 0} ${plistPath}`);
    expect(fs.readFileSync(launchctlLog, "utf8")).not.toContain("kickstart");

    const invoke = (action: string, home: string, label = "com.test.gateway", loaded = false) => spawnSync("/bin/bash", [
      path.join(tempScripts, "setup-launchd-service.sh"), action, "--home", home,
      "--repo-dir", tempRepo, "--label", label
    ], {cwd:repoRoot, env:{...process.env, HOME:tempHome, PATH:mockBin+":"+process.env.PATH, MOCK_LOADED:String(loaded)}, encoding:"utf8"});
    const otherHome = path.join(tempHome, "other");
    fs.mkdirSync(otherHome);
    const before = fs.readFileSync(launchctlLog, "utf8");
    for (const action of ["install","start","restart","stop","uninstall"]) {
      const result = invoke(action, otherHome);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("belongs to another installation");
    }
    expect(fs.readFileSync(plistPath, "utf8")).toBe(plist);
    expect(fs.readFileSync(launchctlLog, "utf8")).toBe(before);
    const collision = invoke("install", runtimeHome, "com.test.unknown", true);
    expect(collision.status).toBe(1);
    expect(collision.stderr).toContain("no verified installation plist");
    expect(fs.existsSync(path.join(tempHome,"Library","LaunchAgents","com.test.unknown.plist"))).toBe(false);

    // Isolate OS commands, not the launchd script's control flow.
    for (const [name, body] of [["curl", "exit 1"], ["sleep", "exit 0"], ["lsof", "exit 1"]]) {
      fs.writeFileSync(path.join(mockBin, name!), "#!/bin/bash\n" + body + "\n", { mode: 0o755 });
    }
    for (const args of [["install", "--start"], ["start"], ["restart"]]) {
      const result = spawnSync("/bin/bash", [
        path.join(tempScripts, "setup-launchd-service.sh"), ...args,
        "--home", runtimeHome, "--repo-dir", tempRepo, "--label", "com.test.gateway"
      ], {
        cwd: repoRoot,
        env: {
          ...process.env, HOME: tempHome, PATH: `${mockBin}:${process.env.PATH ?? ""}`,
          BITWARDEN_SECRETS_ENABLED: "false", BITWARDEN_ALLOW_FILE_SECRET_FALLBACK: "false"
        },
        encoding: "utf8"
      });
      expect(result.status, result.stderr).toBe(3);
      expect(result.stdout).not.toMatch(/^(installed|started|restarted):/m);
    }
    // An already-loaded job can still be starting. Neither start nor install
    // may replace that process or reset its durable launch claim.
    fs.writeFileSync(path.join(mockBin,"curl"),'#!/bin/bash\nprintf \'{"ok":true}\\n\'\n',{mode:0o755});
    const beforeLoaded=fs.readFileSync(launchctlLog,"utf8").length;
    const starting=invoke("start",runtimeHome,"com.test.gateway",true);
    expect(starting.status,starting.stderr).toBe(0);
    const reinstall=invoke("install",runtimeHome,"com.test.gateway",true);
    expect(reinstall.status).toBe(1);
    expect(reinstall.stderr).toContain("stop the registered service");
    const loadedCalls=fs.readFileSync(launchctlLog,"utf8").slice(beforeLoaded);
    expect(loadedCalls).not.toMatch(/(?:bootout|bootstrap|kickstart).*com\.test\.gateway(?:\s|$)/m);
    expect(fs.readFileSync(launchctlLog,"utf8")).not.toContain("kickstart");
    // A listener still occupying the port must not be killed or mistaken for a successful restart.
    fs.writeFileSync(path.join(mockBin, "lsof"), "#!/bin/bash\nexit 0\n", {mode:0o755});
    const beforeBusy = fs.readFileSync(launchctlLog,"utf8");
    const busy = invoke("restart", runtimeHome);
    expect(busy.status).toBe(4);
    expect(busy.stderr).toContain("gateway port did not close");
    expect(fs.readFileSync(launchctlLog,"utf8").slice(beforeBusy.length)).not.toContain("bootstrap");

    // When NexusGateway.app is installed for com.nexus.gateway, install and restart keep it as ProgramArguments[0]
    // while leaving ProgramArguments[1..4] unchanged for ownership checks.
    fs.writeFileSync(path.join(mockBin, "lsof"), "#!/bin/bash\nexit 1\n", {mode:0o755});
    const wrapperBin = path.join(tempHome, "Applications", "NexusGateway.app", "Contents", "MacOS", "NexusGateway");
    fs.mkdirSync(path.dirname(wrapperBin), { recursive: true });
    fs.writeFileSync(wrapperBin, "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    const readArg = (file: string, index: number) =>
      execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :ProgramArguments:${index}`, file], { encoding: "utf8" }).trim();
    const runService = (action: string, label: string) => spawnSync("/bin/bash", [
      path.join(tempScripts, "setup-launchd-service.sh"), action, "--home", runtimeHome,
      "--repo-dir", tempRepo, "--label", label
    ], {
      cwd: repoRoot,
      env: {
        ...process.env, HOME: tempHome, PATH: `${mockBin}:${process.env.PATH ?? ""}`,
        BITWARDEN_SECRETS_ENABLED: "false", BITWARDEN_ALLOW_FILE_SECRET_FALLBACK: "false"
      },
      encoding: "utf8"
    });
    const defaultPlist = path.join(tempHome, "Library", "LaunchAgents", "com.nexus.gateway.plist");
    expect(runService("install", "com.nexus.gateway").status).toBe(0);
    expect(readArg(defaultPlist, 0)).toBe(wrapperBin);
    expect(readArg(defaultPlist, 1)).toBe(path.join(tempRepo, "scripts", "run-gateway-launchd.sh"));
    expect(readArg(defaultPlist, 2)).toBe(runtimeHome);
    expect(readArg(defaultPlist, 3)).toBe(tempRepo);
    expect(readArg(defaultPlist, 4)).toBe("com.nexus.gateway");
    expect(runService("restart", "com.nexus.gateway").status).toBe(0);
    expect(readArg(defaultPlist, 0)).toBe(wrapperBin);

    // Non-default labels keep /bin/bash on fresh install, but preserve an existing executable .app wrapper across restart.
    expect(readArg(plistPath, 0)).toBe("/bin/bash");
    const customWrapper = path.join(tempHome, "Applications", "CustomGateway.app", "Contents", "MacOS", "CustomGateway");
    fs.mkdirSync(path.dirname(customWrapper), { recursive: true });
    fs.writeFileSync(customWrapper, "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :ProgramArguments:0 ${customWrapper}`, plistPath]);
    expect(runService("restart", "com.test.gateway").status).toBe(0);
    expect(readArg(plistPath, 0)).toBe(customWrapper);
    fs.rmSync(customWrapper);
    expect(runService("restart", "com.test.gateway").status).toBe(0);
    expect(readArg(plistPath, 0)).toBe("/bin/bash");
  }, 60000);
});
