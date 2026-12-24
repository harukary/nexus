import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureMcpGatewayConfig, MCP_GATEWAY_PATH_PREFIX, mcpGatewayBackendToken } from "../../../src/context/mcp-gateway-config.js";
import { InMemoryMcpOAuthVault } from "../../../src/context/mcp-gateway-vault.js";
import { McpGatewayOAuthService } from "../../../src/context/mcp-gateway-oauth.js";
import { addPresetOAuthConnection } from "../../../src/context/mcp-presets.js";
import { emptySharedMcpRegistry, newMcpConnectionId, projectSharedMcp, readSharedMcpRegistry, setMcpBindingEnabled, shareMcpWithAllBackends, sharedMcpRevision, writeSharedMcpRegistry } from "../../../src/context/shared-mcp.js";
import { registerMcpGatewayRelayRoute } from "../../../src/server/http/routes/mcp-gateway-relay.js";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mcp-relay-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP gateway relay route", () => {
  it("shares an existing Bearer connection with Antigravity without publishing the upstream secret", async () => {
    const nexusHome = makeTmp();
    const userRoot = path.join(nexusHome, "user");
    const gateway = ensureMcpGatewayConfig(nexusHome, 18999);
    const antigravityToken = mcpGatewayBackendToken(gateway, "antigravity");
    const registry = emptySharedMcpRegistry();
    const id = newMcpConnectionId();
    const workspaceId = newMcpConnectionId();
    registry.services = { stripe: { label: "Stripe" }, workspace: { label: "Workspace" } };
    registry.connections[id] = {
      serviceId: "stripe",
      label: "Stripe",
      enabled: true,
      target: { kind: "http", url: "https://mcp.stripe.com", auth: { kind: "bearer", secretEnv: "STRIPE_TOKEN" } },
      bindings: {
        codex: { nativeName: "stripe", enabled: true },
        claude: { nativeName: "stripe", enabled: false },
      },
    };
    registry.connections[workspaceId] = {
      serviceId: "workspace",
      label: "Workspace",
      enabled: true,
      target: { kind: "http", url: "https://gmailmcp.googleapis.com/mcp/v1", auth: { kind: "bearer", secretEnv: "GMAIL_TOKEN" } },
      bindings: { codex: { nativeName: "workspace", enabled: true } },
    };
    expect(shareMcpWithAllBackends(registry)).toEqual([id]);
    expect(shareMcpWithAllBackends(registry)).toEqual([]);
    expect(registry.connections[id].bindings.claude?.enabled).toBe(false);
    expect(registry.connections[workspaceId].bindings.antigravity).toBeUndefined();
    writeSharedMcpRegistry(userRoot, registry);
    const published = projectSharedMcp(registry, "antigravity", nexusHome);
    expect(published).toEqual({
      stripe: {
        serverUrl: `http://127.0.0.1:18999${MCP_GATEWAY_PATH_PREFIX}${id}`,
        headers: { Authorization: `Bearer ${antigravityToken}` },
      },
    });

    const oauth = new McpGatewayOAuthService({ userRoot, vault: new InMemoryMcpOAuthVault() });
    const app = Fastify();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
    registerMcpGatewayRelayRoute(app, {
      nexusHome,
      userRoot,
      isBackendEnabled: () => true,
      oauth,
      fetchImpl,
      resolveSecret: name => name === "STRIPE_TOKEN" ? "upstream-secret" : undefined,
    });
    try {
      const request = (connectionId: string) => app.inject({
        method: "POST",
        url: MCP_GATEWAY_PATH_PREFIX + connectionId,
        headers: { authorization: `Bearer ${antigravityToken}` },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      expect((await request(id)).statusCode).toBe(202);
      expect(fetchImpl).toHaveBeenCalledWith("https://mcp.stripe.com", expect.objectContaining({
        redirect: "manual",
        headers: expect.objectContaining({ Authorization: "Bearer upstream-secret" }),
      }));
      expect((await request(workspaceId)).statusCode).toBe(404);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      await oauth.close();
    }
  });

  it("enforces token/Origin checks, returns mcp_sign_in_required, and relays verbatim JSON & SSE", async () => {
    const nexusHome = makeTmp();
    const userRoot = path.join(nexusHome, "user");
    const gw = ensureMcpGatewayConfig(nexusHome, 18999);
    const antigravityToken = mcpGatewayBackendToken(gw, "antigravity");
    const empty = emptySharedMcpRegistry();
    writeSharedMcpRegistry(userRoot, empty);
    const [id] = addPresetOAuthConnection(userRoot, {
      preset: "stripe",
      label: "Stripe Test",
      backends: ["codex", "claude", "opencode", "antigravity"],
      expectedRevision: sharedMcpRevision(empty),
      clientId: "stripe-client",
    });

    const vault = new InMemoryMcpOAuthVault();
    const upstreamFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer upstream-access-token");
      expect(headers["mcp-session-id"]).toBe("sess-42");
      expect(headers.cookie).toBeUndefined();
      expect(init?.redirect).toBe("manual");
      if (init?.method === "GET") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("event: message\ndata: {\"ok\":true}\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-42" },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { url: String(input) } }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-protocol-version": "2025-06-18" },
      });
    });

    const oauth = new McpGatewayOAuthService({ userRoot, vault });
    const app = Fastify();
    let antigravityEnabled = true;
    registerMcpGatewayRelayRoute(app, {
      nexusHome,
      userRoot,
      isBackendEnabled: backend => backend !== "antigravity" || antigravityEnabled,
      oauth,
      fetchImpl: upstreamFetch as typeof fetch,
    });
    await app.ready();

    try {
      // Missing token -> 401
      const unauth = await app.inject({
        method: "POST",
        url: `${MCP_GATEWAY_PATH_PREFIX}${id}`,
        payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
      });
      expect(unauth.statusCode).toBe(401);

      // Browser Origin header -> 403
      const browserOrigin = await app.inject({
        method: "POST",
        url: `${MCP_GATEWAY_PATH_PREFIX}${id}`,
        headers: { authorization: `Bearer ${antigravityToken}`, origin: "https://evil.example" },
        payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
      });
      expect(browserOrigin.statusCode).toBe(403);

      // Signed out -> 401 mcp_sign_in_required
      const signedOut = await app.inject({
        method: "POST",
        url: `${MCP_GATEWAY_PATH_PREFIX}${id}`,
        headers: { authorization: `Bearer ${antigravityToken}`, "content-type": "application/json" },
        payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      expect(signedOut.statusCode).toBe(401);
      expect(signedOut.json().error).toBe("mcp_sign_in_required");

      // Store valid grant -> POST relays verbatim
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
        accessToken: "upstream-access-token",
        expiresAt: Date.now() + 3_600_000,
      });

      const ok = await app.inject({
        method: "POST",
        url: `${MCP_GATEWAY_PATH_PREFIX}${id}`,
        headers: {
          authorization: `Bearer ${antigravityToken}`,
          "content-type": "application/json",
          "mcp-session-id": "sess-42",
          cookie: "should-not-forward=1",
        },
        payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["mcp-protocol-version"]).toBe("2025-06-18");
      expect(ok.json().result.url).toBe("https://mcp.stripe.com");

      // GET SSE relays verbatim
      const sse = await app.inject({
        method: "GET",
        url: `${MCP_GATEWAY_PATH_PREFIX}${id}`,
        headers: {
          authorization: `Bearer ${antigravityToken}`,
          accept: "text/event-stream",
          "mcp-session-id": "sess-42",
        },
      });
      expect(sse.statusCode).toBe(200);
      expect(sse.headers["content-type"]).toContain("text/event-stream");
      expect(sse.body).toContain("event: message");

      const list = (token: string) => app.inject({
        method: "POST",
        url: `${MCP_GATEWAY_PATH_PREFIX}${id}`,
        headers: { authorization: `Bearer ${token}`, "mcp-session-id": "sess-42" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      antigravityEnabled = false;
      const calls = upstreamFetch.mock.calls.length;
      expect((await list(antigravityToken)).statusCode).toBe(404);
      expect(upstreamFetch).toHaveBeenCalledTimes(calls);
      expect((await list(mcpGatewayBackendToken(gw, "codex"))).statusCode).toBe(200);

      antigravityEnabled = true;
      const registry = readSharedMcpRegistry(userRoot);
      registry.connections[id!] = setMcpBindingEnabled(registry.connections[id!]!, "antigravity", false);
      writeSharedMcpRegistry(userRoot, registry);
      expect((await list(antigravityToken)).statusCode).toBe(404);
      expect((await list(gw.token)).statusCode).toBe(401);
      expect((await list(mcpGatewayBackendToken(gw, "codex"))).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
