// First-time Host setup on this Mac. The bundled shell script stays the only
// implementation of the install; this checks what it needs and runs it.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SetupRequirement } from "../shared/bridge";

const run = promisify(execFile);
export const HOST_MANIFEST_URL = "https://github.com/harukary/nexus/releases/latest/download/nexus-host-darwin-arm64.json";
export const AGENT_CLIS = ["claude", "codex", "agy", "opencode"] as const;

// Apps opened from the Finder do not inherit the PATH set up by the user's
// shell, so node version managers would otherwise look uninstalled.
export async function setupPath(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  let shellPath = "";
  try {
    const shell = env.SHELL?.startsWith("/") ? env.SHELL : "/bin/zsh";
    const { stdout } = await run(shell, ["-ilc", "printf '\\n__NEXUS_PATH__%s\\n' \"$PATH\""], { timeout: 10_000, env });
    shellPath = stdout.split("\n").find(line => line.startsWith("__NEXUS_PATH__"))?.slice("__NEXUS_PATH__".length) ?? "";
  } catch { /* fall back to the inherited and standard locations */ }
  const entries = [...shellPath.split(":"), ...(env.PATH ?? "").split(":"),
    "/opt/homebrew/bin", "/usr/local/bin", join(env.HOME ?? homedir(), ".local", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return [...new Set(entries.filter(Boolean))].join(":");
}

export async function requiredNodeMajor(fetcher: typeof fetch = fetch): Promise<number | null> {
  try {
    const response = await fetcher(HOST_MANIFEST_URL, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return null;
    const value = (await response.json() as { nodeMajor?: unknown }).nodeMajor;
    return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  } catch {
    return null;
  }
}

type Version = (command: string) => Promise<string | null>;

export async function checkRequirements(nodeMajor: number | null, version: Version): Promise<SetupRequirement[]> {
  const major = (text: string | null) => Number(text?.match(/(\d+)\./)?.[1] ?? NaN);
  const [node, pnpm, ...agents] = await Promise.all([version("node"), version("pnpm"), ...AGENT_CLIS.map(version)]);
  const found = AGENT_CLIS.filter((_, index) => agents[index] !== null);
  return [
    nodeMajor === null
      ? { id: "node", label: "Node.js", ok: false, detail: "Could not read the required version from GitHub. Check your connection." }
      : { id: "node", label: "Node.js " + nodeMajor, ok: major(node) === nodeMajor,
          detail: node ? "Found " + node : "Not found", fix: "https://nodejs.org/en/download" },
    { id: "pnpm", label: "pnpm 10 or later", ok: major(pnpm) >= 10, detail: pnpm ? "Found " + pnpm : "Not found", command: "npm install -g pnpm" },
    { id: "agent", label: "An agent CLI", ok: found.length > 0,
      detail: found.length ? "Found " + found.join(", ") : "Claude Code, Codex, Antigravity or OpenCode",
      command: "npm install -g @anthropic-ai/claude-code" }
  ];
}

export function versionProbe(PATH: string, env: NodeJS.ProcessEnv = process.env): Version {
  return async command => {
    try {
      const { stdout } = await run("/usr/bin/env", [command, "--version"], { timeout: 15_000, env: { ...env, PATH } });
      return stdout.trim().split("\n")[0]?.slice(0, 80) ?? "";
    } catch {
      return null;
    }
  };
}

export async function runInstall(script: string, PATH: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    await run("/bin/bash", [script, "--yes"], { env: { ...env, PATH }, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    // Keep the installer's own last lines; they name what has to be fixed.
    const output = String((error as { stderr?: unknown }).stderr ?? "").trim().split("\n").slice(-6).join("\n");
    throw new Error("Nexus Host setup failed." + (output ? "\n" + output.slice(-1500) : ""));
  }
}
