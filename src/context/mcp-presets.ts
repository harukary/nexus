import {
  MCP_BACKENDS,
  newMcpConnectionId,
  readSharedMcpRegistry,
  sharedMcpRevision,
  SharedMcpWriteError,
  writeSharedMcpRegistry,
  type SharedMcpRegistry,
  type McpBackend,
} from "./shared-mcp.js";

// Reviewed official HTTPS endpoints available for MCP setup.
export const NATIVE_MCP_LOGIN_BACKENDS = ["codex", "claude", "opencode"] as const;
export type NativeMcpLoginBackend = typeof NATIVE_MCP_LOGIN_BACKENDS[number];

export interface McpServicePreset {
  id: string;
  label: string;
  endpoint: string;
  /** True when the provider lacks RFC 7591 Dynamic Client Registration (e.g. Google). */
  requiresClientConfig?: boolean;
  defaultScopes?: readonly string[];
}

export const MCP_NATIVE_PRESETS: readonly McpServicePreset[] = [
  { id: "stripe", label: "Stripe", endpoint: "https://mcp.stripe.com" },
  { id: "cloudflare", label: "Cloudflare", endpoint: "https://mcp.cloudflare.com/mcp" },
  { id: "neon", label: "Neon", endpoint: "https://mcp.neon.tech/mcp" },
  { id: "revenuecat", label: "RevenueCat", endpoint: "https://mcp.revenuecat.ai/mcp" },
  { id: "resend", label: "Resend", endpoint: "https://mcp.resend.com/mcp" },
] as const;

type CheckActivation = (before: SharedMcpRegistry, after: SharedMcpRegistry) => void;

export function addPresetOAuthConnection(
  userRoot: string,
  input: {
    preset: string;
    label: string;
    backends: McpBackend[];
    expectedRevision: string;
    clientId?: string;
    clientSecretEnv?: string;
    scopes?: string[];
  },
  checkActivation?: CheckActivation,
): string[] {
  const preset = MCP_NATIVE_PRESETS.find((p) => p.id === input.preset);
  if (!preset) throw new Error("mcp_preset_not_found");
  const eligible = [...new Set(input.backends)].filter((b) => MCP_BACKENDS.includes(b));
  if (!eligible.length) throw new Error("mcp_backend_required");

  const registry = readSharedMcpRegistry(userRoot);
  const currentRevision = sharedMcpRevision(registry);
  if (currentRevision !== input.expectedRevision) {
    throw new SharedMcpWriteError("shared_context_revision_conflict", currentRevision);
  }
  const before = checkActivation ? structuredClone(registry) : undefined;
  if (!Object.hasOwn(registry.services, preset.id)) {
    registry.services[preset.id] = { label: preset.label };
  }

  const baseName = preset.id;
  const taken = (backend: McpBackend) =>
    new Set(
      Object.values(registry.connections)
        .map((c) => c.bindings[backend]?.nativeName)
        .filter((n): n is string => Boolean(n)),
    );
  // Pick a single shared nativeName free across all selected backends when possible.
  let sharedName = baseName;
  let suffix = 2;
  while (eligible.some((b) => taken(b).has(sharedName))) {
    sharedName = `${baseName}-${suffix++}`;
  }

  const scopes =
    input.scopes && input.scopes.length > 0
      ? input.scopes
      : preset.defaultScopes
        ? [...preset.defaultScopes]
        : undefined;

  const id = newMcpConnectionId();
  registry.connections[id] = {
    serviceId: preset.id,
    label: input.label,
    enabled: true,
    target: {
      kind: "http",
      url: preset.endpoint,
      auth: {
        kind: "oauth",
        ...(input.clientId?.trim() ? { clientId: input.clientId.trim() } : {}),
        ...(input.clientSecretEnv?.trim() ? { clientSecretEnv: input.clientSecretEnv.trim() } : {}),
        ...(scopes && scopes.length > 0 ? { scopes } : {}),
      },
    },
    bindings: Object.fromEntries(eligible.map((b) => [b, { nativeName: sharedName, enabled: true }])),
  };
  if (before) checkActivation?.(before, registry);
  writeSharedMcpRegistry(userRoot, registry, input.expectedRevision);
  return [id];
}

export function addPresetNativeConnections(
  userRoot: string,
  input: { preset: string; label: string; backends: McpBackend[]; expectedRevision: string },
  checkActivation?: CheckActivation,
): string[] {
  const preset = MCP_NATIVE_PRESETS.find((p) => p.id === input.preset);
  if (!preset) throw new Error("mcp_preset_not_found");
  const eligible = [...new Set(input.backends)].filter(
    (b): b is NativeMcpLoginBackend => (NATIVE_MCP_LOGIN_BACKENDS as readonly string[]).includes(b),
  );
  if (!eligible.length) throw new Error("mcp_native_backend_required");

  const registry = readSharedMcpRegistry(userRoot);
  const currentRevision = sharedMcpRevision(registry);
  if (currentRevision !== input.expectedRevision) {
    throw new SharedMcpWriteError("shared_context_revision_conflict", currentRevision);
  }
  const before = checkActivation ? structuredClone(registry) : undefined;
  if (!Object.hasOwn(registry.services, preset.id)) {
    registry.services[preset.id] = { label: preset.label };
  }

  const createdIds: string[] = [];
  for (const backend of eligible) {
    const id = newMcpConnectionId();
    const baseName = preset.id + "-" + backend;
    const taken = new Set(
      Object.values(registry.connections)
        .map((c) => c.bindings[backend]?.nativeName)
        .filter((n): n is string => Boolean(n)),
    );
    let nativeName = baseName;
    let suffix = 2;
    while (taken.has(nativeName)) {
      nativeName = `${baseName}-${suffix++}`;
    }
    registry.connections[id] = {
      serviceId: preset.id,
      label: input.label,
      enabled: true,
      target: { kind: "http", url: preset.endpoint, auth: { kind: "native" } },
      bindings: { [backend]: { nativeName, enabled: true } },
    };
    createdIds.push(id);
  }
  if (before) checkActivation?.(before, registry);
  writeSharedMcpRegistry(userRoot, registry, input.expectedRevision);
  return createdIds;
}
