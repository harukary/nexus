import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { addPresetNativeConnections } from "../../src/context/mcp-presets.js";
import {
  extractAuthorizationUrl,
  NativeMcpLoginError,
  NativeMcpLoginService,
  validateLoopbackCallbackUrl,
} from "../../src/context/native-mcp-login.js";
import {
  newMcpConnectionId,
  readSharedMcpRegistry,
  sharedMcpRevision,
  writeSharedMcpRegistry,
} from "../../src/context/shared-mcp.js";

function fakeChild(): ChildProcess & EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
} {
  const emitter = new EventEmitter() as ChildProcess & EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
  };
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.killed = false;
  emitter.kill = () => {
    emitter.killed = true;
    return true;
  };
  return emitter;
}

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length) {
    fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function setupTemp() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-mcp-login-")));
  tempRoots.push(root);
  const nexusHome = path.join(root, "runtime");
  const userRoot = path.join(root, "context", "user");
  fs.mkdirSync(nexusHome, { recursive: true });
  fs.mkdirSync(path.join(userRoot, "config"), { recursive: true });
  return { root, nexusHome, userRoot };
}

describe("relay URL helpers", () => {
  it("extracts https and loopback authorization URLs cleanly without trailing punctuation", () => {
    expect(
      extractAuthorizationUrl(
        "\x1b[32mVisit this URL to authorize:\x1b[0m\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz.\n",
      ),
    ).toBe("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz");
    expect(
      extractAuthorizationUrl(
        "http://127.0.0.1:49178/authorize?response_type=code&state=123",
      ),
    ).toBe("http://127.0.0.1:49178/authorize?response_type=code&state=123");
    expect(extractAuthorizationUrl("http://evil.example.com/auth")).toBeNull();
    expect(extractAuthorizationUrl("no urls here")).toBeNull();
  });

  it("accepts only loopback http callback URLs with valid port", () => {
    expect(
      validateLoopbackCallbackUrl("http://127.0.0.1:54321/callback?code=ok&state=s"),
    ).toBe("http://127.0.0.1:54321/callback?code=ok&state=s");
    expect(
      validateLoopbackCallbackUrl("http://localhost:54321/callback?code=ok"),
    ).toBe("http://localhost:54321/callback?code=ok");
    expect(() => validateLoopbackCallbackUrl("https://evil.example.com/callback")).toThrow(
      "invalid_callback_url",
    );
    expect(() => validateLoopbackCallbackUrl("http://127.0.0.1/callback")).toThrow(
      "invalid_callback_url",
    );
    expect(() => validateLoopbackCallbackUrl("http://127.0.0.1:1234/cb\nINJECT")).toThrow(
      "invalid_callback_url",
    );
  });
});

describe("addPresetNativeConnections", () => {
  it("creates independent native connections grouped under serviceId with unique nativeNames", () => {
    const { userRoot } = setupTemp();
    const rev1 = sharedMcpRevision(readSharedMcpRegistry(userRoot));
    const firstIds = addPresetNativeConnections(userRoot, {
      preset: "stripe",
      label: "Stripe Work",
      backends: ["codex", "claude", "antigravity"],
      expectedRevision: rev1,
    });
    expect(firstIds).toHaveLength(2);
    const after1 = readSharedMcpRegistry(userRoot);
    expect(after1.services.stripe).toEqual({ label: "Stripe" });
    const conns1 = firstIds.map((id) => after1.connections[id]!);
    expect(conns1.map((c) => c.serviceId)).toEqual(["stripe", "stripe"]);
    expect(conns1.map((c) => c.label)).toEqual(["Stripe Work", "Stripe Work"]);
    expect(conns1.map((c) => c.enabled)).toEqual([true, true]);
    expect(conns1.map((c) => c.target)).toEqual([
      { kind: "http", url: "https://mcp.stripe.com", auth: { kind: "native" } },
      { kind: "http", url: "https://mcp.stripe.com", auth: { kind: "native" } },
    ]);
    expect(conns1[0]?.bindings.codex?.nativeName).toBe("stripe-codex");
    expect(conns1[1]?.bindings.claude?.nativeName).toBe("stripe-claude");

    const rev2 = sharedMcpRevision(after1);
    const secondIds = addPresetNativeConnections(userRoot, {
      preset: "stripe",
      label: "Stripe Personal",
      backends: ["codex"],
      expectedRevision: rev2,
    });
    expect(secondIds).toHaveLength(1);
    const after2 = readSharedMcpRegistry(userRoot);
    expect(after2.connections[secondIds[0]!]?.bindings.codex?.nativeName).toBe("stripe-codex-2");
  });

  it("rejects antigravity-only selection and unknown presets", () => {
    const { userRoot } = setupTemp();
    const rev = sharedMcpRevision(readSharedMcpRegistry(userRoot));
    expect(() =>
      addPresetNativeConnections(userRoot, {
        preset: "stripe",
        label: "Stripe",
        backends: ["antigravity"],
        expectedRevision: rev,
      }),
    ).toThrow("mcp_native_backend_required");
    expect(() =>
      addPresetNativeConnections(userRoot, {
        preset: "unknown",
        label: "Unknown",
        backends: ["codex"],
        expectedRevision: rev,
      }),
    ).toThrow("mcp_preset_not_found");
  });
});

describe("NativeMcpLoginService", () => {
  it("rejects antigravity, disabled connections, non-native connections, and duplicate active logins", async () => {
    const { root, nexusHome, userRoot } = setupTemp();
    const rev = sharedMcpRevision(readSharedMcpRegistry(userRoot));
    const [codexId] = addPresetNativeConnections(userRoot, {
      preset: "stripe",
      label: "Stripe",
      backends: ["codex"],
      expectedRevision: rev,
    });
    const registry = readSharedMcpRegistry(userRoot);
    const bearerId = newMcpConnectionId();
    const disabledId = newMcpConnectionId();
    registry.services["custom"] = { label: "Custom" };
    registry.connections[bearerId] = {
      serviceId: "custom",
      label: "Bearer",
      enabled: true,
      target: {
        kind: "http",
        url: "https://example.com/mcp",
        auth: { kind: "bearer", secretEnv: "EXAMPLE_TOKEN" },
      },
      bindings: { codex: { nativeName: "custom-bearer", enabled: true } },
    };
    registry.connections[disabledId] = {
      serviceId: "stripe",
      label: "Stripe Disabled",
      enabled: false,
      target: {
        kind: "http",
        url: "https://mcp.stripe.com",
        auth: { kind: "native" },
      },
      bindings: { claude: { nativeName: "stripe-disabled", enabled: true } },
    };
    writeSharedMcpRegistry(userRoot, registry, sharedMcpRevision(readSharedMcpRegistry(userRoot)));
    const nextRev = sharedMcpRevision(readSharedMcpRegistry(userRoot));

    let spawned: ReturnType<typeof fakeChild> | null = null;
    const service = new NativeMcpLoginService({
      nexusHome,
      userRoot,
      repoRoot: root,
      spawnProcess: () => {
        spawned = fakeChild();
        return spawned;
      },
    });

    try {
      expect(() =>
        service.startLogin({ connectionId: codexId!, backend: "antigravity", expectedRevision: nextRev }),
      ).toThrowError(NativeMcpLoginError);
      try {
        service.startLogin({ connectionId: codexId!, backend: "antigravity", expectedRevision: nextRev });
      } catch (error) {
        expect((error as NativeMcpLoginError).code).toBe("native_login_unsupported");
        expect((error as NativeMcpLoginError).status).toBe(400);
      }

      expect(() =>
        service.startLogin({ connectionId: bearerId, backend: "codex", expectedRevision: nextRev }),
      ).toThrow("shared_mcp_native_oauth_not_applicable");

      expect(() =>
        service.startLogin({ connectionId: disabledId, backend: "claude", expectedRevision: nextRev }),
      ).toThrow("shared_mcp_server_disabled");

      const job = service.startLogin({
        connectionId: codexId!,
        backend: "codex",
        expectedRevision: nextRev,
      });
      expect(job.state).toBe("running");
      expect(job.mode).toBe("host_browser");
      expect(job.nativeName).toBe("stripe-codex");

      expect(() =>
        service.startLogin({ connectionId: codexId!, backend: "codex", expectedRevision: nextRev }),
      ).toThrow("native_login_active");

      spawned!.emit("close", 0);
      expect(service.getLogin(job.id).state).toBe("completed");
      expect(service.getLogin(job.id).exitCode).toBe(0);
      expect(service.listLogins()).toHaveLength(1);
    } finally {
      await service.close();
    }
  });

  it("supports --no-browser relay mode for codex and claude, and rejects opencode relay", async () => {
    const { root, nexusHome, userRoot } = setupTemp();
    const rev = sharedMcpRevision(readSharedMcpRegistry(userRoot));
    const [codexId, claudeId, opencodeId] = addPresetNativeConnections(userRoot, {
      preset: "stripe",
      label: "Stripe",
      backends: ["codex", "claude", "opencode"],
      expectedRevision: rev,
    });
    const nextRev = sharedMcpRevision(readSharedMcpRegistry(userRoot));

    const specs: Array<{ command: string; args: string[] }> = [];
    const children: Array<ReturnType<typeof fakeChild>> = [];
    const service = new NativeMcpLoginService({
      nexusHome,
      userRoot,
      repoRoot: root,
      spawnProcess: (spec) => {
        specs.push({ command: spec.command, args: spec.args });
        const child = fakeChild();
        children.push(child);
        return child;
      },
    });

    try {
      expect(() =>
        service.startLogin({
          connectionId: opencodeId!,
          backend: "opencode",
          expectedRevision: nextRev,
          mode: "relay",
        }),
      ).toThrow("native_relay_unsupported");

      const codexJob = service.startLogin({
        connectionId: codexId!,
        backend: "codex",
        expectedRevision: nextRev,
        mode: "relay",
      });
      expect(codexJob.mode).toBe("relay");
      expect(specs[0]?.args).toContain("--no-browser");
      expect(specs[0]?.command).toBe(process.execPath);

      const codexChild = children[0]!;
      let receivedStdin = "";
      codexChild.stdin.on("data", (chunk) => {
        receivedStdin += chunk.toString("utf8");
      });
      codexChild.stdout.write(
        "Authorize the MCP server by opening this URL in your browser:\nhttps://accounts.google.com/o/oauth2/v2/auth?state=abc\n",
      );
      await new Promise((r) => setTimeout(r, 15));

      const waiting = service.getLogin(codexJob.id);
      expect(waiting.state).toBe("awaiting_callback");
      expect(waiting.authorizationUrl).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
      );

      expect(() =>
        service.submitCallback(codexJob.id, "https://attacker.example/cb"),
      ).toThrow("invalid_callback_url");

      const completing = service.submitCallback(
        codexJob.id,
        "http://127.0.0.1:54321/callback?code=c1&state=abc",
      );
      expect(completing.state).toBe("completing");
      expect(completing.authorizationUrl).toBeUndefined();
      expect(() =>
        service.submitCallback(codexJob.id, "http://127.0.0.1:54321/callback?code=c2&state=abc"),
      ).toThrow("native_callback_not_expected");

      await new Promise((r) => setTimeout(r, 10));
      expect(receivedStdin).toBe("http://127.0.0.1:54321/callback?code=c1&state=abc\n");
      codexChild.emit("close", 0);
      expect(service.getLogin(codexJob.id).state).toBe("completed");
      expect(service.getLogin(codexJob.id).authorizationUrl).toBeUndefined();

      // Claude relay wraps with python3 PTY bridge so interactive TTY checks pass.
      const claudeJob = service.startLogin({
        connectionId: claudeId!,
        backend: "claude",
        expectedRevision: nextRev,
        mode: "relay",
      });
      expect(specs[1]?.command).toBe("/usr/bin/python3");
      expect(specs[1]?.args).toContain("--no-browser");
      const claudeChild = children[1]!;
      claudeChild.stdout.write("Visit this URL to authorize:\n  https://claude.ai/oauth/test\n");
      await new Promise((r) => setTimeout(r, 15));
      expect(service.getLogin(claudeJob.id).authorizationUrl).toBe("https://claude.ai/oauth/test");

      const cancelled = service.cancelLogin(claudeJob.id);
      expect(cancelled.state).toBe("failed");
      expect(cancelled.error).toBe("native_login_cancelled");
      expect(cancelled.authorizationUrl).toBeUndefined();
      expect(claudeChild.killed).toBe(true);
    } finally {
      await service.close();
    }
  });

  it("handles spawn errors and close failure cleanly", async () => {
    const { root, nexusHome, userRoot } = setupTemp();
    const rev = sharedMcpRevision(readSharedMcpRegistry(userRoot));
    const [codexId] = addPresetNativeConnections(userRoot, {
      preset: "stripe",
      label: "Stripe",
      backends: ["codex"],
      expectedRevision: rev,
    });
    const nextRev = sharedMcpRevision(readSharedMcpRegistry(userRoot));

    const failingSpawn = new NativeMcpLoginService({
      nexusHome,
      userRoot,
      repoRoot: root,
      spawnProcess: () => {
        throw new Error("ENOENT");
      },
    });
    const failedJob = failingSpawn.startLogin({
      connectionId: codexId!,
      backend: "codex",
      expectedRevision: nextRev,
    });
    expect(failedJob.state).toBe("failed");
    expect(failedJob.error).toBe("native_login_spawn_failed");
    await failingSpawn.close();

    let child: ReturnType<typeof fakeChild> | null = null;
    const nonZero = new NativeMcpLoginService({
      nexusHome,
      userRoot,
      repoRoot: root,
      spawnProcess: () => {
        child = fakeChild();
        return child;
      },
    });
    const job = nonZero.startLogin({
      connectionId: codexId!,
      backend: "codex",
      expectedRevision: nextRev,
    });
    child!.emit("close", 1);
    expect(nonZero.getLogin(job.id).state).toBe("failed");
    expect(nonZero.getLogin(job.id).error).toBe("native_login_failed");
    expect(nonZero.getLogin(job.id).exitCode).toBe(1);
    await nonZero.close();
  });
});
