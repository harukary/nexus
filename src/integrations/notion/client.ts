import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { NOTION_MCP_URL } from "./config.js";
import { normalizeCallToolResult } from "../mcp-tool-result.js";
import {
  CallbackServer,
  SecureNotionOAuthProvider,
  clearStoredNotionAuth,
  loadPendingNotionLogin,
  savePendingNotionLogin
} from "./oauth.js";

export interface NotionConnection {
  client: Client;
  close: () => Promise<void>;
}

export interface ToolDescriptor {
  name: string;
  description?: string;
}

async function createProviderBundle(profile: string, interactive: boolean): Promise<{
  callbackServer: CallbackServer;
  provider: SecureNotionOAuthProvider;
}> {
  const callbackServer = await CallbackServer.create();
  const provider = new SecureNotionOAuthProvider(
    profile,
    callbackServer.redirectUri,
    interactive,
    (state) => SecureNotionOAuthProvider.saveStoredState(profile, state),
    await SecureNotionOAuthProvider.loadStoredState(profile)
  );
  return { callbackServer, provider };
}

async function createClientAndTransport(provider: SecureNotionOAuthProvider): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const client = new Client(
    {
      name: "nexus-notion",
      version: "0.1.0"
    },
    { capabilities: {} }
  );
  const transport = new StreamableHTTPClientTransport(new URL(NOTION_MCP_URL), {
    authProvider: provider
  });
  return { client, transport };
}

async function connectWithProvider(profile: string, interactive: boolean): Promise<NotionConnection> {
  const { callbackServer, provider } = await createProviderBundle(profile, interactive);

  const connectOnce = async (): Promise<NotionConnection> => {
    const { client, transport } = await createClientAndTransport(provider);

    try {
      await client.connect(transport as Parameters<Client["connect"]>[0]);
      return {
        client,
        close: async () => {
          callbackServer.close();
          await client.close();
        }
      };
    } catch (error) {
      await client.close().catch(() => undefined);
      if (!(error instanceof UnauthorizedError)) {
        callbackServer.close();
        throw error;
      }

      const authUrl = provider.authorizationUrl()?.toString();
      if (!interactive) {
        callbackServer.close();
        throw new Error(authUrl ? `authentication required for profile \`${profile}\`; run \`nexus notion login start --profile ${profile}\`` : "authentication required");
      }

      const code = await callbackServer.waitForCode(provider.expectedState());
      await transport.finishAuth(code);
      await client.close().catch(() => undefined);
      return connectOnce();
    }
  };

  return connectOnce();
}

export async function loginToNotion(profile: string): Promise<{ status: "ok" }> {
  const connection = await connectWithProvider(profile, true);
  await connection.close();
  savePendingNotionLogin(profile, undefined);
  return { status: "ok" };
}

export async function startManualNotionLogin(profile: string): Promise<{
  authorizationUrl: string;
  redirectUri: string;
  expectedState: string;
}> {
  await clearStoredNotionAuth(profile);
  savePendingNotionLogin(profile, undefined);

  const { callbackServer, provider } = await createProviderBundle(profile, false);
  const { client, transport } = await createClientAndTransport(provider);

  try {
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    throw new Error("Notion did not require authentication");
  } catch (error) {
    await client.close().catch(() => undefined);
    callbackServer.close();

    if (!(error instanceof UnauthorizedError)) {
      throw error;
    }

    const authorizationUrl = provider.authorizationUrl()?.toString();
    if (!authorizationUrl) {
      throw new Error("failed to generate Notion authorization URL");
    }

    savePendingNotionLogin(profile, {
      authorizationUrl,
      redirectUri: provider.redirectUrl,
      expectedState: provider.expectedState(),
      startedAt: new Date().toISOString()
    });

    return {
      authorizationUrl,
      redirectUri: provider.redirectUrl,
      expectedState: provider.expectedState()
    };
  }
}

function parseFinishInput(input: {
  callbackUrl?: string;
  code?: string;
  state?: string;
}): { code: string; state?: string } {
  if (input.callbackUrl) {
    const callbackUrl = new URL(input.callbackUrl);
    const code = callbackUrl.searchParams.get("code");
    const state = callbackUrl.searchParams.get("state") ?? undefined;
    if (!code) {
      throw new Error("callback URL does not include code");
    }
    if (state) {
      return { code, state };
    }
    return { code };
  }

  if (!input.code) {
    throw new Error("finish requires --callback-url or --code");
  }

  if (input.state) {
    return { code: input.code, state: input.state };
  }
  return { code: input.code };
}

export async function finishManualNotionLogin(input: {
  profile: string;
  callbackUrl?: string;
  code?: string;
  state?: string;
}): Promise<{ ok: true }> {
  const pendingLogin = loadPendingNotionLogin(input.profile);
  if (!pendingLogin) {
    throw new Error(`no pending Notion login for profile \`${input.profile}\`; run \`nexus notion login start --profile ${input.profile}\` first`);
  }

  const parsed = parseFinishInput(input);
  if (parsed.state && parsed.state !== pendingLogin.expectedState) {
    throw new Error("OAuth state mismatch");
  }

  const provider = new SecureNotionOAuthProvider(
    input.profile,
    pendingLogin.redirectUri,
    false,
    (state) => SecureNotionOAuthProvider.saveStoredState(input.profile, state),
    await SecureNotionOAuthProvider.loadStoredState(input.profile)
  );
  const { client, transport } = await createClientAndTransport(provider);

  try {
    await transport.finishAuth(parsed.code);
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    savePendingNotionLogin(input.profile, undefined);
    return { ok: true };
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function listNotionTools(profile: string): Promise<ToolDescriptor[]> {
  const connection = await connectWithProvider(profile, false);
  try {
    const result = await connection.client.request(
      { method: "tools/list", params: {} },
      ListToolsResultSchema
    );
    return result.tools.map((tool) => {
      if (tool.description) {
        return { name: tool.name, description: tool.description };
      }
      return { name: tool.name };
    });
  } finally {
    await connection.close();
  }
}

export async function callNotionTool(
  profile: string,
  name: string,
  input: Record<string, unknown> = {}
): Promise<unknown> {
  const connection = await connectWithProvider(profile, false);
  try {
    const result = await connection.client.request(
      {
        method: "tools/call",
        params: {
          name,
          arguments: input
        }
      },
      CallToolResultSchema
    );
    return normalizeCallToolResult(result);
  } finally {
    await connection.close();
  }
}

export async function resolveToolName(profile: string, preferredNames: string[]): Promise<string> {
  const tools = await listNotionTools(profile);
  for (const preferredName of preferredNames) {
    if (tools.some((tool) => tool.name === preferredName)) {
      return preferredName;
    }
  }

  throw new Error(`none of the candidate tools are available: ${preferredNames.join(", ")}`);
}

export { normalizeCallToolResult } from "../mcp-tool-result.js";
