import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const toolPath = path.join(repoRoot, "scripts", "cli", "computer", "computer-tool.mjs");

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function writeDriverMock(dir: string): string {
  const scriptPath = path.join(dir, "mock-cua-driver.mjs");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
while (args.length > 0 && !["--version", "call", "status", "permissions"].includes(args[0])) {
  args.shift();
}
if (args[0] === "--version") {
  console.log("cua-driver 0.43.2");
  process.exit(0);
}
if (args[0] === "status") { console.log("running"); process.exit(0); }
if (args[0] === "permissions") { console.log(JSON.stringify({accessibility:process.env.MOCK_CUA_ACCESSIBILITY_FALSE !== "1",screen_recording:true,source:{attribution:"driver-daemon"}})); process.exit(0); }

if (args[0] !== "call") {
  console.error("unexpected args: " + JSON.stringify(args));
  process.exit(1);
}
const tool = args[1];
const payloadArg = args[2];
const payload = payloadArg && payloadArg.startsWith("{") ? JSON.parse(payloadArg) : {};
const screenshotFlagIndex = args.indexOf("--screenshot-out-file");
if (screenshotFlagIndex >= 0) {
  const target = args[screenshotFlagIndex + 1];
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "mock-image", "utf8");
}
if (tool === "check_permissions") {
  console.log(JSON.stringify({ accessibility: true, screen_recording: true }));
  process.exit(0);
}
if (tool === "list_apps") {
  console.log(JSON.stringify([{ bundle_id: "com.apple.Finder", name: "Finder" }]));
  process.exit(0);
}
if (tool === "get_window_state") { console.log(JSON.stringify({ snapshot_id:"s0000002a", tree_markdown:"[1] Button", screenshot_width:1, screenshot_height:1, payload })); process.exit(0); }
if (tool === "list_windows") {
  console.log(JSON.stringify({
    current_space_id: 1,
    windows: [
      { app_name: "Google Chrome", title: "Sign in - Google Accounts", on_current_space: true, pid: 42, window_id: 7 },
      { app_name: "Terminal", title: "zsh", on_current_space: false, pid: 10, window_id: 9 }
    ]
  }));
  process.exit(0);
}
if (tool === "screenshot" && process.env.MOCK_CUA_SCREENSHOT_UNKNOWN === "1") {
  console.error("Unknown tool: screenshot");
  process.exit(1);
}
if (tool === "screenshot") {
  console.log("✅ Window screenshot — 951x985 png [window_id: " + String(payload.window_id) + "]");
  process.exit(0);
}
if (tool === "click") {
  console.log(JSON.stringify({ ok: true, tool, payload }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true, tool, payload }));
`,
    "utf8"
  );
  return scriptPath;
}

function writeBashMock(dir: string): string {
  const scriptPath = path.join(dir, "bash");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from "node:fs";

const logPath = process.env.BASH_MOCK_LOG_PATH;
if (!logPath) {
  console.error("missing BASH_MOCK_LOG_PATH");
  process.exit(1);
}
fs.writeFileSync(logPath, JSON.stringify(process.argv.slice(2)), "utf8");
process.exit(0);
`,
    "utf8"
  );
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function runTool(args: string[], env: Record<string, string>) {
  return execFileSync("node", [toolPath, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...env
    },
    encoding: "utf8"
  });
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("computer-tool", () => {
  it("reports missing driver in status without failing", () => {
    const workspaceDir = makeTempDir("computer-tool-status-");
    const output = runTool(["status"], {
      NEXUS_WORKSPACE_DIR: workspaceDir,
      NEXUS_COMPUTER_DRIVER_COMMAND: "definitely-missing-cua-driver"
    });
    const parsed = JSON.parse(output);
    expect(parsed.status).toBe("missing");
    expect(parsed.installHint).toBe("nexus computer install-driver");
  });

  it("finds the official user-local CLI without requiring PATH edits", () => {
    const home = makeTempDir("computer-tool-home-");
    const bin = path.join(home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const driver = writeDriverMock(home);
    fs.chmodSync(driver, 0o755);
    fs.symlinkSync(driver, path.join(bin, "cua-driver"));
    const output = runTool(["status"], {
      HOME: home,
      NEXUS_HOME: home,
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`
    });
    const parsed = JSON.parse(output);
    expect(parsed.status).toBe("ok");
    expect(parsed.command).toBe(path.join(bin, "cua-driver"));
    expect(parsed.version).toBe("cua-driver 0.43.2");
    expect(parsed.ready).toBe(true);
  });

  it("reports missing Accessibility as not ready even when the driver is running", () => {
    const tmp = makeTempDir("computer-tool-permissions-");
    const mockDriver = writeDriverMock(tmp);
    const parsed = JSON.parse(runTool(["status"], {
      NEXUS_WORKSPACE_DIR: tmp,
      NEXUS_COMPUTER_DRIVER_COMMAND: "node",
      NEXUS_COMPUTER_DRIVER_ARGS: JSON.stringify([mockDriver]),
      MOCK_CUA_ACCESSIBILITY_FALSE: "1"
    }));
    expect(parsed.status).toBe("ok");
    expect(parsed.running).toBe(true);
    expect(parsed.ready).toBe(false);
    expect(parsed.hint).toContain("permissions grant");
    expect(parsed.permissions.accessibility).toBe(false);
  });

  it("writes screenshots to generated/ when no path is provided", () => {
    const tmp = makeTempDir("computer-tool-shot-");
    const workspaceDir = path.join(tmp, "workspace");
    const mockDriver = writeDriverMock(tmp);
    const output = runTool(["screenshot", "--pid", "42", "--window-id", "42"], {
      NEXUS_WORKSPACE_DIR: workspaceDir,
      NEXUS_COMPUTER_DRIVER_COMMAND: "node",
      NEXUS_COMPUTER_DRIVER_ARGS: JSON.stringify([mockDriver])
    });
    const parsed = JSON.parse(output);
    expect(parsed.screenshotPath).toContain(path.join("workspace", "generated", "computer-shot-"));
    expect(fs.readFileSync(parsed.screenshotPath, "utf8")).toBe("mock-image");
    expect(parsed.snapshot_id).toBe("s0000002a");
    expect(parsed.payload.include_accessibility_tree).toBe(false);
  });

  it("captures the screenshot directly without a deprecated screenshot tool", () => {
    const tmp = makeTempDir("computer-tool-shot-fallback-");
    const workspaceDir = path.join(tmp, "workspace");
    const mockDriver = writeDriverMock(tmp);
    const output = runTool(["screenshot", "--pid", "42", "--window-id", "7"], {
      NEXUS_WORKSPACE_DIR: workspaceDir,
      NEXUS_COMPUTER_DRIVER_COMMAND: "node",
      NEXUS_COMPUTER_DRIVER_ARGS: JSON.stringify([mockDriver]),
      MOCK_CUA_SCREENSHOT_UNKNOWN: "1"
    });
    const parsed = JSON.parse(output);
    expect(parsed.screenshotPath).toContain(path.join("workspace", "generated", "computer-shot-"));
    expect(fs.readFileSync(parsed.screenshotPath, "utf8")).toBe("mock-image");
    expect(parsed.payload.pid).toBe(42);
    expect(parsed.payload.window_id).toBe(7);
    expect(parsed.payload.session).toMatch(/^nexus-/);
  });

  it("requires explicit window targeting for mutation commands", () => {
    const tmp = makeTempDir("computer-tool-target-");
    const mockDriver = writeDriverMock(tmp);
    const result = spawnSync("node", [toolPath, "click", "--pid", "10", "--x", "1", "--y", "2"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXUS_COMPUTER_DRIVER_COMMAND: "node",
        NEXUS_COMPUTER_DRIVER_ARGS: JSON.stringify([mockDriver]),
        NEXUS_WORKSPACE_DIR: tmp
      },
      encoding: "utf8"
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("click requires --window-id");
  });

  it("filters windows by app/title/current-space", () => {
    const tmp = makeTempDir("computer-tool-windows-");
    const mockDriver = writeDriverMock(tmp);
    const output = runTool(
      ["list-windows", "--app-name-contains", "chrome", "--title-contains", "google", "--on-current-space", "true"],
      {
        NEXUS_COMPUTER_DRIVER_COMMAND: "node",
        NEXUS_COMPUTER_DRIVER_ARGS: JSON.stringify([mockDriver]),
        NEXUS_WORKSPACE_DIR: tmp
      }
    );
    const parsed = JSON.parse(output);
    expect(parsed.windows).toHaveLength(1);
    expect(parsed.windows[0].window_id).toBe(7);
  });

  it("runs install-driver via bash and honors NEXUS_COMPUTER_INSTALL_URL", () => {
    const tmp = makeTempDir("computer-tool-install-");
    const workspaceDir = path.join(tmp, "workspace");
    const logPath = path.join(tmp, "bash-log.json");
    writeBashMock(tmp);
    const installUrl = "https://example.com/custom-install.sh";
    const curlLogPath = path.join(tmp, "curl-log.json");
    fs.writeFileSync(path.join(tmp, "curl"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.CURL_MOCK_LOG_PATH, JSON.stringify(process.argv.slice(2)));
console.log("# mock installer");
`, { mode: 0o755 });
    const mockDriver = writeDriverMock(tmp);

    const output = runTool(["install-driver"], {
      NEXUS_WORKSPACE_DIR: workspaceDir,
      NEXUS_COMPUTER_INSTALL_URL: installUrl,
      BASH_MOCK_LOG_PATH: logPath,
      CURL_MOCK_LOG_PATH: curlLogPath,
      NEXUS_COMPUTER_DRIVER_COMMAND: "node",
      NEXUS_COMPUTER_DRIVER_ARGS: JSON.stringify([mockDriver]),
      PATH: `${tmp}:${process.env.PATH ?? ""}`
    });

    const parsed = JSON.parse(output);
    expect(parsed.status).toBe("installed");
    expect(parsed.installUrl).toBe(installUrl);
    expect(parsed.command).toBe("node");

    const invoked = JSON.parse(fs.readFileSync(logPath, "utf8")) as string[];
    expect(invoked).toEqual(["-s", "--", "--no-connect", "--no-test", "--no-modify-path"]);
    expect(JSON.parse(fs.readFileSync(curlLogPath, "utf8"))).toEqual(["-fsSL", installUrl]);
  });

  it("accepts whitespace-separated NEXUS_COMPUTER_DRIVER_ARGS for status", () => {
    const tmp = makeTempDir("computer-tool-driver-args-");
    const workspaceDir = path.join(tmp, "workspace");
    const mockDriver = writeDriverMock(tmp);
    const output = runTool(["status"], {
      NEXUS_WORKSPACE_DIR: workspaceDir,
      NEXUS_COMPUTER_DRIVER_COMMAND: "node",
      NEXUS_COMPUTER_DRIVER_ARGS: `${mockDriver} --flag-a=value-a`
    });
    const parsed = JSON.parse(output);
    expect(parsed.status).toBe("ok");
    expect(parsed.command).toBe("node");
    expect(parsed.args).toEqual([mockDriver, "--flag-a=value-a"]);
    expect(parsed.invocation).toContain(mockDriver);
    expect(parsed.permissions).toMatchObject({ accessibility: true, screen_recording: true });
  });
});
