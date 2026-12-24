import http from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformation,
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens
} from "@modelcontextprotocol/sdk/shared/auth.js";

import {
  NOTION_KEYCHAIN_SERVICE,
  NOTION_MCP_URL,
  loadLastAuthAt,
  loadPendingLogin,
  saveLastAuthAt,
  savePendingLogin,
  type PendingNotionLogin
} from "./config.js";
import { keychainDelete, keychainReadJson, keychainWriteJson } from "./keychain.js";

export interface StoredOAuthState {
  tokens?: OAuthTokens;
  clientInformation?: OAuthClientInformation;
  codeVerifier?: string;
}

export interface CallbackPayload {
  code: string;
  state: string;
}

async function findAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to allocate localhost callback port")));
        return;
      }
      const port = address.port;
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }
        resolve(port);
      });
    });
  });
}

function callbackHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 0; background: #f6f7f9; color: #111827; }
      main { max-width: 520px; margin: 10vh auto; background: white; border-radius: 16px; padding: 32px; box-shadow: 0 10px 30px rgba(17, 24, 39, 0.08); }
      h1 { margin: 0 0 12px; font-size: 24px; }
      p { margin: 0; line-height: 1.5; color: #4b5563; }
    </style>
  </head>
  <body>
    <main>
      <h1>${title}</h1>
      <p>${message}</p>
    </main>
    <script>setTimeout(() => window.close(), 2000)</script>
  </body>
</html>`;
}

export class CallbackServer {
  private readonly server: http.Server;
  private readonly callbackPromise: Promise<CallbackPayload>;
  readonly redirectUri: string;

  private constructor(server: http.Server, redirectUri: string, callbackPromise: Promise<CallbackPayload>) {
    this.server = server;
    this.redirectUri = redirectUri;
    this.callbackPromise = callbackPromise;
  }

  static async create(timeoutMs = 5 * 60 * 1000): Promise<CallbackServer> {
    const port = await findAvailablePort();
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    let resolveCallback: ((payload: CallbackPayload) => void) | undefined;
    let rejectCallback: ((error: Error) => void) | undefined;

    const callbackPromise = new Promise<CallbackPayload>((resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    });

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", redirectUri);
      if (url.pathname !== "/callback") {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }

      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");
      const errorDescription = url.searchParams.get("error_description");

      if (error) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(callbackHtml("Notion authorization failed", errorDescription || error));
        rejectCallback?.(new Error(errorDescription || error));
        return;
      }

      if (!code || !state) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(callbackHtml("Notion authorization failed", "Missing OAuth callback parameters."));
        rejectCallback?.(new Error("missing authorization code or state"));
        return;
      }

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(callbackHtml("Notion authorization complete", "You can close this tab and return to nexus."));
      resolveCallback?.({ code, state });
    });

    server.listen(port, "127.0.0.1");
    const timeout = setTimeout(() => {
      rejectCallback?.(new Error(`OAuth callback timed out after ${timeoutMs / 1000} seconds`));
      server.close();
    }, timeoutMs);
    timeout.unref();

    server.once("close", () => clearTimeout(timeout));

    return new CallbackServer(server, redirectUri, callbackPromise);
  }

  async waitForCode(expectedState: string): Promise<string> {
    try {
      const payload = await this.callbackPromise;
      if (payload.state !== expectedState) {
        throw new Error("OAuth state mismatch");
      }
      return payload.code;
    } finally {
      this.close();
    }
  }

  close(): void {
    if (this.server.listening) {
      this.server.close();
    }
  }
}

function openSystemBrowser(url: URL): void {
  const href = url.toString();

  if (process.platform === "darwin") {
    const child = spawn("open", [href], { detached: true, stdio: "ignore" });
    child.unref();
    return;
  }

  if (process.platform === "win32") {
    const child = spawn("cmd", ["/c", "start", "", href], { detached: true, stdio: "ignore" });
    child.unref();
    return;
  }

  const child = spawn("xdg-open", [href], { detached: true, stdio: "ignore" });
  child.unref();
}

export class SecureNotionOAuthProvider implements OAuthClientProvider {
  private tokensValue: OAuthTokens | undefined;
  private clientInformationValue: OAuthClientInformation | undefined;
  private codeVerifierValue: string | undefined;
  private readonly expectedStateToken = randomUUID();
  private redirectedAuthUrl?: URL;

  constructor(
    readonly profile: string,
    private readonly redirectUriValue: string,
    private readonly interactive: boolean,
    private readonly persistState: (state: StoredOAuthState) => Promise<void>,
    initialState?: StoredOAuthState
  ) {
    this.tokensValue = initialState?.tokens;
    this.clientInformationValue = initialState?.clientInformation;
    this.codeVerifierValue = initialState?.codeVerifier;
  }

  static async loadStoredState(profile: string): Promise<StoredOAuthState | undefined> {
    return keychainReadJson<StoredOAuthState>(NOTION_KEYCHAIN_SERVICE, profile);
  }

  static async clearStoredState(profile: string): Promise<boolean> {
    return keychainDelete(NOTION_KEYCHAIN_SERVICE, profile);
  }

  static async saveStoredState(profile: string, state: StoredOAuthState): Promise<void> {
    await keychainWriteJson(NOTION_KEYCHAIN_SERVICE, profile, state);
    saveLastAuthAt(profile, new Date().toISOString());
  }

  get redirectUrl(): string {
    return this.redirectUriValue;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "nexus notion",
      redirect_uris: [this.redirectUriValue]
    };
  }

  clientInformation(): OAuthClientInformation | undefined {
    return this.clientInformationValue;
  }

  saveClientInformation(clientInformation: OAuthClientInformationFull): Promise<void> {
    this.clientInformationValue = clientInformation;
    return this.persist();
  }

  tokens(): OAuthTokens | undefined {
    return this.tokensValue;
  }

  saveTokens(tokens: OAuthTokens): Promise<void> {
    this.tokensValue = tokens;
    return this.persist();
  }

  saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.codeVerifierValue = codeVerifier;
    return this.persist();
  }

  codeVerifier(): string {
    if (!this.codeVerifierValue) {
      throw new Error("OAuth code verifier is missing");
    }
    return this.codeVerifierValue;
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    const url = new URL(authorizationUrl.toString());
    url.searchParams.set("state", this.expectedStateToken);
    this.redirectedAuthUrl = url;

    if (!this.interactive) {
      return;
    }

    openSystemBrowser(url);
  }

  expectedState(): string {
    return this.expectedStateToken;
  }

  authorizationUrl(): URL | undefined {
    return this.redirectedAuthUrl;
  }

  private async persist(): Promise<void> {
    const state: StoredOAuthState = {};
    if (this.tokensValue) {
      state.tokens = this.tokensValue;
    }
    if (this.clientInformationValue) {
      state.clientInformation = this.clientInformationValue;
    }
    if (this.codeVerifierValue) {
      state.codeVerifier = this.codeVerifierValue;
    }
    await this.persistState(state);
  }
}

export function savePendingNotionLogin(profile: string, pendingLogin: PendingNotionLogin | undefined): void {
  savePendingLogin(profile, pendingLogin);
}

export function loadPendingNotionLogin(profile: string): PendingNotionLogin | undefined {
  return loadPendingLogin(profile);
}

export async function clearStoredNotionAuth(profile: string): Promise<boolean> {
  return SecureNotionOAuthProvider.clearStoredState(profile);
}

export async function notionAuthStatus(profile: string): Promise<{
  profile: string;
  mcpUrl: string;
  keychainService: string;
  hasStoredState: boolean;
  lastAuthAt?: string;
  pendingLogin?: PendingNotionLogin;
}> {
  const state = await SecureNotionOAuthProvider.loadStoredState(profile);
  const lastAuthAt = loadLastAuthAt(profile);
  const pendingLogin = loadPendingNotionLogin(profile);
  const status = {
    profile,
    mcpUrl: NOTION_MCP_URL,
    keychainService: NOTION_KEYCHAIN_SERVICE,
    hasStoredState: Boolean(state?.tokens)
  };
  if (lastAuthAt && pendingLogin) {
    return { ...status, lastAuthAt, pendingLogin };
  }
  if (lastAuthAt) {
    return { ...status, lastAuthAt };
  }
  if (pendingLogin) {
    return { ...status, pendingLogin };
  }
  return status;
}
