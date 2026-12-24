import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { BackendKind } from "../backends/contract.js";

export const MCP_GATEWAY_TOKEN_ENV = "NEXUS_MCP_GATEWAY_TOKEN";
export const MCP_GATEWAY_PATH_PREFIX = "/mcp/up/";

const gatewayConfigSchema = z
  .object({
    version: z.literal(2),
    port: z.number().int().min(1).max(65535),
    token: z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

export type McpGatewayConfig = z.infer<typeof gatewayConfigSchema>;

export function mcpGatewayBackendToken(config: McpGatewayConfig, backend: BackendKind): string {
  return createHmac("sha256", config.token).update("nexus-mcp-gateway:" + backend).digest("base64url");
}

export function mcpGatewayConfigPath(nexusHome: string): string {
  return path.join(nexusHome, "runtime", "mcp-gateway.json");
}

export function mcpGatewayUpstreamUrl(port: number, connectionId: string): string {
  return `http://127.0.0.1:${port}${MCP_GATEWAY_PATH_PREFIX}${encodeURIComponent(connectionId)}`;
}

export function readMcpGatewayConfig(nexusHome: string): McpGatewayConfig | undefined {
  try {
    const file = mcpGatewayConfigPath(nexusHome);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > 4096) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    const result = gatewayConfigSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export function ensureMcpGatewayConfig(nexusHome: string, port: number): McpGatewayConfig {
  const existing = readMcpGatewayConfig(nexusHome);
  if (existing && existing.port === port) {
    return existing;
  }
  const next: McpGatewayConfig = gatewayConfigSchema.parse({
    version: 2,
    port,
    token: existing?.token ?? randomBytes(32).toString("base64url"),
  });
  const file = mcpGatewayConfigPath(nexusHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return next;
}
