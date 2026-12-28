import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliPath = path.join(repoRoot, "bin", "nexus");
const controlPath = path.join(repoRoot, "bin", "nexusctl");
const nexusHome = path.join(os.tmpdir(), "nexus-test-home");

function runCli(args: string[]) {
  return execFileSync(args[0] === "opencode" ? controlPath : cliPath, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      CODEX_COMMAND: "",
      OPENCODE_COMMAND: "",
      CLAUDE_COMMAND: "",
      NEXUS_HOME: nexusHome
    },
    encoding: "utf8"
  });
}

function runCliWithEnv(args: string[], env: NodeJS.ProcessEnv) {
  return execFileSync(args[0] === "opencode" ? controlPath : cliPath, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      CODEX_COMMAND: "",
      OPENCODE_COMMAND: "",
      CLAUDE_COMMAND: "",
      ...env
    },
    encoding: "utf8"
  });
}

describe("nexus cli help", () => {
  it("shows top-level command discovery", () => {
    const output = runCli(["--help"]);
    expect(output).toContain("nexus help <tool>");
    expect(output).toContain("subagent");
    expect(output).not.toContain("settings");
    expect(output).toContain("thread");
  });

  it("discovers the Thread operations through installed CLI help",()=>{
    const output=runCli(["thread","--help"]);
    expect(output).toContain("nexus thread receipt");
    expect(output).not.toContain("expectedGeneration");
  });

  it("does not expose the legacy start command", () => {
    const result = spawnSync(controlPath, ["start"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXUS_HOME: nexusHome
      },
      encoding: "utf8"
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("does not expose the daemon-start alias", () => {
    const result = spawnSync(controlPath, ["daemon-start"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXUS_HOME: nexusHome
      },
      encoding: "utf8"
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("prints opencode runtime env without setting XDG_CONFIG_HOME", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-opencode-home-${Date.now()}`);
    const output = runCliWithEnv(["opencode", "status"], {
      HOME: tempHome,
      NEXUS_HOME: path.join(tempHome, ".nexus"),
      OPENCODE_HOME: "",
      XDG_CONFIG_HOME: ""
    });

    expect(output).toContain(`opencode_home=${path.join(tempHome, ".nexus", ".config", "opencode")}`);
    expect(output).toContain(`opencode_config=${path.join(tempHome, ".nexus", ".config", "opencode", "opencode.json")}`);
    expect(output).toContain(`global_config_dir=${path.join(tempHome, ".config", "opencode")}`);
    expect(output).toContain("xdg_config_home=");
  });

  it("dry-runs opencode global config isolation by default", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-opencode-isolate-${Date.now()}`);
    const globalDir = path.join(tempHome, ".config", "opencode");
    const backupDir = path.join(tempHome, ".config", "opencode.backup");
    fs.mkdirSync(globalDir, { recursive: true });
    fs.writeFileSync(path.join(globalDir, "opencode.json"), "{}\n", "utf8");

    const output = runCliWithEnv(["opencode", "isolate-global", "--backup-dir", backupDir], {
      HOME: tempHome,
      NEXUS_HOME: path.join(tempHome, ".nexus")
    });

    expect(output).toContain("dry-run: would move global OpenCode config");
    expect(fs.existsSync(globalDir)).toBe(true);
    expect(fs.existsSync(backupDir)).toBe(false);
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("moves opencode global config only when isolation is explicitly applied", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-opencode-apply-${Date.now()}`);
    const globalDir = path.join(tempHome, ".config", "opencode");
    const backupDir = path.join(tempHome, ".config", "opencode.backup");
    fs.mkdirSync(globalDir, { recursive: true });
    fs.writeFileSync(path.join(globalDir, "opencode.json"), "{}\n", "utf8");

    const output = runCliWithEnv(["opencode", "isolate-global", "--backup-dir", backupDir, "--apply"], {
      HOME: tempHome,
      NEXUS_HOME: path.join(tempHome, ".nexus")
    });

    expect(output).toContain("moved global OpenCode config");
    expect(fs.existsSync(globalDir)).toBe(false);
    expect(fs.existsSync(path.join(backupDir, "opencode.json"))).toBe(true);
    fs.rmSync(tempHome, { recursive: true, force: true });
  });


  it("resolves any native model without registration", () => {
    for (const [model, backend] of [
      ["codex:gpt-not-yet-released", "codex"],
      ["claude:claude-opus-5-6[1m]", "claude"],
      ["opencode:opencode-go/deepseek-v4-flash", "opencode"]
    ] as const) {
      const output = runCli(["subagent", "resolve", "--model", model]);
      expect(output).toContain(`launcher_backend=${backend}`);
      expect(output).toContain(`cli_model=${model.slice(backend.length + 1)}`);
      expect(output).toContain("default_sandbox=read-only");
    }
    expect(() => runCli(["subagent", "resolve", "--model", "codex:--bad"])).toThrow("invalid Codex model reference");
    expect(() => runCli(["subagent", "resolve", "--model", "claude:two words"])).toThrow("invalid Claude model reference");
    expect(() => runCli(["subagent", "resolve", "--model", "gpt-6-luna"])).toThrow("subagent model must be");
  }, 15_000);

  it("resolves native OpenCode models without a stale static catalog entry", () => {
    const output = runCli(["subagent", "resolve", "--model", "opencode:opencode/iceman-free"]);
    expect(output).toContain("launcher_backend=opencode");
    expect(output).toContain("cli_model=opencode/iceman-free");
    expect(output).toContain("default_sandbox=read-only");
    expect(() => runCli(["subagent", "resolve", "--model", "opencode:invalid"])).toThrow("invalid OpenCode model reference");
  });

  it("resolves Claude Code model aliases to the Claude launcher", () => {
    const output = runCli(["subagent", "resolve", "--model", "claude:sonnet"]);
    expect(output).toContain("id=claude:sonnet");
    expect(output).toContain("launcher_backend=claude");
    expect(output).toContain("cli_model=sonnet");
    expect(output).toContain("default_sandbox=read-only");
  }, 15_000);

  it("resolves Claude Fable and version-pinned model IDs", () => {
    const fable = runCli(["subagent", "resolve", "--model", "claude:fable"]);
    const sonnet = runCli(["subagent", "resolve", "--model", "claude:claude-sonnet-5-5"]);
    expect(fable).toContain("cli_model=fable");
    expect(sonnet).toContain("cli_model=claude-sonnet-5-5");
  }, 15_000);

  it("resolves native Antigravity models and applies worker permissions", () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-agy-worker-"));
    try {
      const agy = path.join(tempHome, "agy");
      fs.writeFileSync(agy, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\n', { mode: 0o755 });
      const env = { HOME: tempHome, NEXUS_HOME: path.join(tempHome, ".nexus"), ANTIGRAVITY_COMMAND: agy };
      const model = "antigravity:gemini-4-hydrogen-low";
      expect(runCli(["subagent", "resolve", "--model", model])).toContain("launcher_backend=antigravity");
      expect(runCli(["subagent", "resolve", "--model", "antigravity:new-model"])).toContain("cli_model=new-model");
      expect(() => runCli(["subagent", "resolve", "--model", "antigravity:--bad"])).toThrow("invalid Antigravity model reference");
      const run = (sandbox: string, effort = "xhigh") => runCliWithEnv([
        "subagent", "run", "--no-thread", "--cwd", repoRoot, "--model", model, "--sandbox", sandbox, "--reasoning-effort", effort, "inspect"
      ], env);
      const readOnly = run("read-only");
      expect(readOnly).toContain(repoRoot);
      expect(readOnly).toContain("--new-project");
      expect(readOnly).toContain("--model\ngemini-4-hydrogen-low");
      expect(readOnly).toContain("--effort\nxhigh");
      expect(readOnly).toContain("--mode\nplan\n--sandbox");
      expect(readOnly).not.toContain("--dangerously-skip-permissions");
      expect(run("workspace-write")).toContain("--mode\naccept-edits\n--sandbox");
      expect(run("danger-full-access")).toContain("--dangerously-skip-permissions");
      expect(() => run("read-only", "ultra")).toThrow("Antigravity must be one of low|medium|high|xhigh|max");
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports a backend that cannot list models instead of substituting a snapshot", () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-model-failure-"));
    try {
      const failing = path.join(tempHome, "failing");
      fs.writeFileSync(failing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const result = spawnSync(cliPath, ["subagent", "models"], {
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: tempHome,
          NEXUS_HOME: path.join(tempHome, ".nexus"),
          CODEX_COMMAND: failing,
          OPENCODE_COMMAND: failing,
          ANTIGRAVITY_COMMAND: failing,
          CLAUDE_COMMAND: path.join(tempHome, "missing")
        },
        encoding: "utf8"
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("codex: model listing failed");
      expect(result.stderr).toContain("claude: command not found");
      expect(result.stderr).toContain("opencode: model listing failed");
      expect(result.stderr).toContain("antigravity: model listing failed");
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("doctor reports opencode from PATH", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-doctor-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const fakeOpencode = path.join(fakeBinDir, "opencode");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(fakeOpencode, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });

    const output = runCliWithEnv(["subagent", "doctor"], {
      HOME: tempHome,
      NEXUS_HOME: path.join(tempHome, ".nexus"),
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
    });

    expect(output).toContain(`opencode_command=${fakeOpencode}`);
    expect(output).toContain("antigravity_command=");
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it.each([
    ["codex", "CODEX_COMMAND", "codex:gpt-5.4-mini"],
    ["opencode", "OPENCODE_COMMAND", "opencode:opencode-go/deepseek-v4-flash"],
    ["claude", "CLAUDE_COMMAND", "claude:sonnet"]
  ])("resolves %s workers outside PATH and honors explicit commands", (backend, envKey, model) => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-worker-path-"));
    try {
      const nvmBin = path.join(tempHome, ".nvm/versions/node/v24.0.0/bin");
      fs.mkdirSync(nvmBin, { recursive: true });
      const script = "#!/bin/sh\nprintf '%s\\n' NEXUS_PATH_OK\n";
      const nvmCommand = path.join(nvmBin, backend);
      fs.writeFileSync(nvmCommand, script, { mode: 0o755 });
      const env = {
        HOME: tempHome,
        NEXUS_HOME: path.join(tempHome, ".nexus"),
        PATH: "/usr/bin:/bin",
        CODEX_COMMAND: "",
        OPENCODE_COMMAND: "",
        CLAUDE_COMMAND: ""
      };
      const args = ["subagent", "run", "--no-thread", "--cwd", repoRoot, "--model", model, "inspect"];
      expect(runCliWithEnv(["subagent", "doctor"], env)).toContain(`${backend}_command=${nvmCommand}`);
      expect(runCliWithEnv(args, env)).toContain("NEXUS_PATH_OK");

      const configuredCommand = path.join(tempHome, "configured-worker");
      fs.writeFileSync(configuredCommand, script.replace("PATH_OK", "CONFIGURED_OK"), { mode: 0o755 });
      const configuredEnv = { ...env, [envKey]: configuredCommand };
      expect(runCliWithEnv(["subagent", "doctor"], configuredEnv)).toContain(`${backend}_command=${configuredCommand}`);
      expect(runCliWithEnv(args, configuredEnv)).toContain("NEXUS_CONFIGURED_OK");
      expect(() => runCliWithEnv(args, { ...env, [envKey]: path.join(tempHome, "missing") }))
        .toThrow(`${backend} command not found`);
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses configured commands for live model discovery", () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-model-path-"));
    try {
      const codex = path.join(tempHome, "custom-codex");
      const opencode = path.join(tempHome, "custom-opencode");
      const agy = path.join(tempHome, "custom-agy");
      fs.writeFileSync(codex, `#!/bin/sh
printf '%s\\n' '{"models":[{"slug":"path-probe-model"}]}'
`, { mode: 0o755 });
      fs.writeFileSync(opencode, `#!/bin/sh
printf '%s\\n' 'opencode-go/path-probe-model'
`, { mode: 0o755 });
      fs.writeFileSync(agy, "#!/bin/sh\nprintf '%s\\n' 'path-probe-model   Probe Model'\n", { mode: 0o755 });
      const output = runCliWithEnv(["subagent", "models"], {
        HOME: tempHome,
        NEXUS_HOME: path.join(tempHome, ".nexus"),
        ANTIGRAVITY_COMMAND: agy,
        CODEX_COMMAND: codex,
        OPENCODE_COMMAND: opencode,
        PATH: `${tempHome}:/usr/bin:/bin`
      });
      expect(output).toContain("codex:path-probe-model");
      expect(output).toContain("opencode:opencode-go/path-probe-model");
      expect(output).toContain("antigravity:path-probe-model");
      expect(output).not.toContain("antigravity:gemini-4-hydrogen-low");
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("runs Claude workers in non-interactive no-MCP permission-bypass mode", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-claude-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const fakeClaude = path.join(fakeBinDir, "claude");
    const argsPath = path.join(tempHome, "claude-args.json");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      fakeClaude,
      ["#!/bin/sh", `printf '%s' "$*" > '${argsPath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    runCliWithEnv(["subagent", "run", "--no-thread", "--cwd", repoRoot, "--sandbox", "danger-full-access", "--model", "claude:sonnet", "inspect this repo"], {
      NEXUS_HOME: path.join(tempHome, ".nexus"),
      CLAUDE_COMMAND: fakeClaude,
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
    });

    const args = fs.readFileSync(argsPath, "utf8");
    expect(args).toContain("-p");
    expect(args).toContain("--model sonnet");
    expect(args).toContain("--output-format json");
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--no-chrome");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).toContain("inspect this repo");
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("uses the read-only profile for Claude and OpenCode workers", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-read-only-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const claudeArgsPath = path.join(tempHome, "claude-args.txt");
    const opencodeStatePath = path.join(tempHome, "opencode-state.txt");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, "claude"),
      ["#!/bin/sh", `printf '%s' "$*" > '${claudeArgsPath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(fakeBinDir, "opencode"),
      ["#!/bin/sh", `printf '%s\\n%s' "$OPENCODE_CONFIG_CONTENT" "$*" > '${opencodeStatePath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );
    const env = {
      NEXUS_HOME: path.join(tempHome, ".nexus"),
      CLAUDE_COMMAND: path.join(fakeBinDir, "claude"),
      OPENCODE_COMMAND: path.join(fakeBinDir, "opencode"),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({username:"inline-worker"}),
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
    };

    runCliWithEnv(["subagent", "run", "--no-thread", "--cwd", repoRoot, "--model", "claude:sonnet", "inspect this repo"], env);
    runCliWithEnv(
      ["subagent", "run", "--no-thread", "--cwd", repoRoot, "--model", "opencode:opencode/deepseek-v4-flash-free", "inspect this repo"],
      env
    );

    const claudeArgs = fs.readFileSync(claudeArgsPath, "utf8");
    const opencodeState = fs.readFileSync(opencodeStatePath, "utf8");
    expect(claudeArgs).toContain("--tools Read,Glob,Grep");
    expect(claudeArgs).not.toContain("--dangerously-skip-permissions");
    const workerConfig = JSON.parse(opencodeState.split("\n")[0]!);
    expect(workerConfig.username).toBe("inline-worker");
    expect(workerConfig.permissions).toEqual([{action:"*",resource:"*",effect:"deny"}, ...["read","glob","grep"].map(action=>({action,resource:"*",effect:"allow"}))]);
    expect(opencodeState).toContain("run --standalone -m");
    expect(opencodeState).not.toContain("--pure");
    expect(opencodeState).not.toContain("--dir");
    expect(opencodeState).not.toContain("--auto");
    fs.rmSync(tempHome, { recursive: true, force: true });
  }, 15_000);

  it("uses OpenCode's auto-approval profile for danger-full-access workers", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-opencode-danger-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const statePath = path.join(tempHome, "opencode-state.txt");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, "opencode"),
      ["#!/bin/sh", `printf '%s\\n%s' "$OPENCODE_CONFIG_CONTENT" "$*" > '${statePath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    runCliWithEnv(
      [
        "subagent",
        "run",
        "--no-thread",
        "--cwd",
        repoRoot,
        "--sandbox",
        "danger-full-access",
        "--model",
        "opencode:opencode/deepseek-v4-flash-free",
        "inspect this repo"
      ],
      {
        NEXUS_HOME: path.join(tempHome, ".nexus"),
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
      }
    );

    const state = fs.readFileSync(statePath, "utf8");
    expect(JSON.parse(state.split("\n")[0]!).permissions).toEqual([{action:"*",resource:"*",effect:"allow"}]);
    expect(state).toContain("--auto");
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("uses Codex's approval-and-sandbox bypass for danger-full-access workers", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-codex-danger-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const argsPath = path.join(tempHome, "codex-args.txt");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, "codex"),
      ["#!/bin/sh", `printf '%s' "$*" > '${argsPath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    runCliWithEnv(
      [
        "subagent",
        "run",
        "--no-thread",
        "--cwd",
        repoRoot,
        "--sandbox",
        "danger-full-access",
        "--model",
        "codex:gpt-5.4-mini",
        "inspect this repo"
      ],
      {
        NEXUS_HOME: path.join(tempHome, ".nexus"),
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
      }
    );

    const args = fs.readFileSync(argsPath, "utf8");
    expect(args).toContain("exec");
    expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).not.toContain("-s danger-full-access");
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("forwards explicit reasoning effort to Codex workers", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-codex-effort-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const argsPath = path.join(tempHome, "codex-args.txt");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, "codex"),
      ["#!/bin/sh", `printf '%s' "$*" > '${argsPath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    runCliWithEnv(
      [
        "subagent",
        "run",
        "--no-thread",
        "--cwd",
        repoRoot,
        "--sandbox",
        "read-only",
        "--model",
        "codex:gpt-6-luna",
        "--reasoning-effort",
        "xhigh",
        "inspect this repo"
      ],
      {
        NEXUS_HOME: path.join(tempHome, ".nexus"),
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
      }
    );

    const args = fs.readFileSync(argsPath, "utf8");
    expect(args).toContain("-m gpt-6-luna");
    expect(args).toContain('-c model_reasoning_effort="xhigh"');
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("forwards explicit reasoning effort to Claude workers", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-claude-effort-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const argsPath = path.join(tempHome, "claude-args.txt");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, "claude"),
      ["#!/bin/sh", `printf '%s' "$*" > '${argsPath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    runCliWithEnv(
      ["subagent", "run", "--no-thread", "--cwd", repoRoot, "--model", "claude:sonnet", "--reasoning-effort", "xhigh", "inspect this repo"],
      {
        NEXUS_HOME: path.join(tempHome, ".nexus"),
        CLAUDE_COMMAND: path.join(fakeBinDir, "claude"),
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
      }
    );

    const args = fs.readFileSync(argsPath, "utf8");
    expect(args).toContain("--effort xhigh");
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("rejects reasoning effort when the selected launcher cannot forward it", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-opencode-effort-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(path.join(fakeBinDir, "opencode"), "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });

    expect(() =>
      runCliWithEnv(
        [
          "subagent",
          "run",
          "--no-thread",
          "--cwd",
          repoRoot,
          "--model",
          "opencode:opencode/deepseek-v4-flash-free",
          "--reasoning-effort",
          "xhigh",
          "inspect this repo"
        ],
        {
          NEXUS_HOME: path.join(tempHome, ".nexus"),
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
        }
      )
    ).toThrow("subagent run --reasoning-effort is not supported by the OpenCode launcher");
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("isolates Codex subagents and disables unsupported Spark reasoning summaries", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-spark-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    const statePath = path.join(tempHome, "codex-state.txt");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, "codex"),
      ["#!/bin/sh", `printf '%s\\n%s' "$CODEX_HOME" "$*" > '${statePath}'`, ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    const managedHome = path.join(tempHome, ".nexus");
    runCliWithEnv(
      ["subagent", "run", "--no-thread", "--cwd", repoRoot, "--sandbox", "read-only", "--model", "codex:gpt-6-luna", "inspect this repo"],
      {
        HOME: tempHome,
        NEXUS_HOME: managedHome,
        CODEX_HOME: "",
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
      }
    );

    const [codexHome, args] = fs.readFileSync(statePath, "utf8").split("\n", 2);
    expect(codexHome).toBe(path.join(managedHome, ".codex"));
    expect(args).toContain("-m gpt-6-luna");
    expect(args).not.toContain("model_reasoning_summary");
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("runs an explicit subagent doctor smoke request", () => {
    const tempHome = path.join(os.tmpdir(), `nexus-subagents-doctor-${Date.now()}`);
    const fakeBinDir = path.join(tempHome, "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, "codex"),
      ["#!/bin/sh", "printf '%s\\n' NEXUS_SUBAGENT_SMOKE_OK", ""].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    const output = runCliWithEnv(
      ["subagent", "doctor", "--model", "codex:gpt-6-luna", "--smoke", "--cwd", repoRoot],
      {
        HOME: tempHome,
        NEXUS_HOME: path.join(tempHome, ".nexus"),
        CODEX_HOME: "",
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`
      }
    );

    expect(output).toContain("cli_model=gpt-6-luna");
    expect(output).toContain("subagent_smoke=ok");
    fs.rmSync(tempHome, { recursive: true, force: true });
  }, 15_000);

  it("rejects removed task identity options without looping", () => {
    const run = (args: string[]) =>
      spawnSync(cliPath, args, {
        cwd: repoRoot,
        env: {
          ...process.env,
          NEXUS_HOME: nexusHome
        },
        encoding: "utf8",
        timeout: 2_000
      });

    const explicitConversation = run(["task", "run", "--conversation-id", "conv-1", "--", "true"]);
    expect(explicitConversation.error).toBeUndefined();
    expect(explicitConversation.status).toBe(2);
    expect(explicitConversation.stderr).toContain("task run no longer accepts --conversation-id");

    const explicitCurrentThread = run(["task", "run", "--current-thread", "--", "true"]);
    expect(explicitCurrentThread.error).toBeUndefined();
    expect(explicitCurrentThread.status).toBe(2);
    expect(explicitCurrentThread.stderr).toContain("task run uses the current thread by default");

    const missingCommand = run(["task", "run"]);
    expect(missingCommand.error).toBeUndefined();
    expect(missingCommand.status).toBe(2);
    expect(missingCommand.stderr).toContain("task run requires a command after --");

    const missingTail = run(["task", "logs", "task-1", "--tail"]);
    expect(missingTail.error).toBeUndefined();
    expect(missingTail.status).toBe(2);
    expect(missingTail.stderr).toContain("task logs --tail requires a value");

    const missingSubagentPrompt = run(["subagent", "run", "--model", "codex:gpt-5.4-mini"]);
    expect(missingSubagentPrompt.error).toBeUndefined();
    expect(missingSubagentPrompt.status).toBe(2);
    expect(missingSubagentPrompt.stderr).toContain("subagent run requires --prompt-file <path>, --stdin or <message...>");

    const invalidReasoning = run(["subagent", "run", "--model", "codex:gpt-5.4-mini", "--reasoning-effort", "extreme", "inspect"]);
    expect(invalidReasoning.error).toBeUndefined();
    expect(invalidReasoning.status).toBe(2);
    expect(invalidReasoning.stderr).toContain("subagent run --reasoning-effort must be one of");
  });

  it("rejects options for the graceful restart command", () => {
    const result = spawnSync(controlPath, ["restart", "--wait"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXUS_HOME: nexusHome
      },
      encoding: "utf8"
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("nexusctl restart requests a graceful restart; no options are accepted");
  });
});
