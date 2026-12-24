import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import { safeChildEnvironment } from "../config/secret-resolver.mjs";
import { isProjectFolderName } from "./project-folders.js";

const execute = promisify(execFile);
const HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const REPOSITORY_SEGMENT = /^[A-Za-z0-9._~+@-]+$/;
const LOOKUP_TIMEOUT = 12_000;
const CLONE_TIMEOUT = 5 * 60_000;

export class ProjectCreationError extends Error {
  constructor(public readonly code: string, public readonly statusCode: number) {
    super(code);
  }
}

export function normalizeProjectRemote(input: string, allowedHosts: readonly string[]) {
  // Keep the original path until it is validated. URL parsing can normalize dot segments away.
  const scp = /^(?:([A-Za-z0-9_][A-Za-z0-9_.-]*)@)?([a-z0-9.-]+):(?!\/\/)([^?#]+)$/i.exec(input);
  const url = /^(https|ssh):\/\/(?:([A-Za-z0-9_][A-Za-z0-9_.-]*)@)?([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?\/([^?#]+)$/i.exec(input);
  const scheme = scp ? "ssh" : url?.[1]?.toLowerCase();
  const user = scp ? scp[1] : url?.[2];
  const hostname = (scp?.[2] ?? url?.[3])?.toLowerCase();
  const port = url?.[4] ? Number(url[4]) : undefined;
  const repositoryPath = (scp?.[3] ?? url?.[5])?.replace(/\/$/, "");
  const segments = repositoryPath?.replace(/^\//, "").split("/");
  if (!scheme || !hostname || !HOSTNAME.test(hostname) || !segments?.length ||
      (scheme === "https" && user) || (url && repositoryPath?.startsWith("/")) || (port !== undefined && port > 65_535) ||
      segments.some((segment) => !REPOSITORY_SEGMENT.test(segment) || segment === "." || segment === "..")) {
    throw new ProjectCreationError("project_remote_invalid", 400);
  }
  const defaultPort = scheme === "https" ? 443 : 22;
  const endpoint = port !== undefined && port !== defaultPort ? `${hostname}:${port}` : hostname;
  if (!allowedHosts.includes(endpoint)) throw new ProjectCreationError("project_remote_host_denied", 403);
  const folderName = segments.at(-1)!.replace(/\.git$/i, "");
  if (!isProjectFolderName(folderName)) throw new ProjectCreationError("project_remote_invalid", 400);
  const remoteUrl = scp
    ? `${user ? `${user}@` : ""}${hostname}:${repositoryPath}`
    : `${scheme}://${user ? `${user}@` : ""}${endpoint}/${repositoryPath}`;
  return { remoteUrl, folderName };
}

const githubSlug = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;

function parseGitHubRepository(input: string): string {
  const slug = input.replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/i, "");
  if (!githubSlug.test(slug) || [".", ".."].includes(slug.split("/")[1] ?? "")) {
    throw new ProjectCreationError("project_github_repository_invalid", 400);
  }
  return slug;
}

const githubMetadata = z.object({
  full_name: z.string().regex(githubSlug),
  private: z.boolean(),
  visibility: z.enum(["public", "private", "internal"]).optional(),
  default_branch: z.string().nullish()
});

function noninteractiveEnvironment() {
  return {
    ...safeChildEnvironment(),
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1"
  };
}

function commandError(error: unknown, fallback: string): ProjectCreationError {
  const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
  if (failure.code === "ENOENT") return new ProjectCreationError("project_git_unavailable", 503);
  if (failure.killed) return new ProjectCreationError("project_git_timeout", 504);
  if (/authentication failed|permission denied \(publickey\)|could not read (username|password)|\b(?:401|403)\b/i.test(failure.stderr ?? "")) {
    return new ProjectCreationError("project_repository_auth_required", 403);
  }
  return new ProjectCreationError(fallback, 502);
}

async function lookupGitHub(repository: string) {
  try {
    const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "--method", "GET", `repos/${repository}`], {
      cwd: os.tmpdir(), timeout: LOOKUP_TIMEOUT, maxBuffer: 128 * 1024, env: noninteractiveEnvironment()
    });
    return githubMetadata.parse(JSON.parse(stdout));
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code !== "ENOENT" && !/gh auth login|authentication|\b(?:401|403|404)\b/i.test(failure.stderr ?? "")) {
      throw new ProjectCreationError("project_repository_unavailable", 502);
    }
    // The public endpoint uses a fixed upstream, independent of the client-provided remote.
    const response = await fetch(`https://api.github.com/repos/${repository}`, {
      redirect: "error", signal: AbortSignal.timeout(LOOKUP_TIMEOUT),
      headers: { accept: "application/vnd.github+json", "user-agent": "nexus-project-lookup" }
    }).catch(() => null);
    if (!response) throw new ProjectCreationError("project_repository_unavailable", 502);
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new ProjectCreationError("project_repository_auth_required", 403);
    }
    if (!response.ok) throw new ProjectCreationError("project_repository_unavailable", 502);
    const metadata = githubMetadata.safeParse(await response.json().catch(() => null));
    if (!metadata.success) throw new ProjectCreationError("project_repository_unavailable", 502);
    return metadata.data;
  }
}

async function gitEnvironment(remoteUrl?: string) {
  const env = noninteractiveEnvironment();
  const config: Array<[string, string]> = [
    ["protocol.allow", "never"], ["protocol.https.allow", "always"], ["protocol.ssh.allow", "always"],
    ["http.followRedirects", "false"], ["http.sslVerify", "true"], ["core.hooksPath", os.devNull],
    ["submodule.recurse", "false"], ["credential.interactive", "never"]
  ];
  if (remoteUrl?.startsWith("https://")) {
    // Preserve a host-configured credential helper for this URL, without loading arbitrary
    // user config (URL rewrites, command hooks, checkout filters, or HTTP overrides).
    try {
      const { stdout } = await execute("git", ["config", "--global", "--get-urlmatch", "credential.helper", remoteUrl], {
        cwd: os.tmpdir(), env, timeout: 2_000, maxBuffer: 8 * 1024
      });
      const helper = stdout.trimEnd();
      if (helper) config.push(["credential.helper", helper]);
    } catch (error) {
      if ((error as { code?: number }).code !== 1) throw error;
    }
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]
    ])),
    GIT_SSH_COMMAND: `ssh -F ${os.devNull} -oBatchMode=yes -oStrictHostKeyChecking=yes`,
    GIT_SSH_VARIANT: "ssh",
    GIT_ASKPASS: os.devNull
  };
}

async function runGit(args: string[], cwd: string, timeout: number, fallback: string, remote?: string) {
  try {
    const env = await gitEnvironment(remote);
    // Prevent an enclosing checkout from supplying its config.
    const { stdout } = await execute("git", args, {
      cwd, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
      env: { ...env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) }
    });
    return stdout.trim();
  } catch (error) {
    throw commandError(error, fallback);
  }
}

export type RepositoryLookup = { kind: "git"; url: string } | { kind: "github"; repository: string };

export async function lookupProjectRepository(input: RepositoryLookup, allowedHosts: readonly string[]) {
  if (input.kind === "git") {
    const remote = normalizeProjectRemote(input.url, allowedHosts);
    await runGit(["ls-remote", "--", remote.remoteUrl, "HEAD"], os.tmpdir(), LOOKUP_TIMEOUT, "project_repository_unavailable", remote.remoteUrl);
    return remote;
  }

  const repository = parseGitHubRepository(input.repository);
  normalizeProjectRemote(`https://github.com/${repository}.git`, allowedHosts);
  const metadata = await lookupGitHub(repository);
  const remote = normalizeProjectRemote(`https://github.com/${metadata.full_name}.git`, allowedHosts);
  return {
    ...remote,
    github: {
      repository: metadata.full_name,
      visibility: metadata.visibility ?? (metadata.private ? "private" : "public"),
      defaultBranch: metadata.default_branch || null,
      url: `https://github.com/${metadata.full_name}`
    }
  };
}

export async function prepareProjectRepository(destination: string, remote?: string) {
  if (remote) {
    await runGit(["clone", "--template=", "--no-recurse-submodules", "--", remote, "."], destination, CLONE_TIMEOUT, "project_clone_failed", remote);
  } else {
    await runGit(["init", "--template="], destination, LOOKUP_TIMEOUT, "project_init_failed");
  }
  const failureCode = remote ? "project_clone_failed" : "project_init_failed";
  const verified = await runGit(["rev-parse", "--is-inside-work-tree"], destination, LOOKUP_TIMEOUT, failureCode);
  if (verified !== "true") throw new ProjectCreationError(failureCode, 502);
}
