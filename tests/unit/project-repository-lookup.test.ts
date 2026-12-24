import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execFile: (command: string, args: string[], options: unknown, finish: (error: unknown, result?: unknown) => void) => {
      Promise.resolve().then(() => execute(command, args, options)).then(
        (result) => finish(null, result),
        (error: unknown) => finish(error)
      );
    }
  };
});

import { lookupProjectRepository } from "../../src/projects/project-remotes.js";

const github = ["github.com"];

beforeEach(() => { execute.mockReset(); });
afterEach(() => vi.unstubAllGlobals());

describe("project repository lookup", () => {
  it("uses canonical metadata from host GitHub authentication for a private repository", async () => {
    execute.mockResolvedValue({
      stdout: JSON.stringify({ full_name: "Owner/Empty", private: true, default_branch: null })
    });
    const publicApi = vi.fn();
    vi.stubGlobal("fetch", publicApi);
    await expect(lookupProjectRepository({ kind: "github", repository: "https://github.com/owner/empty.git" }, github))
      .resolves.toEqual({
        remoteUrl: "https://github.com/Owner/Empty.git",
        folderName: "Empty",
        github: { repository: "Owner/Empty", visibility: "private", defaultBranch: null, url: "https://github.com/Owner/Empty" }
      });
    expect(execute).toHaveBeenCalledWith("gh", ["api", "--hostname", "github.com", "--method", "GET", "repos/owner/empty"],
      expect.objectContaining({ timeout: 12_000, env: expect.objectContaining({ GH_PROMPT_DISABLED: "1" }) }));
    expect(publicApi).not.toHaveBeenCalled();
  });

  it("reads public metadata from the fixed GitHub API when gh is unavailable", async () => {
    execute.mockRejectedValue({ code: "ENOENT" });
    const publicApi = vi.fn()
      .mockResolvedValueOnce(Response.json({ full_name: "Owner/Public", private: false, default_branch: "main" }))
      .mockResolvedValueOnce(Response.json({ message: "Not Found" }, { status: 404 }));
    vi.stubGlobal("fetch", publicApi);
    await expect(lookupProjectRepository({ kind: "github", repository: "owner/public" }, github))
      .resolves.toMatchObject({ github: { repository: "Owner/Public", visibility: "public", defaultBranch: "main" } });
    expect(publicApi).toHaveBeenCalledWith("https://api.github.com/repos/owner/public", expect.objectContaining({ redirect: "error" }));
    await expect(lookupProjectRepository({ kind: "github", repository: "owner/private" }, github))
      .rejects.toMatchObject({ code: "project_repository_auth_required", statusCode: 403 });
  });

  it("accepts an empty ls-remote response and reports Git authentication failure without output", async () => {
    execute.mockImplementation((_command, args: string[]) => {
      if (args[0] === "config") throw { code: 1 };
      return { stdout: "" };
    });
    const remoteUrl = "https://github.com/owner/empty.git";
    await expect(lookupProjectRepository({ kind: "git", url: remoteUrl }, github))
      .resolves.toEqual({ remoteUrl, folderName: "empty" });
    expect(execute).toHaveBeenCalledWith("git", ["ls-remote", "--", remoteUrl, "HEAD"],
      expect.objectContaining({ env: expect.objectContaining({ GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" }) }));
    execute.mockImplementation((_command, args: string[]) => {
      if (args[0] === "config") throw { code: 1 };
      throw { code: 128, stderr: "Authentication failed: fixture detail" };
    });
    await expect(lookupProjectRepository({ kind: "git", url: remoteUrl }, github))
      .rejects.toMatchObject({ message: "project_repository_auth_required", statusCode: 403 });
  });
});
