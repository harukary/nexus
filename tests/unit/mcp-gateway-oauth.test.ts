import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addPresetOAuthConnection,
} from "../../src/context/mcp-presets.js";
import {
  ensureMcpGatewayConfig,
  MCP_GATEWAY_TOKEN_ENV,
  mcpGatewayBackendToken,
  mcpGatewayConfigPath,
  mcpGatewayUpstreamUrl,
} from "../../src/context/mcp-gateway-config.js";
import { InMemoryMcpOAuthVault } from "../../src/context/mcp-gateway-vault.js";
import { McpGatewayOAuthError, McpGatewayOAuthService } from "../../src/context/mcp-gateway-oauth.js";
import {
  emptySharedMcpRegistry,
  newMcpConnectionId,
  type McpConnection,
  projectSharedMcp,
  readSharedMcpRegistry,
  sharedMcpRevision,
  writeSharedMcpRegistry,
} from "../../src/context/shared-mcp.js";
import { buildBackendEnvironment } from "../../src/config/child-env.js";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mcp-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeLegacyGmail(userRoot: string, bindings: McpConnection["bindings"], client?: {
  clientId: string;
  clientSecretEnv: string;
}): string {
  const registry = emptySharedMcpRegistry();
  const id = newMcpConnectionId();
  registry.services.gmail = { label: "Gmail" };
  registry.connections[id] = {
    serviceId: "gmail",
    label: "Gmail",
    enabled: true,
    target: {
      kind: "http",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      auth: { kind: "oauth", scopes: ["https://www.googleapis.com/auth/gmail.readonly"], ...client },
    },
    bindings,
  };
  writeSharedMcpRegistry(userRoot, registry);
  return id;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("McpGatewayOAuthService and projection", () => {
  it("projects one shared oauth connection across all 4 backends including antigravity", () => {
    const nexusHome = makeTmp();
    const userRoot = path.join(nexusHome, "user");
    const gw = ensureMcpGatewayConfig(nexusHome, 19991);
    const registry = emptySharedMcpRegistry();
    writeSharedMcpRegistry(userRoot, registry);

    const [id] = addPresetOAuthConnection(userRoot, {
      preset: "stripe",
      label: "Stripe Shared",
      backends: ["codex", "claude", "opencode", "antigravity"],
      expectedRevision: sharedMcpRevision(registry),
    });
    expect(id).toMatch(/^mcp_[a-f0-9]{32}$/);

    const updated = readSharedMcpRegistry(userRoot);
    const expectedUrl = mcpGatewayUpstreamUrl(gw.port, id!);

    expect(projectSharedMcp(updated, "codex", nexusHome).stripe).toEqual({
      url: expectedUrl,
      bearer_token_env_var: MCP_GATEWAY_TOKEN_ENV,
    });
    expect(projectSharedMcp(updated, "claude", nexusHome).stripe).toEqual({
      type: "http",
      url: expectedUrl,
      headers: { Authorization: `Bearer \${${MCP_GATEWAY_TOKEN_ENV}}` },
    });
    expect(projectSharedMcp(updated, "opencode", nexusHome).stripe).toEqual({
      type: "remote",
      url: expectedUrl,
      headers: { Authorization: `Bearer {env:${MCP_GATEWAY_TOKEN_ENV}}` },
      oauth: false,
    });
    expect(projectSharedMcp(updated, "antigravity", nexusHome).stripe).toEqual({
      serverUrl: expectedUrl,
      headers: { Authorization: `Bearer ${mcpGatewayBackendToken(gw, "antigravity")}` },
    });

    const mockResolver = { resolve: () => undefined } as never;
    const codexEnv = buildBackendEnvironment({
      backend: "codex",
      source: { PATH: "/usr/bin" },
      registry: updated,
      resolver: mockResolver,
      nexusHome,
    });
    expect(codexEnv[MCP_GATEWAY_TOKEN_ENV]).toBe(mcpGatewayBackendToken(gw, "codex"));

    const agyEnv = buildBackendEnvironment({
      backend: "antigravity",
      source: { PATH: "/usr/bin" },
      registry: updated,
      resolver: mockResolver,
      nexusHome,
    });
    expect(agyEnv[MCP_GATEWAY_TOKEN_ENV]).toBeUndefined();
  });

  it("reuses gateway token when ensureMcpGatewayConfig updates port", () => {
    const nexusHome = makeTmp();
    const first = ensureMcpGatewayConfig(nexusHome, 18889);
    const second = ensureMcpGatewayConfig(nexusHome, 19000);
    expect(second.token).toBe(first.token);
    expect(second.port).toBe(19000);
  });

  it("rotates the legacy gateway credential before deriving backend credentials", () => {
    const nexusHome = makeTmp();
    const file = mcpGatewayConfigPath(nexusHome);
    const legacy = "a".repeat(43);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ port: 18889, token: legacy }), { mode: 0o600 });
    const config = ensureMcpGatewayConfig(nexusHome, 18889);
    expect(config.token).not.toBe(legacy);
    expect(mcpGatewayBackendToken(config, "codex")).not.toBe(mcpGatewayBackendToken(config, "antigravity"));
  });

  it("runs DCR + paste-back OAuth flow (including missing http:// prefix) and prevents replay", async () => {
    const userRoot = makeTmp();
    const empty = emptySharedMcpRegistry();
    writeSharedMcpRegistry(userRoot, empty);
    const [id] = addPresetOAuthConnection(userRoot, {
      preset: "neon",
      label: "Neon",
      backends: ["codex", "claude", "antigravity"],
      expectedRevision: sharedMcpRevision(empty),
    });

    let tokenCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(init?.redirect).toBe("manual");
      if (url === "https://mcp.neon.tech/.well-known/oauth-protected-resource/mcp") {
        return jsonResponse({
          resource: "https://mcp.neon.tech/mcp",
          authorization_servers: ["https://auth.neon.example/"],
          scopes_supported: ["read", "write"],
        });
      }
      if (url === "https://auth.neon.example/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: "https://auth.neon.example",
          authorization_endpoint: "https://auth.neon.example/authorize",
          token_endpoint: "https://auth.neon.example/token",
          registration_endpoint: "https://auth.neon.example/register",
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url === "https://auth.neon.example/register") {
        return jsonResponse({ client_id: "dcr-client-123" }, 201);
      }
      if (url === "https://auth.neon.example/token") {
        tokenCalls++;
        const body = String(init?.body ?? "");
        expect(body).toContain("code_verifier=");
        return jsonResponse({
          access_token: "access-token-1",
          refresh_token: "refresh-token-1",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const vault = new InMemoryMcpOAuthVault();
    const service = new McpGatewayOAuthService({ userRoot, vault, fetchImpl: fetchImpl as typeof fetch });

    const started = await service.start(id!);
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.searchParams.get("client_id")).toBe("dcr-client-123");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const redirectUri = authUrl.searchParams.get("redirect_uri")!;
    const state = authUrl.searchParams.get("state")!;
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    // Wrong state is rejected without consuming attempt.
    await expect(
      service.complete(id!, `${redirectUri}?code=abc&state=wrong-state`),
    ).rejects.toMatchObject({ code: "mcp_oauth_invalid_callback" });

    // Paste-back without http:// scheme succeeds.
    const pastedWithoutScheme = `${redirectUri.replace(/^http:\/\//, "")}?code=auth-code-1&state=${state}`;
    const completed = await service.complete(id!, pastedWithoutScheme);
    expect(completed.state).toBe("signed_in");
    expect(tokenCalls).toBe(1);

    // Replay fails because attempt was consumed.
    await expect(
      service.complete(id!, `${redirectUri}?code=auth-code-1&state=${state}`),
    ).rejects.toMatchObject({ code: "mcp_oauth_attempt_expired" });

    expect((await service.getStatus(id!)).state).toBe("signed_in");
    expect(await service.getAccessToken(id!)).toBe("access-token-1");

    await service.signOut(id!);
    expect((await service.getStatus(id!)).state).toBe("needs_sign_in");
    expect(await service.getAccessToken(id!)).toBeUndefined();
  });

  it("supports pre-registered Google Gmail OAuth client with offline+consent and refreshes token", async () => {
    const userRoot = makeTmp();
    const id = writeLegacyGmail(userRoot, {
      codex: { nativeName: "gmail", enabled: true },
      claude: { nativeName: "gmail", enabled: true },
      opencode: { nativeName: "gmail", enabled: true },
      antigravity: { nativeName: "gmail", enabled: true },
    }, {
      clientId: "google-desktop-client.apps.googleusercontent.com",
      clientSecretEnv: "TEST_GMAIL_CLIENT_SECRET",
    });

    let nowMs = 1_700_000_000_000;
    let refreshCount = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1") {
        return jsonResponse({
          resource: "https://gmailmcp.googleapis.com/mcp/v1",
          authorization_servers: ["https://accounts.google.com/"],
          scopes_supported: ["https://www.googleapis.com/auth/gmail.readonly"],
        });
      }
      if (url === "https://accounts.google.com/.well-known/openid-configuration") {
        return jsonResponse({
          issuer: "https://accounts.google.com",
          authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        const body = String(init?.body ?? "");
        expect(body).toContain("client_secret=super-secret-value");
        if (body.includes("grant_type=refresh_token")) {
          refreshCount++;
          return jsonResponse({
            access_token: "google-access-2",
            expires_in: 3600,
          });
        }
        return jsonResponse({
          access_token: "google-access-1",
          refresh_token: "google-refresh-1",
          expires_in: 120,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const vault = new InMemoryMcpOAuthVault();
    const service = new McpGatewayOAuthService({
      userRoot,
      vault,
      resolveSecret: (name) => (name === "TEST_GMAIL_CLIENT_SECRET" ? "super-secret-value" : undefined),
      fetchImpl: fetchImpl as typeof fetch,
      now: () => nowMs,
    });

    const started = await service.start(id!);
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    expect(authUrl.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly");

    const redirectUri = authUrl.searchParams.get("redirect_uri")!;
    const state = authUrl.searchParams.get("state")!;
    await service.complete(id!, `${redirectUri}?code=g-code&state=${state}`);

    // Within 5-minute refresh margin, triggers refresh immediately.
    const refreshed = await service.getAccessToken(id!);
    expect(refreshed).toBe("google-access-2");
    expect(refreshCount).toBe(1);
    nowMs += 1_000;
    expect(await service.getAccessToken(id!)).toBe("google-access-2");
    expect(refreshCount).toBe(1);
  });

  it("clears stored grant on invalid_grant refresh failure", async () => {
    const userRoot = makeTmp();
    const empty = emptySharedMcpRegistry();
    writeSharedMcpRegistry(userRoot, empty);
    const [id] = addPresetOAuthConnection(userRoot, {
      preset: "stripe",
      label: "Stripe",
      backends: ["codex"],
      expectedRevision: sharedMcpRevision(empty),
      clientId: "stripe-client",
    });

    const vault = new InMemoryMcpOAuthVault();
    await vault.write(id!, {
      url: "https://mcp.stripe.com",
      resource: "https://mcp.stripe.com",
      issuer: "https://mcp.stripe.com",
      authorizationEndpoint: "https://mcp.stripe.com/auth",
      tokenEndpoint: "https://mcp.stripe.com/token",
      clientId: "stripe-client",
      configuredClient: true,
      basicAuthOnly: false,
      scopes: [],
      accessToken: "stale-access",
      refreshToken: "dead-refresh",
      expiresAt: Date.now() - 10_000,
    });

    const fetchImpl = vi.fn(async () => jsonResponse({ error: "invalid_grant" }, 400));
    const service = new McpGatewayOAuthService({ userRoot, vault, fetchImpl: fetchImpl as typeof fetch });

    expect(await service.getAccessToken(id!)).toBeUndefined();
    expect(await vault.read(id!)).toBeUndefined();
    expect((await service.getStatus(id!)).state).toBe("needs_sign_in");
  });

  it("fails clearly when server lacks DCR and no clientId is configured", async () => {
    const userRoot = makeTmp();
    const id = writeLegacyGmail(userRoot, { codex: { nativeName: "gmail", enabled: true } });

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("oauth-protected-resource")) {
        return jsonResponse({
          resource: "https://gmailmcp.googleapis.com/mcp/v1",
          authorization_servers: ["https://accounts.google.com/"],
        });
      }
      return jsonResponse({
        issuer: "https://accounts.google.com",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
      });
    });

    const service = new McpGatewayOAuthService({
      userRoot,
      vault: new InMemoryMcpOAuthVault(),
      fetchImpl: fetchImpl as typeof fetch,
    });

    await expect(service.start(id!)).rejects.toBeInstanceOf(McpGatewayOAuthError);
    await expect(service.start(id!)).rejects.toMatchObject({ code: "mcp_oauth_client_required" });
  });
});
