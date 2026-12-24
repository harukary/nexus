import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CodexDeviceLoginService, formatCodexLoginOutput } from "../../src/backends/codex/device-login.js";

describe("CodexDeviceLoginService", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const tempDir = tempDirs.pop();
      if (tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  function createCommand(script: string): string {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-codex-login-"));
    tempDirs.push(tempDir);
    const commandPath = path.join(tempDir, "codex-login");
    fs.writeFileSync(commandPath, `#!/bin/sh\n${script}\n`, "utf8");
    fs.chmodSync(commandPath, 0o755);
    return commandPath;
  }

  it("runs device auth with the shared Codex home and forwards output", async () => {
    const command = createCommand([
      "printf 'args=%s,%s\\n' \"$1\" \"$2\"",
      "printf 'Open https://auth.example.test/device\\n'",
      "printf 'Code: ABCD-1234\\n' >&2"
    ].join("\n"));
    const outputs: string[] = [];
    const service = new CodexDeviceLoginService({
      command,
      cwd: process.cwd(),
      codexHome: "/tmp/nexus-test-codex-home",
      env: { PATH: process.env.PATH }
    });

    const result = await service.run({
      onOutput: (output) => {
        outputs.push(output);
      }
    });

    expect(result.status).toBe("completed");
    expect(result.output).toContain("args=login,--device-auth");
    expect(result.output).toContain("https://auth.example.test/device");
    expect(result.output).toContain("ABCD-1234");
    expect(outputs.length).toBeGreaterThan(0);
  });

  it("rejects a concurrent login while one device auth is active", async () => {
    const command = createCommand("sleep 0.2");
    const service = new CodexDeviceLoginService({
      command,
      cwd: process.cwd(),
      codexHome: "/tmp/nexus-test-codex-home",
      env: { PATH: process.env.PATH }
    });

    const firstRun = service.run();
    await expect(service.run()).rejects.toThrow("codex_login_in_progress");
    await expect(firstRun).resolves.toMatchObject({ status: "completed" });
  });

  it("rejects a login from another service sharing the same Codex home", async () => {
    const command = createCommand("sleep 0.2");
    const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-codex-home-"));
    tempDirs.push(sharedHome);
    const createService = () =>
      new CodexDeviceLoginService({
        command,
        cwd: process.cwd(),
        codexHome: sharedHome,
        env: { PATH: process.env.PATH }
      });
    const firstService = createService();
    const secondService = createService();
    const firstRun = firstService.run();
    await new Promise((resolve) => setTimeout(resolve, 50));

    await expect(secondService.run()).rejects.toThrow("codex_login_in_progress");
    await expect(firstRun).resolves.toMatchObject({ status: "completed" });
  });

  it("cancels an active device login and its process tree", async () => {
    const command = createCommand("trap '' TERM\nsleep 5 & wait");
    const service = new CodexDeviceLoginService({
      command,
      cwd: process.cwd(),
      codexHome: "/tmp/nexus-test-codex-home",
      timeoutMs: 30_000,
      env: { PATH: process.env.PATH }
    });

    const run = service.run();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await service.stop();

    await expect(run).resolves.toMatchObject({ status: "cancelled" });
  });

  it("removes terminal control codes and common token-shaped values from display output", () => {
    const formatted = formatCodexLoginOutput(
      "\u001b[32mhttps://example.test\u001b[0m\naccess_token=secret-value\nAuthorization: Bearer bearer-secret-value\napi_key=api-secret-value\nsk-abcdefghijklmnop"
    );

    expect(formatted).toContain("https://example.test");
    expect(formatted).toContain("access_token=[redacted]");
    expect(formatted).toContain("[redacted]");
    expect(formatted).not.toContain("\u001b[");
    expect(formatted).not.toContain("secret-value");
    expect(formatted).not.toContain("api-secret-value");
    expect(formatted).not.toContain("bearer-secret-value");
  });

  it("reads the account email from auth metadata without exposing the token", async () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-codex-account-"));
    tempDirs.push(codexHome);
    const payload = Buffer.from(JSON.stringify({ email: "account@example.com" })).toString("base64url");
    fs.writeFileSync(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ tokens: { id_token: `header.${payload}.signature`, account_id: "account-id" } }),
      "utf8"
    );
    const service = new CodexDeviceLoginService({
      command: "/bin/false",
      cwd: process.cwd(),
      codexHome,
      env: { PATH: process.env.PATH }
    });

    await expect(service.getAccountIdentity()).resolves.toEqual({ kind: "email", value: "account@example.com" });
  });
});
