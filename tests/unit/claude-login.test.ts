import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ClaudeLoginService,
  extractClaudeAuthUrl,
  normalizeClaudeAuthCode
} from "../../src/backends/claude/login.js";

const AUTH_URL = "https://claude.com/cai/oauth/authorize?code=true&client_id=c&state=s";

describe("ClaudeLoginService", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const tempDir = tempDirs.pop();
      if (tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  // Mirrors the observed Claude Code 2.1.310 non-TTY flow: print URL, prompt, read one line from stdin.
  function createCommand(): string {
    const dir = tempDir("nexus-claude-login-cmd-");
    const commandPath = path.join(dir, "claude");
    fs.writeFileSync(
      commandPath,
      [
        "#!/bin/sh",
        "if [ \"$1\" = auth ] && [ \"$2\" = status ]; then",
        "  printf '{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"email\":\"me@example.com\",\"subscriptionType\":\"max\",\"configDirectory\":\"%s\"}\\n' \"$CLAUDE_CONFIG_DIR\"",
        "  exit 0",
        "fi",
        "printf 'args=%s,%s,%s\\n' \"$1\" \"$2\" \"$3\"",
        `printf 'If the browser didn\\047t open, visit: \\033]8;;${AUTH_URL}\\007${AUTH_URL}\\033]8;;\\007\\n'`,
        "printf 'Paste code here if prompted > '",
        "read code",
        "if [ \"$code\" = 'valid#code123' ]; then echo 'Login successful.'; exit 0; fi",
        "echo 'Login failed: Request failed with status code 400' >&2",
        "exit 1"
      ].join("\n"),
      "utf8"
    );
    fs.chmodSync(commandPath, 0o755);
    return commandPath;
  }

  function createService(options: { claudeHome?: string; timeoutMs?: number } = {}): ClaudeLoginService {
    return new ClaudeLoginService({
      command: createCommand(),
      cwd: process.cwd(),
      claudeHome: options.claudeHome ?? tempDir("nexus-claude-home-"),
      env: { PATH: process.env.PATH },
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {})
    });
  }

  it("publishes the authorize URL and completes after the code is written to the same process", async () => {
    const service = createService();
    const urls: string[] = [];
    const run = service.run({ onAuthUrl: (url) => { urls.push(url); } });
    await expect.poll(() => service.getAuthUrl()).toBe(AUTH_URL);

    const submitted = service.submitCode("  valid#code123 \n");
    const [runResult, submitResult] = await Promise.all([run, submitted]);

    expect(urls).toEqual([AUTH_URL]);
    expect(runResult).toMatchObject({ status: "completed", exitCode: 0 });
    expect(submitResult).toBe(runResult);
    expect(runResult.output).toContain("args=auth,login,--claudeai");
    expect(service.isActive()).toBe(false);
  });

  it("reports a failed exchange and rejects a second code for the same login", async () => {
    const service = createService();
    const run = service.run();
    await expect.poll(() => service.getAuthUrl()).toBe(AUTH_URL);

    const submitted = service.submitCode("wrong#code123");
    expect(() => service.submitCode("valid#code123")).toThrow("claude_login_code_already_submitted");
    const result = await submitted;

    expect(result).toMatchObject({ status: "failed", exitCode: 1 });
    expect(result.output).toContain("Login failed");
    await run;
  });

  it("validates code submissions at the boundary", async () => {
    const service = createService();
    expect(() => service.submitCode("valid#code123")).toThrow("claude_login_not_active");

    const run = service.run();
    await expect.poll(() => service.getAuthUrl()).toBe(AUTH_URL);
    expect(() => service.submitCode("has space")).toThrow("claude_login_invalid_code");
    await service.stop();
    await expect(run).resolves.toMatchObject({ status: "cancelled" });
  });

  it("rejects a concurrent login sharing the same CLAUDE_HOME", async () => {
    const claudeHome = tempDir("nexus-claude-shared-home-");
    const first = createService({ claudeHome });
    const second = createService({ claudeHome });
    const run = first.run();
    await expect.poll(() => first.getAuthUrl()).toBe(AUTH_URL);

    await expect(first.run()).rejects.toThrow("claude_login_in_progress");
    await expect(second.run()).rejects.toThrow("claude_login_in_progress");
    await first.stop();
    await run;
  });

  it("times out a login whose code never arrives", async () => {
    const service = createService({ timeoutMs: 200 });
    await expect(service.run()).resolves.toMatchObject({ status: "timed_out" });
  });

  it("reads non-secret account status with the login CLAUDE_HOME", async () => {
    const claudeHome = tempDir("nexus-claude-status-home-");
    const service = createService({ claudeHome });
    await expect(service.getAccountStatus()).resolves.toEqual({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "me@example.com",
      subscriptionType: "max"
    });
  });

  it("extracts the URL from OSC 8 hyperlink output and normalizes codes", () => {
    expect(extractClaudeAuthUrl(`visit: \u001b]8;;${AUTH_URL}\u0007${AUTH_URL}\u001b]8;;\u0007\r\nPaste`)).toBe(AUTH_URL);
    expect(extractClaudeAuthUrl("Opening browser to sign in…")).toBeNull();
    expect(normalizeClaudeAuthCode(" abc_DEF-123#xyz ")).toBe("abc_DEF-123#xyz");
    expect(normalizeClaudeAuthCode("a b")).toBeNull();
    expect(normalizeClaudeAuthCode("short")).toBeNull();
  });
});
