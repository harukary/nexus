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

export type NodeRequirement = { kind: "min"; version: string } | { kind: "exact"; major: number };

function compareVersions(a: string, b: string): number | null {
  const parse = (v: string) => {
    const m = v.trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const pa = parse(a), pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? 1 : -1;
  }
  return 0;
}

export async function requiredNodeRequirement(fetcher: typeof fetch = fetch): Promise<NodeRequirement | null> {
  try {
    const response = await fetcher(HOST_MANIFEST_URL, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return null;
    const value = (await response.json() as { nodeMajor?: unknown; minNodeVersion?: unknown });
    if (typeof value.minNodeVersion === "string" && compareVersions(value.minNodeVersion, "22.0.0") !== null) {
      return { kind: "min", version: value.minNodeVersion };
    }
    return typeof value.nodeMajor === "number" && Number.isSafeInteger(value.nodeMajor)
      ? { kind: "exact", major: value.nodeMajor }
      : null;
  } catch {
    return null;
  }
}

export async function requiredNodeMajor(fetcher: typeof fetch = fetch): Promise<number | null> {
  const req = await requiredNodeRequirement(fetcher);
  if (!req) return null;
  return req.kind === "exact" ? req.major : Number(req.version.split(".")[0]);
}

type Version = (command: string) => Promise<string | null>;

export async function checkRequirements(nodeReq: number | NodeRequirement | null, version: Version): Promise<SetupRequirement[]> {
  const req: NodeRequirement | null = typeof nodeReq === "number" ? { kind: "exact", major: nodeReq } : nodeReq;
  const major = (text: string | null) => Number(text?.match(/(\d+)\./)?.[1] ?? NaN);
  const [node, pnpm, npm, ...agents] = await Promise.all([version("node"), version("pnpm"), version("npm"), ...AGENT_CLIS.map(version)]);
  const found = AGENT_CLIS.filter((_, index) => agents[index] !== null);
  const nodeItem: SetupRequirement = req === null
    ? { id: "node", label: "Node.js", ok: false, detail: "Could not read the required version from GitHub. Check your connection." }
    : req.kind === "min"
      ? { id: "node", label: "Node.js " + req.version + " or later",
          ok: node !== null && (compareVersions(node, req.version) ?? -1) >= 0,
          detail: node ? "Found " + node : "Not found", fix: "https://nodejs.org/en/download" }
      : { id: "node", label: "Node.js " + req.major, ok: major(node) === req.major,
          detail: node ? "Found " + node : "Not found", fix: "https://nodejs.org/en/download" };
  const hasPnpm10 = major(pnpm) >= 10;
  const installerItem: SetupRequirement = hasPnpm10
    ? { id: "pnpm", label: "Package installer", ok: true, detail: "Found pnpm " + pnpm }
    : npm !== null
      ? { id: "pnpm", label: "Package installer", ok: true, detail: "Found npm " + npm + " (uses pinned pnpm)" }
      : { id: "pnpm", label: "Package installer", ok: false, detail: pnpm ? "Found pnpm " + pnpm + " (need 10+ or npm)" : "Not found", command: "npm install -g pnpm" };
  return [
    nodeItem,
    installerItem,
    // Never blocks the install: the app installs or enables a CLI from Providers.
    { id: "agent", label: "An agent CLI", ok: true,
      detail: found.length ? "Found " + found.join(", ") : "None yet. Install one from Providers after setup." }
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
