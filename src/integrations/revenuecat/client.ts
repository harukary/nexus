import { createSecretResolver, loadSecretSettings } from "../../config/secret-resolver.mjs";
import { resolveRuntimeEnv } from "../../config/runtime-env.js";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { normalizeCallToolResult } from "../mcp-tool-result.js";
import {
  DEFAULT_REVENUECAT_OAUTH_TOKEN_URL,
  REVENUECAT_SHARED_BITWARDEN_KEY,
  resolveSharedRevenueCatOAuthPath
} from "./config.js";

export interface RevenueCatConnectionOptions {
  apiKeyEnv: string;
  mcpUrl: string;
  sharedOAuthPath?: string;
}

export interface RevenueCatSharedOAuthRecord {
  client_id: string;
  redirect_uri?: string;
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  obtained_at?: string;
  scope?: string;
}

export interface RevenueCatConnection {
  client: Client;
  close: () => Promise<void>;
}

export interface RevenueCatToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

function readSharedOAuthFile(oauthPath: string): RevenueCatSharedOAuthRecord | null {
  try {
    if (!fs.existsSync(oauthPath)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(oauthPath, "utf8")) as Partial<RevenueCatSharedOAuthRecord>;
    if (!parsed || typeof parsed.access_token !== "string" || !parsed.access_token.trim()) {
      return null;
    }
    return {
      client_id: typeof parsed.client_id === "string" && parsed.client_id.trim()
        ? parsed.client_id.trim()
        : "TUNQIENMSSBQcm94eQ==",
      ...(typeof parsed.redirect_uri === "string" ? { redirect_uri: parsed.redirect_uri } : {}),
      access_token: parsed.access_token.trim(),
      ...(typeof parsed.refresh_token === "string" ? { refresh_token: parsed.refresh_token.trim() } : {}),
      ...(typeof parsed.expires_in === "number" ? { expires_in: parsed.expires_in } : {}),
      ...(typeof parsed.obtained_at === "string" ? { obtained_at: parsed.obtained_at } : {}),
      ...(typeof parsed.scope === "string" ? { scope: parsed.scope } : {})
    };
  } catch {
    return null;
  }
}

function writeSharedOAuthFile(oauthPath: string, record: RevenueCatSharedOAuthRecord): void {
  const dir = path.dirname(oauthPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${oauthPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, oauthPath);
}

function tryMaterializeSharedOAuthFromBitwarden(oauthPath: string): RevenueCatSharedOAuthRecord | null {
  try {
    const { envRaw } = resolveRuntimeEnv();
    if (loadSecretSettings(envRaw).provider !== "bitwarden") return null;
    const value = createSecretResolver(envRaw).resolve(REVENUECAT_SHARED_BITWARDEN_KEY);
    if (!value) return null;
    const parsed = JSON.parse(value) as RevenueCatSharedOAuthRecord;
    if (!parsed?.access_token) {
      return null;
    }
    writeSharedOAuthFile(oauthPath, parsed);
    return readSharedOAuthFile(oauthPath);
  } catch {
    return null;
  }
}

function isOAuthExpiringSoon(record: RevenueCatSharedOAuthRecord): boolean {
  if (!record.obtained_at || !record.expires_in) {
    return false;
  }
  const obtainedMs = Date.parse(record.obtained_at);
  if (!Number.isFinite(obtainedMs)) {
    return false;
  }
  const expiresAtMs = obtainedMs + record.expires_in * 1000;
  return Date.now() + 5 * 60 * 1000 >= expiresAtMs;
}

async function refreshSharedOAuthToken(
  oauthPath: string,
  record: RevenueCatSharedOAuthRecord
): Promise<RevenueCatSharedOAuthRecord> {
  if (!record.refresh_token) {
    return record;
  }
  const res = await fetch(DEFAULT_REVENUECAT_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: record.client_id || "TUNQIENMSSBQcm94eQ==",
      refresh_token: record.refresh_token
    })
  });
  if (!res.ok) {
    return record;
  }
  const payload = (await res.json()) as Partial<RevenueCatSharedOAuthRecord>;
  if (!payload || typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    return record;
  }
  const updated: RevenueCatSharedOAuthRecord = {
    ...record,
    access_token: payload.access_token.trim(),
    refresh_token:
      typeof payload.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : record.refresh_token,
    ...(typeof payload.expires_in === "number" ? { expires_in: payload.expires_in } : {}),
    ...(typeof payload.scope === "string" ? { scope: payload.scope } : {}),
    obtained_at: new Date().toISOString()
  };
  writeSharedOAuthFile(oauthPath, updated);
  return updated;
}

export function resolveRevenueCatAuthStatus(options: {
  apiKeyEnv: string;
  sharedOAuthPath?: string;
}): { apiKeyPresent: boolean; authSource: "env" | "shared_oauth" | "missing" } {
  if (process.env[options.apiKeyEnv]?.trim()) {
    return { apiKeyPresent: true, authSource: "env" };
  }
  const oauthPath = options.sharedOAuthPath || resolveSharedRevenueCatOAuthPath();
  const record = readSharedOAuthFile(oauthPath) ?? tryMaterializeSharedOAuthFromBitwarden(oauthPath);
  if (record?.access_token) {
    return { apiKeyPresent: true, authSource: "shared_oauth" };
  }
  return { apiKeyPresent: false, authSource: "missing" };
}

async function resolveApiKey(options: RevenueCatConnectionOptions): Promise<string> {
  const envToken = process.env[options.apiKeyEnv]?.trim();
  if (envToken) {
    return envToken;
  }
  const oauthPath = options.sharedOAuthPath || resolveSharedRevenueCatOAuthPath();
  let record = readSharedOAuthFile(oauthPath) ?? tryMaterializeSharedOAuthFromBitwarden(oauthPath);
  if (record) {
    if (isOAuthExpiringSoon(record)) {
      record = await refreshSharedOAuthToken(oauthPath, record);
    }
    return record.access_token;
  }
  throw new Error(`missing RevenueCat API key; set \`${options.apiKeyEnv}\` or configure shared OAuth at \`${oauthPath}\``);
}

async function connectRevenueCat(
  options: RevenueCatConnectionOptions
): Promise<RevenueCatConnection> {
  const token = await resolveApiKey(options);
  const client = new Client(
    {
      name: "nexus-revenuecat",
      version: "0.1.0"
    },
    { capabilities: {} }
  );
  const transport = new StreamableHTTPClientTransport(new URL(options.mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  });

  try {
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    return {
      client,
      close: async () => {
        await client.close();
      }
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export async function listRevenueCatTools(
  options: RevenueCatConnectionOptions
): Promise<RevenueCatToolDescriptor[]> {
  const connection = await connectRevenueCat(options);
  try {
    const result = await connection.client.request(
      { method: "tools/list", params: {} },
      ListToolsResultSchema
    );
    return result.tools.map((tool) => {
      const descriptor: RevenueCatToolDescriptor = {
        name: tool.name
      };
      if (tool.description !== undefined) {
        descriptor.description = tool.description;
      }
      if (tool.inputSchema !== undefined) {
        descriptor.inputSchema = tool.inputSchema;
      }
      return descriptor;
    });
  } finally {
    await connection.close();
  }
}

export async function callRevenueCatTool(
  options: RevenueCatConnectionOptions,
  name: string,
  input: Record<string, unknown> = {}
): Promise<unknown> {
  const connection = await connectRevenueCat(options);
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

function normalizeSearchTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function searchRevenueCatTools(
  tools: RevenueCatToolDescriptor[],
  query: string
): RevenueCatToolDescriptor[] {
  const tokens = normalizeSearchTokens(query);
  if (tokens.length === 0) {
    return tools;
  }

  return tools.filter((tool) => {
    const haystack = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function resolveRevenueCatTool(
  tools: RevenueCatToolDescriptor[],
  identifier: string
): RevenueCatToolDescriptor {
  const exactMatch = tools.find((tool) => tool.name === identifier);
  if (exactMatch) {
    return exactMatch;
  }

  const caseInsensitiveExactMatch = tools.find(
    (tool) => tool.name.toLowerCase() === identifier.toLowerCase()
  );
  if (caseInsensitiveExactMatch) {
    return caseInsensitiveExactMatch;
  }

  const matches = searchRevenueCatTools(tools, identifier);
  if (matches.length === 1) {
    return matches[0]!;
  }
  if (matches.length > 1) {
    throw new Error(
      `tool query is ambiguous: ${identifier} -> ${matches.map((tool) => tool.name).join(", ")}`
    );
  }

  throw new Error(`tool not found: ${identifier}`);
}

export { normalizeCallToolResult } from "../mcp-tool-result.js";
