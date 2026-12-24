#!/usr/bin/env node
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  fail,
  loadNexusDotenv,
  parseArgs,
  resolvePathLike
} from "../lib/cli-common.mjs";

const defaultDriverPath = path.join(os.homedir(), ".local", "bin", "cua-driver");
const DEFAULT_DRIVER_COMMAND = String(process.env.NEXUS_COMPUTER_DRIVER_COMMAND ??
  (fs.existsSync(defaultDriverPath) ? defaultDriverPath : "cua-driver")).trim() || "cua-driver";
const DEFAULT_INSTALL_URL =
  String(process.env.NEXUS_COMPUTER_INSTALL_URL ?? "https://cua.ai/driver/install.sh").trim() ||
  "https://cua.ai/driver/install.sh";

let activeComputerCommand = "unknown";
let outputPretty = false;
let outputFull = false;

function usage() {
  console.log(`Usage:
  nexus computer status
  nexus computer install-driver
  nexus computer list-apps
  nexus computer launch-app --bundle-id <bundle-id>
  nexus computer list-windows [--pid <pid>] [--app-name-contains <text>] [--title-contains <text>] [--on-current-space <true|false>]
  nexus computer activate-window --pid <pid> --window-id <id>
  nexus computer get-window-state --pid <pid> --window-id <id> [--session <label>] [--path <file>] [--query <text>] [--max-image-dimension <px>]
  nexus computer screenshot --pid <pid> --window-id <id> [--session <label>] [--path <file>]
  nexus computer click --pid <pid> --window-id <id> (--element-token <snapshot:row> | (--x <n> --y <n>)) [--count <1..3>] [--action <name>] [--modifier <csv>] [--delivery-mode <background|foreground>] [--session <label>]
  nexus computer double-click --pid <pid> --window-id <id> (--element-token <snapshot:row> | (--x <n> --y <n>)) [--modifier <csv>] [--delivery-mode <background|foreground>] [--session <label>]
  nexus computer drag --pid <pid> --window-id <id> --from-x <n> --from-y <n> --to-x <n> --to-y <n> [--delivery-mode <background|foreground>] [--session <label>]
  nexus computer scroll --pid <pid> --window-id <id> --direction <up|down|left|right> [--amount <n>] [--by <line|page>] [--element-token <snapshot:row>] [--delivery-mode <background|foreground>] [--session <label>]
  nexus computer type --pid <pid> --window-id <id> --text <text> [--element-token <snapshot:row>] [--delay-ms <n>] [--delivery-mode <background|foreground>] [--session <label>]
  nexus computer press-key --pid <pid> --window-id <id> --key <key> [--element-token <snapshot:row>] [--delivery-mode <background|foreground>] [--session <label>]
  nexus computer hotkey --pid <pid> --window-id <id> --keys <cmd,c> [--delivery-mode <background|foreground>] [--session <label>]

Notes:
  - This wrapper targets Cua Driver on macOS and shells out to \`cua-driver call ...\`.
  - Mutation commands require explicit \`--window-id\` so nexus never picks a target window implicitly.
  - \`activate-window\` uses Cua Driver bring_to_front; other actions use background delivery by default.
  - \`element-token\` comes from \`get-window-state\` snapshot_id:row; reuse the same --session for all calls.

Environment:
  NEXUS_COMPUTER_DRIVER_COMMAND   Default: cua-driver
  NEXUS_COMPUTER_DRIVER_ARGS      Optional CLI prefix (advanced testing)\n  NEXUS_COMPUTER_SESSION          Optional public label shared between CLI invocations
  NEXUS_COMPUTER_INSTALL_URL      Default: ${DEFAULT_INSTALL_URL}
  NEXUS_WORKSPACE_DIR             Generated screenshots default to $NEXUS_WORKSPACE_DIR/generated/

Output:
  Default output is compact and command-specific. Use --full for the complete driver payload or --pretty for indented JSON.
`);
}

function parseDriverArgsEnv() {
  const raw = process.env.NEXUS_COMPUTER_DRIVER_ARGS;
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      fail("NEXUS_COMPUTER_DRIVER_ARGS must be a JSON string array");
    }
    return parsed;
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

function commandExists(command) {
  if (!command) return false;
  if (command.includes("/") || command.startsWith(".")) {
    return fs.existsSync(command);
  }
  const result = spawnSync("bash", ["-lc", 'command -v -- "$1" >/dev/null 2>&1', "nexus-command-lookup", command], { stdio: "ignore" });
  return result.status === 0;
}

function parseIntFlag(raw, name, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`Invalid --${name}: ${raw}`);
  }
  return value;
}

function parseNumberFlag(raw, name) {
  const value = Number(String(raw));
  if (!Number.isFinite(value)) {
    fail(`Invalid --${name}: ${raw}`);
  }
  return value;
}

function parseCsv(raw) {
  return String(raw)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseDeliveryMode(raw) {
  if (raw !== "background" && raw !== "foreground") fail("delivery-mode must be background or foreground");
  return raw;
}

function parseBoolean(raw, name) {
  const value = String(raw).trim().toLowerCase();
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  fail(`Invalid --${name}: ${raw}`);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function defaultGeneratedPath(workspaceDir, prefix, extension) {
  const generatedDir = path.join(workspaceDir, "generated");
  ensureDir(generatedDir);
  return path.join(generatedDir, `${prefix}-${Date.now()}.${extension}`);
}

function maybeParseJson(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function withArtifactPath(result, key, filePath) {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return {
      ...result,
      [key]: filePath
    };
  }
  return {
    message: result,
    [key]: filePath
  };
}

function driverInvocation(command, driverArgs) {
  return [command, ...driverArgs].join(" ");
}

function runDriver(command, driverArgs, args, { allowFailure = false, stdio = "pipe", timeout = 30_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const result = spawnSync(command, [...driverArgs, ...args], {
    encoding: "utf8",
    stdio,
    timeout,
    maxBuffer
  });
  if (result.error) {
    if (allowFailure) return result;
    fail(result.error.message);
  }
  if (result.status !== 0 && !allowFailure) {
    const stderr = String(result.stderr ?? "").trim();
    const stdout = String(result.stdout ?? "").trim();
    if (activeComputerCommand === "type") fail("Cua Driver typing failed; inspect the selected window before retrying.");
    fail(stderr || stdout || `computer driver failed with exit code ${result.status ?? "unknown"}`);
  }
  return result;
}

function ensureDriverInstalled(command) {
  if (!commandExists(command)) {
    fail(`cua-driver is not installed or not found. Run: nexus computer install-driver`);
  }
}

function runDriverCall(command, driverArgs, toolName, payload = undefined, extraArgs = []) {
  ensureDriverInstalled(command);
  const args = ["call", toolName];
  if (payload !== undefined) {
    args.push(JSON.stringify(payload));
  }
  args.push(...extraArgs);
  const result = runDriver(command, driverArgs, args);
  return maybeParseJson(result.stdout);
}

function clipOutputText(value, max = 320) {
  const text = String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function pickOutputFields(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const output = {};
  for (const field of fields) {
    if (value[field] !== undefined && value[field] !== null && value[field] !== "") {
      output[field] = value[field];
    }
  }
  return output;
}

function compactWindow(window) {
  return pickOutputFields(window, [
    "pid",
    "window_id",
    "app_name",
    "title",
    "on_current_space",
    "focused",
    "bounds"
  ]);
}

function compactApp(app) {
  return pickOutputFields(app, ["bundle_id", "bundleId", "name", "app_name", "path", "pid"]);
}

function compactComputerValue(value, depth = 0) {
  if (typeof value === "string") return clipOutputText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 40).map((item) => compactComputerValue(item, depth + 1));
    return items.length === value.length ? items : { count: value.length, items, truncated: true };
  }
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 40)) {
    if (key === "windows" && Array.isArray(item)) {
      output[key] = item.slice(0, 100).map(compactWindow);
    } else if (key === "apps" && Array.isArray(item)) {
      output[key] = item.slice(0, 100).map(compactApp);
    } else if (key === "elements" && Array.isArray(item)) {
      output[key] = item.slice(0, 120).map((element) => pickOutputFields(element, [
        "index",
        "role",
        "title",
        "label",
        "name",
        "value",
        "enabled",
        "bounds"
      ]));
    } else {
      output[key] = compactComputerValue(item, depth + 1);
    }
  }
  if (Object.keys(value).length > 40) output.truncatedKeys = Object.keys(value).length - 40;
  return output;
}

function compactComputerPayload(value) {
  if (outputFull) return value;
  if (activeComputerCommand === "list-apps" && Array.isArray(value)) {
    const apps = value.slice(0, 100).map(compactApp);
    return apps.length === value.length ? apps : { count: value.length, apps, truncated: true };
  }
  if (!value || typeof value !== "object") return compactComputerValue(value);
  const output = compactComputerValue(value);
  for (const key of ["windows", "apps", "elements"]) {
    if (!Array.isArray(value[key]) || !Array.isArray(output[key])) continue;
    if (value[key].length > output[key].length) {
      output[`${key.slice(0, -1)}Count`] = value[key].length;
      output[`${key}Truncated`] = true;
    }
  }
  return output;
}

function printJson(value) {
  console.log(JSON.stringify(compactComputerPayload(value), null, outputPretty ? 2 : 0));
}

function filterWindows(windows, flags) {
  let out = Array.isArray(windows) ? windows.slice() : [];
  if (flags["app-name-contains"]) {
    const needle = String(flags["app-name-contains"]).toLowerCase();
    out = out.filter((window) => String(window?.app_name ?? "").toLowerCase().includes(needle));
  }
  if (flags["title-contains"]) {
    const needle = String(flags["title-contains"]).toLowerCase();
    out = out.filter((window) => String(window?.title ?? "").toLowerCase().includes(needle));
  }
  if (flags["on-current-space"] !== undefined) {
    const expected = parseBoolean(flags["on-current-space"], "on-current-space");
    out = out.filter((window) => Boolean(window?.on_current_space) === expected);
  }
  return out;
}


function requireWindowTarget(flags, commandName) {
  if (!flags["window-id"]) {
    fail(`${commandName} requires --window-id`);
  }
}

function requirePid(flags, commandName) {
  if (!flags.pid) {
    fail(`${commandName} requires --pid`);
  }
  return parseIntFlag(flags.pid, "pid", { min: 1 });
}

const driverCommand = DEFAULT_DRIVER_COMMAND;
const driverArgs = parseDriverArgsEnv();
const { nexusHome } = loadNexusDotenv();
const workspaceDir = resolvePathLike(
  process.env.NEXUS_WORKSPACE_DIR || path.join(nexusHome, "artifacts")
);
const defaultSession = "nexus-" + createHash("sha256").update(workspaceDir).digest("hex").slice(0, 20);

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  const session = String(flags.session || process.env.NEXUS_COMPUTER_SESSION || defaultSession);
  if (!/^[a-zA-Z0-9._:-]{1,100}$/.test(session)) fail("Invalid computer session label.");
  const withSession = (payload) => ({ ...payload, session });
  const target = (pid, windowId) => ({ target: { kind: "window", pid, window_id: windowId }, session });
  const tokenTarget = (token, pid, windowId) => token ? { element_token: token, session } : target(pid, windowId);
  const tokenFlag = () => {
    const token = flags["element-token"];
    if (token === undefined) return null;
    if (!/^s[0-9a-fA-F]+:[0-9]+$/.test(String(token))) fail("--element-token must be snapshot_id:row from get-window-state.");
    return String(token);
  };
  activeComputerCommand = command || "help";
  outputPretty = flags.pretty === "true";
  outputFull = flags.full === "true";

  if (!command || command === "help" || command === "--help" || command === "-h") {
    usage();
    return;
  }

  if (command === "install-driver") {
    const installUrl = DEFAULT_INSTALL_URL;
    const download = spawnSync("curl", ["-fsSL", installUrl], {
      encoding: "utf8"
    });
    if (download.error || download.status !== 0) {
      fail(`cua-driver installer download failed with exit code ${download.status ?? "unknown"}`);
    }
    const result = spawnSync("bash", ["-s", "--", "--no-connect", "--no-test", "--no-modify-path"], {
      input: download.stdout,
      stdio: ["pipe", "inherit", "inherit"]
    });
    if (result.error || result.status !== 0) {
      fail(`cua-driver install failed with exit code ${result.status ?? "unknown"}`);
    }
    const probeCommand = !process.env.NEXUS_COMPUTER_DRIVER_COMMAND && !commandExists(driverCommand)
      ? defaultDriverPath : driverCommand;
    const probe = runDriver(probeCommand, driverArgs, ["--version"], { allowFailure: true });
    if (probe.error || probe.status !== 0) {
      fail(`cua-driver installer completed but the configured driver is not executable or --version failed`);
    }
    printJson({
      status: "installed",
      command: probeCommand,
      installUrl
    });
    return;
  }

  if (command === "status") {
    const installed = commandExists(driverCommand);
    const payload = {
      status: installed ? "ok" : "missing",
      command: driverCommand,
      args: driverArgs,
      invocation: driverInvocation(driverCommand, driverArgs),
      installHint: "nexus computer install-driver"
    };
    if (!installed) {
      printJson(payload);
      return;
    }
    const versionResult = runDriver(driverCommand, driverArgs, ["--version"], { allowFailure: true });
    const permissionResult = runDriver(driverCommand, driverArgs, ["permissions", "status", "--json"], { allowFailure: true });
    const daemonResult = runDriver(driverCommand, driverArgs, ["status"], { allowFailure: true });
    const running = daemonResult.status === 0;
    const permissions = permissionResult.status === 0 ? maybeParseJson(permissionResult.stdout) : null;
    const daemonPermissions = permissions?.source?.attribution !== "caller";
    const ready = running && daemonPermissions && permissions?.accessibility === true && permissions?.screen_recording === true;
    printJson({
      ...payload,
      version: String(versionResult.stdout ?? "").trim() || null,
      running,
      ready,
      ...(ready ? {} : {
        hint: !running
          ? "Start Cua Driver on the Mac."
          : !daemonPermissions
            ? "Verify permissions from the Cua Driver daemon, not the caller."
            : "Grant CuaDriver.app Accessibility and Screen Recording in macOS: cua-driver permissions grant"
      }),
      permissions
    });
    return;
  }

  if (command === "list-apps") {
    printJson(runDriverCall(driverCommand, driverArgs, "list_apps"));
    return;
  }

  if (command === "launch-app") {
    const bundleId = String(flags["bundle-id"] ?? "").trim();
    if (!bundleId) {
      fail("launch-app requires --bundle-id");
    }
    printJson(runDriverCall(driverCommand, driverArgs, "launch_app", { bundle_id: bundleId }));
    return;
  }

  if (command === "list-windows") {
    const payload = {};
    if (flags.pid) {
      payload.pid = parseIntFlag(flags.pid, "pid", { min: 1 });
    }
    const result = runDriverCall(driverCommand, driverArgs, "list_windows", payload);
    if (result && typeof result === "object" && Array.isArray(result.windows)) {
      printJson({
        ...result,
        windows: filterWindows(result.windows, flags)
      });
      return;
    }
    printJson(result);
    return;
  }

  if (command === "activate-window") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const windowId = parseIntFlag(flags["window-id"], "window-id", { min: 1 });
    const result = runDriverCall(driverCommand, driverArgs, "list_windows", { pid });
    const windows = Array.isArray(result?.windows) ? result.windows : [];
    const targetWindow = windows.find((window) => Number(window?.window_id) === windowId);
    if (!targetWindow) {
      fail(`activate-window could not find window_id ${windowId} for pid ${pid}`);
    }
    runDriverCall(driverCommand, driverArgs, "bring_to_front", { pid, window_id: windowId, session });
    printJson({
      status: "ok",
      action: "activate-window",
      pid,
      window_id: windowId,
      app_name: targetWindow.app_name ?? null,
      title: targetWindow.title ?? null
    });
    return;
  }

  if (command === "get-window-state") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const windowId = parseIntFlag(flags["window-id"], "window-id", { min: 1 });
    const payload = withSession({ pid, window_id: windowId, tree_format: "markdown" });
    if (flags.query) payload.query = String(flags.query);
    if (flags["max-image-dimension"]) {
      payload.max_image_dimension = parseIntFlag(flags["max-image-dimension"], "max-image-dimension", { min: 64 });
    }
    const screenshotPath = resolvePathLike(
      flags.path || defaultGeneratedPath(workspaceDir, "computer-window", "png")
    );
    ensureDir(path.dirname(screenshotPath));
    const result = runDriverCall(driverCommand, driverArgs, "get_window_state", payload, [
      "--screenshot-out-file",
      screenshotPath
    ]);
    const saved = fs.statSync(screenshotPath);
    if (!saved.isFile() || saved.size === 0) fail("Cua Driver did not produce a screenshot.");
    fs.chmodSync(screenshotPath, 0o600);
    printJson(withArtifactPath(result, "screenshotPath", screenshotPath));
    return;
  }

  if (command === "screenshot") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    if (flags.format && flags.format !== "png") fail("Cua Driver window screenshots use PNG.");
    if (flags.quality) fail("PNG screenshots do not support --quality.");
    const windowId = parseIntFlag(flags["window-id"], "window-id", { min: 1 });
    const screenshotPath = resolvePathLike(flags.path || defaultGeneratedPath(workspaceDir, "computer-shot", "png"));
    ensureDir(path.dirname(screenshotPath));
    const result = runDriverCall(driverCommand, driverArgs, "get_window_state",
      withSession({ pid, window_id: windowId, include_accessibility_tree: false }),
      ["--screenshot-out-file", screenshotPath]);
    const saved = fs.statSync(screenshotPath);
    if (!saved.isFile() || saved.size === 0) fail("Cua Driver did not produce a screenshot.");
    fs.chmodSync(screenshotPath, 0o600);
    printJson(withArtifactPath(result, "screenshotPath", screenshotPath));
    return;
  }

  if (command === "click" || command === "double-click") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const windowId = parseIntFlag(flags["window-id"], "window-id", { min: 1 });
    const elementToken = tokenFlag();
    const hasPoint = flags.x !== undefined || flags.y !== undefined;
    if (Boolean(elementToken) === hasPoint) fail(`${command} requires exactly one of --element-token or --x/--y`);
    const payload = tokenTarget(elementToken, pid, windowId);
    if (elementToken) {
      if (flags.modifier) fail("Modified element-token clicks are unsupported; use a coordinate click.");
      if (flags.action) payload.action = String(flags.action);
    } else {
      if (flags.x === undefined || flags.y === undefined) fail(`${command} requires both --x and --y`);
      payload.x = parseNumberFlag(flags.x, "x");
      payload.y = parseNumberFlag(flags.y, "y");
      if (flags.modifier) payload.modifier = parseCsv(flags.modifier);
      if (flags.count && command === "click") payload.count = parseIntFlag(flags.count, "count", { min: 1, max: 3 });
    }
    if (flags["delivery-mode"]) payload.delivery_mode = parseDeliveryMode(flags["delivery-mode"]);
    printJson(runDriverCall(driverCommand, driverArgs, command === "double-click" ? "double_click" : "click", payload));
    return;
  }

  if (command === "drag") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const windowId = parseIntFlag(flags["window-id"], "window-id", { min: 1 });
    const payload = {
      ...target(pid, windowId),
      from_x: parseNumberFlag(flags["from-x"], "from-x"),
      from_y: parseNumberFlag(flags["from-y"], "from-y"),
      to_x: parseNumberFlag(flags["to-x"], "to-x"),
      to_y: parseNumberFlag(flags["to-y"], "to-y")
    };
    if (flags["delivery-mode"]) payload.delivery_mode = parseDeliveryMode(flags["delivery-mode"]);
    printJson(runDriverCall(driverCommand, driverArgs, "drag", payload));
    return;
  }

  if (command === "scroll") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const windowId = parseIntFlag(flags["window-id"], "window-id", { min: 1 });
    const direction = String(flags.direction ?? "").trim().toLowerCase();
    if (!["up", "down", "left", "right"].includes(direction)) fail("scroll requires --direction up|down|left|right");
    const payload = { ...tokenTarget(tokenFlag(), pid, windowId), direction };
    if (flags.amount) payload.amount = parseIntFlag(flags.amount, "amount", { min: 1, max: 50 });
    if (flags.by) {
      const by = String(flags.by).trim().toLowerCase();
      if (!["line", "page"].includes(by)) fail("Invalid --by: expected line or page");
      payload.by = by;
    }
    if (flags["delivery-mode"]) payload.delivery_mode = parseDeliveryMode(flags["delivery-mode"]);
    printJson(runDriverCall(driverCommand, driverArgs, "scroll", payload));
    return;
  }

  if (command === "type") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const text = flags.text;
    if (text === undefined) fail("type requires --text");
    const payload = { ...tokenTarget(tokenFlag(), pid, parseIntFlag(flags["window-id"], "window-id", { min: 1 })), text: String(text) };
    if (flags["delay-ms"] !== undefined) payload.delay_ms = parseIntFlag(flags["delay-ms"], "delay-ms", { min: 0, max: 200 });
    if (flags["delivery-mode"]) payload.delivery_mode = parseDeliveryMode(flags["delivery-mode"]);
    printJson(runDriverCall(driverCommand, driverArgs, "type_text", payload));
    return;
  }
  if (command === "press-key") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const key = String(flags.key ?? "").trim();
    if (!key) fail("press-key requires --key");
    const payload = { ...tokenTarget(tokenFlag(), pid, parseIntFlag(flags["window-id"], "window-id", { min: 1 })), key };
    if (flags["delivery-mode"]) payload.delivery_mode = parseDeliveryMode(flags["delivery-mode"]);
    printJson(runDriverCall(driverCommand, driverArgs, "press_key", payload));
    return;
  }

  if (command === "hotkey") {
    const pid = requirePid(flags, command);
    requireWindowTarget(flags, command);
    const keys = parseCsv(flags.keys ?? "");
    if (keys.length < 2) fail("hotkey requires --keys <modifier,key>");
    const payload = { ...target(pid, parseIntFlag(flags["window-id"], "window-id", { min: 1 })), keys };
    if (flags["delivery-mode"]) payload.delivery_mode = parseDeliveryMode(flags["delivery-mode"]);
    printJson(runDriverCall(driverCommand, driverArgs, "hotkey", payload));
    return;
  }

  fail(`Unknown command: ${command}`);
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
