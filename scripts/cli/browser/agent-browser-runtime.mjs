import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

export const AGENT_BROWSER_VERSION = "0.45.0";
const defaultRoot = fileURLToPath(new URL("../../../", import.meta.url));

class DependencyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const reinstall = "Run pnpm install --frozen-lockfile with optional dependencies enabled.";
const unavailable = (code, message) => new DependencyError(code, message);

function readManifest(file, name) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw unavailable("agent_browser_missing", "The pinned agent-browser dependency is not installed. " + reinstall);
  }
  if (manifest.name !== name || manifest.version !== AGENT_BROWSER_VERSION) {
    throw unavailable("agent_browser_version_mismatch", "Expected " + name + "@" + AGENT_BROWSER_VERSION + ". " + reinstall);
  }
  return manifest;
}

/** Resolve only the installed, pinned platform package. No PATH lookup,
 * launcher auto-install, bundled binary fallback or network on invocation. */
export async function resolveAgentBrowser(repoRoot = defaultRoot) {
  const manifestFile = path.join(repoRoot, "node_modules", "agent-browser", "package.json");
  readManifest(manifestFile, "agent-browser");
  let target;
  try {
    // This is the platform selector of the exact, pinned upstream release.
    const { nativeTarget } = await import(pathToFileURL(path.join(path.dirname(manifestFile), "scripts", "native.js")).href);
    target = nativeTarget();
  } catch {
    throw unavailable("agent_browser_invalid_install", "Cannot load the pinned platform selector. " + reinstall);
  }
  if (!target) {
    throw unavailable("agent_browser_unsupported_platform", "The pinned agent-browser release does not support this platform.");
  }
  let nativeManifest;
  try {
    nativeManifest = createRequire(fs.realpathSync(manifestFile)).resolve(target.packageName + "/package.json");
  } catch {
    throw unavailable("agent_browser_missing_native", "The pinned agent-browser platform package is missing. " + reinstall);
  }
  readManifest(nativeManifest, target.packageName);
  const executable = path.join(path.dirname(nativeManifest), "bin", target.file);
  try {
    const stat = fs.statSync(executable);
    if (!stat.isFile() || stat.size === 0) throw new Error("not a binary");
    fs.accessSync(executable, fs.constants.X_OK);
  } catch {
    throw unavailable("agent_browser_missing_native", "The installed agent-browser binary is missing or not executable. " + reinstall);
  }
  return executable;
}

/** Agent-browser configuration belongs to the managed invocation, not ambient
 * shell settings. Callers inject their explicitly resolved options separately. */
export function agentBrowserEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("AGENT_BROWSER_")));
}

export async function checkAgentBrowser(repoRoot = defaultRoot) {
  try {
    const executable = await resolveAgentBrowser(repoRoot);
    const result = spawnSync(executable, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 4096,
      env: agentBrowserEnvironment(),
      windowsHide: true
    });
    if (result.status !== 0 || result.error) {
      throw unavailable("agent_browser_execution_failed", "The pinned agent-browser binary cannot run on this host. " + reinstall);
    }
    if (result.stdout.trim() !== "agent-browser " + AGENT_BROWSER_VERSION) {
      throw unavailable("agent_browser_version_mismatch", "The installed executable does not match agent-browser " + AGENT_BROWSER_VERSION + ". " + reinstall);
    }
    return { status: "available", expectedVersion: AGENT_BROWSER_VERSION, version: AGENT_BROWSER_VERSION };
  } catch (error) {
    if (!(error instanceof DependencyError)) throw error;
    return { status: "unavailable", expectedVersion: AGENT_BROWSER_VERSION, code: error.code, message: error.message };
  }
}
