import {
  callRevenueCatTool,
  listRevenueCatTools,
  resolveRevenueCatAuthStatus,
  resolveRevenueCatTool,
  searchRevenueCatTools
} from "./client.js";
import { resolveRevenueCatConfig } from "./config.js";

export type RevenueCatParsedCommand =
  | { kind: "status" }
  | { kind: "list-tools" }
  | { kind: "find-tools"; query: string }
  | { kind: "describe-tool"; toolName: string }
  | { kind: "call"; toolName: string; input: Record<string, unknown> };

type RevenueCatGlobalOptions = {
  apiKeyEnv?: string;
  mcpUrl?: string;
  full?: boolean;
  pretty?: boolean;
  commandArgs: string[];
};

function revenueCatUsage(): string {
  return `Usage:
  nexus revenuecat [--api-key-env <name>] [--mcp-url <url>] [--full] [--pretty] status
  nexus revenuecat [--api-key-env <name>] [--mcp-url <url>] [--full] [--pretty] list-tools
  nexus revenuecat [--api-key-env <name>] [--mcp-url <url>] [--full] [--pretty] find-tools --query <text>
  nexus revenuecat [--api-key-env <name>] [--mcp-url <url>] [--full] [--pretty] describe-tool <tool-name-or-query>
  nexus revenuecat [--api-key-env <name>] [--mcp-url <url>] [--full] [--pretty] call <tool-name> [--input-json <json>]
`;
}

function requireFlagValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseInputJson(value: string): Record<string, unknown> {
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--input-json must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function parseRevenueCatCommandArgs(args: string[]): RevenueCatParsedCommand {
  const command = args[0];

  if (!command || command === "--help" || command === "-h" || command === "help") {
    throw new Error(revenueCatUsage());
  }

  if (command === "status") {
    return { kind: "status" };
  }

  if (command === "list-tools") {
    return { kind: "list-tools" };
  }

  if (command === "find-tools") {
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--query") {
        return { kind: "find-tools", query: requireFlagValue(args, i, "--query") };
      }
    }
    throw new Error("find-tools requires --query <text>");
  }

  if (command === "describe-tool") {
    const toolName = args[1];
    if (!toolName) {
      throw new Error("describe-tool requires <tool-name-or-query>");
    }
    return { kind: "describe-tool", toolName };
  }

  if (command === "call") {
    const toolName = args[1];
    if (!toolName) {
      throw new Error("call requires <tool-name>");
    }

    let input: Record<string, unknown> = {};
    for (let i = 2; i < args.length; i += 1) {
      if (args[i] === "--input-json") {
        input = parseInputJson(requireFlagValue(args, i, "--input-json"));
        i += 1;
      }
    }
    return { kind: "call", toolName, input };
  }

  throw new Error(`unknown revenuecat command: ${command}\n\n${revenueCatUsage()}`);
}

export function parseRevenueCatGlobalOptions(args: string[]): RevenueCatGlobalOptions {
  let apiKeyEnv: string | undefined;
  let mcpUrl: string | undefined;
  let full = false;
  let pretty = false;
  const commandArgs: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token) {
      continue;
    }
    if (token === "--api-key-env") {
      apiKeyEnv = requireFlagValue(args, index, "--api-key-env");
      index += 1;
      continue;
    }
    if (token === "--mcp-url") {
      mcpUrl = requireFlagValue(args, index, "--mcp-url");
      index += 1;
      continue;
    }
    if (token === "--full") {
      full = true;
      continue;
    }
    if (token === "--pretty") {
      pretty = true;
      continue;
    }
    commandArgs.push(token);
  }

  const result: RevenueCatGlobalOptions = { commandArgs };
  if (apiKeyEnv) {
    result.apiKeyEnv = apiKeyEnv;
  }
  if (mcpUrl) {
    result.mcpUrl = mcpUrl;
  }
  if (full) {
    result.full = true;
  }
  if (pretty) {
    result.pretty = true;
  }
  return result;
}

function clipText(value: string, max = 320): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function compactMcpValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return clipText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => compactMcpValue(item, depth + 1));
    return items.length === value.length ? items : { count: value.length, items, truncated: true };
  }
  const entries = Object.entries(value);
  const compact: Record<string, unknown> = {};
  for (const [key, item] of entries.slice(0, 30)) {
    compact[key] = compactMcpValue(item, depth + 1);
  }
  if (entries.length > 30) compact.truncatedKeys = entries.length - 30;
  return compact;
}

function printJson(value: unknown, output: { full?: boolean; pretty?: boolean }, compactValue = value): void {
  process.stdout.write(`${JSON.stringify(output.full ? value : compactValue, null, output.pretty ? 2 : 0)}\n`);
}

function resolveRevenueCatStartDir(): string {
  const callerCwd = process.env.NEXUS_CALLER_CWD?.trim();
  return callerCwd || process.cwd();
}

async function run(
  parsed: RevenueCatParsedCommand,
  options: {
    apiKeyEnv?: string;
    mcpUrl?: string;
    startDir: string;
    full?: boolean;
    pretty?: boolean;
  }
): Promise<void> {
  const configInput: {
    explicitApiKeyEnv?: string;
    explicitMcpUrl?: string;
    startDir: string;
  } = { startDir: options.startDir };
  if (options.apiKeyEnv) {
    configInput.explicitApiKeyEnv = options.apiKeyEnv;
  }
  if (options.mcpUrl) {
    configInput.explicitMcpUrl = options.mcpUrl;
  }
  const config = resolveRevenueCatConfig(configInput);

  switch (parsed.kind) {
    case "status": {
      const authStatus = resolveRevenueCatAuthStatus(config);
      printJson({
        ok: true,
        mcpUrl: config.mcpUrl,
        apiKeyEnv: config.apiKeyEnv,
        apiKeyPresent: authStatus.apiKeyPresent,
        authSource: authStatus.authSource,
        repoDefaults: config.repoConfig
      }, options);
      return;
    }
    case "list-tools":
      {
        const tools = await listRevenueCatTools(config);
        printJson(tools, options, compactMcpValue(tools));
      }
      return;
    case "find-tools": {
      const tools = await listRevenueCatTools(config);
      const matches = searchRevenueCatTools(tools, parsed.query);
      printJson(matches, options, compactMcpValue(matches));
      return;
    }
    case "describe-tool": {
      const tools = await listRevenueCatTools(config);
      const tool = resolveRevenueCatTool(tools, parsed.toolName);
      printJson(tool, options, compactMcpValue(tool));
      return;
    }
    case "call":
      {
        const result = await callRevenueCatTool(config, parsed.toolName, parsed.input);
        printJson(result, options, compactMcpValue(result));
      }
      return;
  }
}

async function main(): Promise<void> {
  try {
    const globalOptions = parseRevenueCatGlobalOptions(process.argv.slice(2));
    const parsed = parseRevenueCatCommandArgs(globalOptions.commandArgs);
    await run(parsed, {
      ...globalOptions,
      startDir: resolveRevenueCatStartDir()
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = message.startsWith("Usage:") ? 0 : 1;
  }
}

void main();
