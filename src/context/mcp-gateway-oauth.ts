import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { readSharedMcpRegistry, type McpConnection } from "./shared-mcp.js";
import type { McpOAuthGrant, McpOAuthVault } from "./mcp-gateway-vault.js";

const PENDING_TTL_MS = 10 * 60_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const DISCOVERY_TTL_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const GOOGLE_ISSUER = "https://accounts.google.com";

const OAUTH_ERROR_CODES = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);

const TERMINAL_OAUTH_ERRORS = new Set(["invalid_grant"]);

export type McpOAuthState = "signed_in" | "needs_sign_in" | "expired" | "vault_unavailable";

export interface McpOAuthStatusView {
  connectionId: string;
  state: McpOAuthState;
  pending: boolean;
  expiresAt: number | null;
  hasClientId: boolean;
  hasClientSecretEnv: boolean;
  hasScopes: boolean;
  error?: string;
}

export class McpGatewayOAuthError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message?: string,
  ) {
    super(message ?? code);
  }
}

interface Discovery {
  readonly issuer: string;
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly scopes: readonly string[];
  readonly basicAuthOnly: boolean;
}

interface PendingAttempt {
  readonly startedAt: number;
  readonly expiresAt: number;
  readonly url: string;
  readonly configuredClient: boolean;
  readonly clientSecretEnv?: string;
  readonly clientId: string;
  readonly issuedClientSecret?: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly verifier: string;
  readonly scopes: readonly string[];
  readonly discovery: Discovery;
  readonly signOutEpoch: number;
}

type OAuthTarget = Extract<McpConnection["target"], { kind: "http" }> & {
  auth: Extract<Extract<McpConnection["target"], { kind: "http" }>["auth"], { kind: "oauth" }>;
};

export interface McpGatewayOAuthServiceOptions {
  userRoot: string;
  vault: McpOAuthVault;
  resolveSecret?: (envName: string) => string | undefined;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const isLoopbackHost = (hostname: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(hostname.toLowerCase());

const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/+$/, "") === right.replace(/\/+$/, "");

function safeEndpoint(value: unknown, allowLoopbackHttp: boolean): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.hash) return undefined;
    if (parsed.protocol === "https:") return parsed.toString();
    if (allowLoopbackHttp && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parsePastedUrl(text: string): URL | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 16_384) return undefined;
  for (const candidate of [trimmed, `http://${trimmed}`]) {
    try {
      return new URL(candidate);
    } catch {
      // Try adding http:// when mobile browsers omit the scheme.
    }
  }
  return undefined;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function grantMatches(connection: McpConnection, target: OAuthTarget, grant: McpOAuthGrant): boolean {
  if (grant.url !== target.url) return false;
  if (target.auth.clientId !== undefined) {
    if (!grant.configuredClient) return false;
    if (grant.clientId !== target.auth.clientId) return false;
    if ((grant.clientSecretEnv ?? undefined) !== (target.auth.clientSecretEnv ?? undefined)) return false;
  } else {
    if (grant.configuredClient) return false;
  }
  void connection;
  return true;
}

function extractResourceMetadataUrl(wwwAuthenticate: string | null): string | undefined {
  if (!wwwAuthenticate) return undefined;
  const match = /resource_metadata="([^"]+)"/i.exec(wwwAuthenticate);
  return match?.[1];
}

export class McpGatewayOAuthService {
  private readonly pending = new Map<string, PendingAttempt>();
  private readonly discovered = new Map<string, { at: number; value: Discovery }>();
  private readonly signOutEpochs = new Map<string, number>();
  private readonly refreshLocks = new Map<string, Promise<string | undefined>>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: McpGatewayOAuthServiceOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  private readOAuthConnection(connectionId: string): { connection: McpConnection; target: OAuthTarget } {
    const registry = readSharedMcpRegistry(this.options.userRoot);
    const connection = registry.connections[connectionId];
    if (!connection) {
      throw new McpGatewayOAuthError("shared_mcp_connection_not_found", 404, "MCP connection not found.");
    }
    if (connection.target.kind !== "http" || connection.target.auth.kind !== "oauth") {
      throw new McpGatewayOAuthError("mcp_oauth_not_supported", 400, "Connection does not use Host OAuth.");
    }
    return { connection, target: connection.target as OAuthTarget };
  }

  private async fetchJson(
    url: string,
    init?: RequestInit,
  ): Promise<{ status: number; headers: Headers; body?: Record<string, unknown> | undefined }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        redirect: "manual",
        signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
        headers: {
          Accept: "application/json",
          ...(init?.headers ?? {}),
        },
      });
      if (!response.body) {
        const text = await response.text();
        if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
          throw new McpGatewayOAuthError("mcp_oauth_response_too_large", 502, "OAuth response exceeded size limit.");
        }
        return { status: response.status, headers: response.headers, body: parseJsonObject(text) };
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new McpGatewayOAuthError("mcp_oauth_response_too_large", 502, "OAuth response exceeded size limit.");
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder().decode(combined);
      return { status: response.status, headers: response.headers, body: parseJsonObject(text) };
    } finally {
      clearTimeout(timer);
    }
  }

  private async discover(upstreamUrl: string): Promise<Discovery> {
    const cached = this.discovered.get(upstreamUrl);
    if (cached && this.now() - cached.at < DISCOVERY_TTL_MS) {
      return cached.value;
    }
    const target = new URL(upstreamUrl);
    const allowLoopbackHttp = target.protocol === "http:" && isLoopbackHost(target.hostname);

    const prmCandidates: string[] = [];
    const normalizedPath = target.pathname.replace(/\/+$/, "");
    if (normalizedPath && normalizedPath !== "/") {
      prmCandidates.push(`${target.origin}/.well-known/oauth-protected-resource${normalizedPath}`);
    }
    prmCandidates.push(`${target.origin}/.well-known/oauth-protected-resource`);

    let protectedResource: Record<string, unknown> | undefined;
    for (const candidate of prmCandidates) {
      try {
        const res = await this.fetchJson(candidate);
        if (res.status === 200 && res.body) {
          protectedResource = res.body;
          break;
        }
      } catch {
        // Try next candidate.
      }
    }

    if (!protectedResource) {
      try {
        const probe = await this.fetchImpl(upstreamUrl, {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
          signal: AbortSignal.timeout(5_000),
        });
        const hinted = extractResourceMetadataUrl(probe.headers.get("www-authenticate"));
        const safeHint = hinted ? safeEndpoint(hinted, allowLoopbackHttp) : undefined;
        if (safeHint) {
          const res = await this.fetchJson(safeHint);
          if (res.status === 200 && res.body) {
            protectedResource = res.body;
          }
        }
      } catch {
        // Fall through to authorization-server discovery directly on origin.
      }
    }

    const authServers = Array.isArray(protectedResource?.authorization_servers)
      ? (protectedResource.authorization_servers as unknown[]).filter(
          (item): item is string => typeof item === "string",
        )
      : [target.origin];

    const rawIssuer = authServers[0];
    const safeIssuer = rawIssuer ? safeEndpoint(rawIssuer, allowLoopbackHttp) : undefined;
    if (!safeIssuer) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_discovery_failed",
        502,
        "Server does not expose a supported OAuth authorization server.",
      );
    }
    const issuerUrl = new URL(safeIssuer);
    const issuerBase = safeIssuer.replace(/\/+$/, "");
    const issuerPath = issuerUrl.pathname.replace(/\/+$/, "");

    const asCandidates: string[] = [];
    if (issuerPath) {
      asCandidates.push(`${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`);
      asCandidates.push(`${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`);
    }
    asCandidates.push(`${issuerBase}/.well-known/oauth-authorization-server`);
    asCandidates.push(`${issuerBase}/.well-known/openid-configuration`);

    let authServer: Record<string, unknown> | undefined;
    for (const candidate of asCandidates) {
      try {
        const res = await this.fetchJson(candidate);
        if (res.status === 200 && res.body) {
          authServer = res.body;
          break;
        }
      } catch {
        // Try next metadata location.
      }
    }

    if (!authServer) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_discovery_failed",
        502,
        "Could not fetch OAuth authorization server metadata.",
      );
    }

    const namedIssuer = stringOf(authServer.issuer);
    if (!namedIssuer || !sameIdentifier(namedIssuer, safeIssuer)) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_issuer_mismatch",
        502,
        "Authorization server metadata issuer did not match.",
      );
    }

    const authorizationEndpoint = safeEndpoint(authServer.authorization_endpoint, allowLoopbackHttp);
    const tokenEndpoint = safeEndpoint(authServer.token_endpoint, allowLoopbackHttp);
    if (!authorizationEndpoint || !tokenEndpoint) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_discovery_failed",
        502,
        "Authorization server metadata is missing required endpoints.",
      );
    }

    const registrationEndpoint = safeEndpoint(authServer.registration_endpoint, allowLoopbackHttp);
    const scopes = Array.isArray(protectedResource?.scopes_supported)
      ? (protectedResource.scopes_supported as unknown[]).filter(
          (item): item is string => typeof item === "string" && item.length > 0,
        )
      : [];
    const methods = authServer.token_endpoint_auth_methods_supported;
    const basicAuthOnly =
      methods === undefined ||
      (Array.isArray(methods) &&
        methods.includes("client_secret_basic") &&
        !methods.includes("client_secret_post"));

    const discovery: Discovery = {
      issuer: namedIssuer.replace(/\/+$/, ""),
      resource: stringOf(protectedResource?.resource) ?? upstreamUrl,
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      scopes,
      basicAuthOnly,
    };
    this.discovered.set(upstreamUrl, { at: this.now(), value: discovery });
    return discovery;
  }

  private async registerClient(
    endpoint: string,
    redirectUri: string,
  ): Promise<{ clientId: string; issuedClientSecret?: string }> {
    const res = await this.fetchJson(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Nexus",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const clientId = stringOf(res.body?.client_id);
    if (res.status < 200 || res.status >= 300 || !clientId) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_registration_failed",
        502,
        "Dynamic client registration was refused by the authorization server.",
      );
    }
    const issuedClientSecret = stringOf(res.body?.client_secret);
    return { clientId, ...(issuedClientSecret ? { issuedClientSecret } : {}) };
  }

  private async tokenRequest(
    tokenEndpoint: string,
    form: Record<string, string>,
    client: { id: string; secret?: string },
    basicAuthOnly: boolean,
  ): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number | null; rejected?: boolean }> {
    const params = new URLSearchParams({ ...form, client_id: client.id });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        const encoded = Buffer.from(
          `${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`,
        ).toString("base64");
        headers.Authorization = `Basic ${encoded}`;
      } else {
        params.set("client_secret", client.secret);
      }
    }
    let res: { status: number; headers: Headers; body?: Record<string, unknown> | undefined };
    try {
      res = await this.fetchJson(tokenEndpoint, {
        method: "POST",
        headers,
        body: params.toString(),
      });
    } catch {
      throw new McpGatewayOAuthError("mcp_oauth_token_exchange_failed", 502, "Could not reach token endpoint.");
    }
    const accessToken = stringOf(res.body?.access_token);
    if (res.status === 200 && accessToken) {
      const refreshToken = stringOf(res.body?.refresh_token);
      const expiresIn = typeof res.body?.expires_in === "number" && Number.isFinite(res.body.expires_in)
        ? res.body.expires_in
        : undefined;
      return {
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        expiresAt: expiresIn && expiresIn > 0 ? Math.floor(this.now() + expiresIn * 1000) : null,
      };
    }
    const rawError = stringOf(res.body?.error);
    const code = rawError && OAUTH_ERROR_CODES.has(rawError) ? rawError : "token_error";
    const rejected = (res.status === 400 || res.status === 401) && TERMINAL_OAUTH_ERRORS.has(code);
    throw new McpGatewayOAuthError(
      rejected ? "mcp_oauth_invalid_grant" : "mcp_oauth_token_exchange_failed",
      rejected ? 401 : 502,
      code === "invalid_client"
        ? "Authorization server rejected the OAuth client credentials."
        : `Authorization server rejected the token request (${code}).`,
    );
  }

  private resolveConfiguredSecret(envName?: string): string | undefined {
    if (!envName) return undefined;
    const value = this.options.resolveSecret?.(envName);
    if (!value) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_client_secret_missing",
        400,
        `Missing configured OAuth client secret (${envName}).`,
      );
    }
    return value;
  }

  async start(connectionId: string): Promise<{
    connectionId: string;
    authorizationUrl: string;
    expiresAt: number;
  }> {
    const { target } = this.readOAuthConnection(connectionId);
    const signOutEpoch = this.signOutEpochs.get(connectionId) ?? 0;
    const discovery = await this.discover(target.url);

    // Nothing listens on this loopback address: user approves in any browser
    // and pastes back the redirected URL (same pattern as T3 Code).
    const port = randomInt(20_000, 60_000);
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    let clientId: string;
    let issuedClientSecret: string | undefined;
    let configuredClient = false;
    if (target.auth.clientId) {
      clientId = target.auth.clientId;
      configuredClient = true;
      // Fail fast before opening browser if secret env is configured but missing.
      if (target.auth.clientSecretEnv) {
        this.resolveConfiguredSecret(target.auth.clientSecretEnv);
      }
    } else if (discovery.registrationEndpoint) {
      const registered = await this.registerClient(discovery.registrationEndpoint, redirectUri);
      clientId = registered.clientId;
      issuedClientSecret = registered.issuedClientSecret;
    } else {
      throw new McpGatewayOAuthError(
        "mcp_oauth_client_required",
        400,
        "This server does not support dynamic client registration. Configure an OAuth client ID (and optional secret env var).",
      );
    }

    if ((this.signOutEpochs.get(connectionId) ?? 0) !== signOutEpoch) {
      throw new McpGatewayOAuthError("mcp_oauth_cancelled", 409, "Sign-in was cancelled.");
    }

    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(16).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    const scopes =
      target.auth.scopes && target.auth.scopes.length > 0
        ? target.auth.scopes
        : discovery.scopes;

    const authUrl = new URL(discovery.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (scopes.length > 0) {
      authUrl.searchParams.set("scope", scopes.join(" "));
    }
    if (sameIdentifier(discovery.issuer, GOOGLE_ISSUER)) {
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
    } else {
      authUrl.searchParams.set("resource", discovery.resource);
    }

    const startedAt = this.now();
    const expiresAt = startedAt + PENDING_TTL_MS;
    this.pending.set(connectionId, {
      startedAt,
      expiresAt,
      url: target.url,
      configuredClient,
      ...(target.auth.clientSecretEnv ? { clientSecretEnv: target.auth.clientSecretEnv } : {}),
      clientId,
      ...(issuedClientSecret ? { issuedClientSecret } : {}),
      redirectUri,
      state,
      verifier,
      scopes,
      discovery,
      signOutEpoch,
    });

    return { connectionId, authorizationUrl: authUrl.toString(), expiresAt };
  }

  async complete(
    connectionId: string,
    callbackUrl: string,
  ): Promise<{ connectionId: string; state: "signed_in"; expiresAt: number | null }> {
    const { target } = this.readOAuthConnection(connectionId);
    const attempt = this.pending.get(connectionId);
    if (!attempt || this.now() > attempt.expiresAt || attempt.url !== target.url) {
      this.pending.delete(connectionId);
      throw new McpGatewayOAuthError("mcp_oauth_attempt_expired", 409, "Start sign-in again.");
    }
    if (
      (attempt.configuredClient && target.auth.clientId !== attempt.clientId) ||
      (attempt.clientSecretEnv ?? undefined) !== (target.auth.clientSecretEnv ?? undefined)
    ) {
      this.pending.delete(connectionId);
      throw new McpGatewayOAuthError("mcp_oauth_attempt_expired", 409, "OAuth configuration changed; start sign-in again.");
    }

    const callback = parsePastedUrl(callbackUrl);
    if (!callback) {
      throw new McpGatewayOAuthError("mcp_oauth_invalid_callback", 400, "Paste the complete redirect URL from the browser.");
    }
    const callbackState = callback.searchParams.get("state");
    if (
      `${callback.origin}${callback.pathname}` !== attempt.redirectUri ||
      !callbackState ||
      !constantTimeEqual(callbackState, attempt.state)
    ) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_invalid_callback",
        400,
        "That redirect URL does not belong to the active sign-in attempt.",
      );
    }

    // Consume the attempt before exchanging so replay cannot reuse the code.
    this.pending.delete(connectionId);

    const errorParam = callback.searchParams.get("error");
    if (errorParam) {
      throw new McpGatewayOAuthError(
        "mcp_oauth_denied",
        400,
        errorParam === "access_denied" ? "Sign-in was declined." : "Authorization failed; please try again.",
      );
    }
    const code = callback.searchParams.get("code");
    if (!code) {
      throw new McpGatewayOAuthError("mcp_oauth_invalid_callback", 400, "Redirect URL is missing the authorization code.");
    }

    const secret =
      attempt.issuedClientSecret ??
      (attempt.configuredClient ? this.resolveConfiguredSecret(attempt.clientSecretEnv) : undefined);

    const form: Record<string, string> = {
      grant_type: "authorization_code",
      code,
      redirect_uri: attempt.redirectUri,
      code_verifier: attempt.verifier,
    };
    if (!sameIdentifier(attempt.discovery.issuer, GOOGLE_ISSUER)) {
      form.resource = attempt.discovery.resource;
    }

    const granted = await this.tokenRequest(
      attempt.discovery.tokenEndpoint,
      form,
      { id: attempt.clientId, ...(secret !== undefined ? { secret } : {}) },
      attempt.discovery.basicAuthOnly,
    );

    if ((this.signOutEpochs.get(connectionId) ?? 0) !== attempt.signOutEpoch) {
      throw new McpGatewayOAuthError("mcp_oauth_cancelled", 409, "Sign-in was cancelled.");
    }

    const grant: McpOAuthGrant = {
      url: attempt.url,
      resource: attempt.discovery.resource,
      issuer: attempt.discovery.issuer,
      authorizationEndpoint: attempt.discovery.authorizationEndpoint,
      tokenEndpoint: attempt.discovery.tokenEndpoint,
      clientId: attempt.clientId,
      ...(attempt.issuedClientSecret ? { issuedClientSecret: attempt.issuedClientSecret } : {}),
      configuredClient: attempt.configuredClient,
      ...(attempt.clientSecretEnv ? { clientSecretEnv: attempt.clientSecretEnv } : {}),
      basicAuthOnly: attempt.discovery.basicAuthOnly,
      scopes: [...attempt.scopes],
      accessToken: granted.accessToken,
      ...(granted.refreshToken ? { refreshToken: granted.refreshToken } : {}),
      expiresAt: granted.expiresAt,
    };
    await this.options.vault.write(connectionId, grant);
    return { connectionId, state: "signed_in", expiresAt: grant.expiresAt };
  }

  cancel(connectionId: string): { connectionId: string; cancelled: boolean } {
    const existed = this.pending.delete(connectionId);
    return { connectionId, cancelled: existed };
  }

  async signOut(connectionId: string): Promise<{ connectionId: string; state: "needs_sign_in" }> {
    this.signOutEpochs.set(connectionId, (this.signOutEpochs.get(connectionId) ?? 0) + 1);
    this.pending.delete(connectionId);
    await this.options.vault.delete(connectionId);
    return { connectionId, state: "needs_sign_in" };
  }

  async getAccessToken(
    connectionId: string,
    options?: { refusedToken?: string },
  ): Promise<string | undefined> {
    const existingLock = this.refreshLocks.get(connectionId);
    if (existingLock) {
      const token = await existingLock;
      if (token && token !== options?.refusedToken) return token;
    }

    const work = this.resolveAccessToken(connectionId, options?.refusedToken).finally(() => {
      if (this.refreshLocks.get(connectionId) === work) {
        this.refreshLocks.delete(connectionId);
      }
    });
    this.refreshLocks.set(connectionId, work);
    return work;
  }

  private async resolveAccessToken(
    connectionId: string,
    refusedToken?: string,
  ): Promise<string | undefined> {
    let connection: McpConnection;
    let target: OAuthTarget;
    try {
      const resolved = this.readOAuthConnection(connectionId);
      connection = resolved.connection;
      target = resolved.target;
    } catch {
      return undefined;
    }

    let grant: McpOAuthGrant | undefined;
    try {
      grant = await this.options.vault.read(connectionId);
    } catch {
      return undefined;
    }
    if (!grant || !grantMatches(connection, target, grant)) {
      return undefined;
    }

    const expiring = grant.expiresAt !== null && grant.expiresAt - this.now() < REFRESH_MARGIN_MS;
    const refused = refusedToken !== undefined && grant.accessToken === refusedToken;
    if (!expiring && !refused) {
      return grant.accessToken;
    }
    if (!grant.refreshToken) {
      return refused || (grant.expiresAt !== null && grant.expiresAt <= this.now())
        ? undefined
        : grant.accessToken;
    }

    const epoch = this.signOutEpochs.get(connectionId) ?? 0;
    let secret: string | undefined;
    try {
      secret =
        grant.issuedClientSecret ??
        (grant.configuredClient ? this.resolveConfiguredSecret(grant.clientSecretEnv) : undefined);
    } catch {
      return undefined;
    }

    const form: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: grant.refreshToken,
    };
    if (!sameIdentifier(grant.issuer, GOOGLE_ISSUER)) {
      form.resource = grant.resource;
    }

    try {
      const refreshed = await this.tokenRequest(
        grant.tokenEndpoint,
        form,
        { id: grant.clientId, ...(secret !== undefined ? { secret } : {}) },
        grant.basicAuthOnly,
      );
      if ((this.signOutEpochs.get(connectionId) ?? 0) !== epoch) {
        return undefined;
      }
      const nextGrant: McpOAuthGrant = {
        ...grant,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? grant.refreshToken,
        expiresAt: refreshed.expiresAt,
      };
      await this.options.vault.write(connectionId, nextGrant);
      return nextGrant.accessToken;
    } catch (error) {
      if (error instanceof McpGatewayOAuthError && error.code === "mcp_oauth_invalid_grant") {
        await this.options.vault.delete(connectionId).catch(() => undefined);
      }
      return undefined;
    }
  }

  async getStatus(connectionId: string): Promise<McpOAuthStatusView> {
    const { target } = this.readOAuthConnection(connectionId);
    const attempt = this.pending.get(connectionId);
    const pending = Boolean(attempt && this.now() <= attempt.expiresAt);
    if (attempt && !pending) this.pending.delete(connectionId);

    const base = {
      connectionId,
      pending,
      hasClientId: Boolean(target.auth.clientId),
      hasClientSecretEnv: Boolean(target.auth.clientSecretEnv),
      hasScopes: Boolean(target.auth.scopes?.length),
    };

    try {
      const grant = await this.options.vault.read(connectionId);
      if (!grant || !grantMatches(this.readOAuthConnection(connectionId).connection, target, grant)) {
        return { ...base, state: "needs_sign_in", expiresAt: null };
      }
      const expired =
        grant.expiresAt !== null && grant.expiresAt <= this.now() && !grant.refreshToken;
      return {
        ...base,
        state: expired ? "expired" : "signed_in",
        expiresAt: grant.expiresAt,
      };
    } catch {
      return { ...base, state: "vault_unavailable", expiresAt: null, error: "mcp_oauth_vault_unavailable" };
    }
  }

  async listStatuses(): Promise<McpOAuthStatusView[]> {
    const registry = readSharedMcpRegistry(this.options.userRoot);
    const ids = Object.entries(registry.connections)
      .filter(([, c]) => c.target.kind === "http" && c.target.auth.kind === "oauth")
      .map(([id]) => id)
      .sort();
    return Promise.all(ids.map((id) => this.getStatus(id)));
  }

  close(): void {
    this.pending.clear();
    this.discovered.clear();
  }
}
