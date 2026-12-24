import type { AgentConversationClient } from "../contract.js";
import type { AgentBackendPort } from "../port.js";

export type ForwardableClientMethod = keyof AgentConversationClient & keyof AgentBackendPort & string;

/**
 * Forwards methods only when the underlying client actually implements them,
 * mirroring the optional method contract of AgentBackendPort. Only names listed
 * here are exported from the adapter, even when the client grows new methods.
 */
export function forwardAgentClientMethods<const Names extends readonly ForwardableClientMethod[]>(
  client: AgentConversationClient,
  methodNames: Names
): Pick<AgentBackendPort, Names[number]> {
  const forwarded: Record<string, unknown> = {};
  for (const methodName of methodNames) {
    const original = (client as unknown as Record<string, unknown>)[methodName];
    if (typeof original !== "function") {
      continue;
    }
    forwarded[methodName] = (...args: unknown[]) =>
      (original as (...callArgs: unknown[]) => unknown).apply(client, args);
  }
  return forwarded as Pick<AgentBackendPort, Names[number]>;
}
