import {
  callNotionTool,
  finishManualNotionLogin,
  listNotionTools,
  loginToNotion,
  resolveToolName,
  startManualNotionLogin
} from "./client.js";
import { resolveNotionProfile } from "./config.js";
import { notionAuthStatus, clearStoredNotionAuth } from "./oauth.js";

export type NotionParsedCommand =
  | { kind: "login" }
  | { kind: "login-start" }
  | { kind: "login-finish"; callbackUrl?: string; code?: string; state?: string }
  | { kind: "status" }
  | { kind: "logout" }
  | { kind: "list-tools" }
  | { kind: "search"; query: string }
  | { kind: "get-page"; pageId: string }
  | { kind: "call"; toolName: string; input: Record<string, unknown> };

function notionUsage(): string {
  return `Usage:
  nexus notion [--profile <name>] [--full] [--pretty] login
  nexus notion [--profile <name>] [--full] [--pretty] login start
  nexus notion [--profile <name>] [--full] [--pretty] login finish --callback-url <url>
  nexus notion [--profile <name>] [--full] [--pretty] login finish --code <code> [--state <state>]
  nexus notion [--profile <name>] [--full] [--pretty] status
  nexus notion [--profile <name>] [--full] [--pretty] logout
  nexus notion [--profile <name>] [--full] [--pretty] list-tools
  nexus notion [--profile <name>] [--full] [--pretty] search --query <text>
  nexus notion [--profile <name>] [--full] [--pretty] get-page --page-id <id>
  nexus notion [--profile <name>] [--full] [--pretty] call <tool-name> [--input-json <json>]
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

export function parseNotionCommandArgs(args: string[]): NotionParsedCommand {
  const command = args[0];

  if (!command || command === "--help" || command === "-h" || command === "help") {
    throw new Error(notionUsage());
  }

  if (command === "login") {
    if (args[1] === "start") {
      return { kind: "login-start" };
    }
    if (args[1] === "finish") {
      let callbackUrl: string | undefined;
      let code: string | undefined;
      let state: string | undefined;
      for (let i = 2; i < args.length; i += 1) {
        if (args[i] === "--callback-url") {
          callbackUrl = requireFlagValue(args, i, "--callback-url");
          i += 1;
          continue;
        }
        if (args[i] === "--code") {
          code = requireFlagValue(args, i, "--code");
          i += 1;
          continue;
        }
        if (args[i] === "--state") {
          state = requireFlagValue(args, i, "--state");
          i += 1;
        }
      }
      const parsed: NotionParsedCommand = { kind: "login-finish" };
      if (callbackUrl) {
        parsed.callbackUrl = callbackUrl;
      }
      if (code) {
        parsed.code = code;
      }
      if (state) {
        parsed.state = state;
      }
      return parsed;
    }
    return { kind: "login" };
  }
  if (command === "status") {
    return { kind: "status" };
  }
  if (command === "logout") {
    return { kind: "logout" };
  }
  if (command === "list-tools") {
    return { kind: "list-tools" };
  }

  if (command === "search") {
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--query") {
        return { kind: "search", query: requireFlagValue(args, i, "--query") };
      }
    }
    throw new Error("search requires --query <text>");
  }

  if (command === "get-page") {
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--page-id") {
        return { kind: "get-page", pageId: requireFlagValue(args, i, "--page-id") };
      }
    }
    throw new Error("get-page requires --page-id <id>");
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

  throw new Error(`unknown notion command: ${command}\n\n${notionUsage()}`);
}

export function parseNotionGlobalOptions(args: string[]): {
  profile?: string;
  full?: boolean;
  pretty?: boolean;
  commandArgs: string[];
} {
  let profile: string | undefined;
  let full = false;
  let pretty = false;
  const commandArgs: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token) {
      continue;
    }
    if (token === "--profile") {
      profile = requireFlagValue(args, index, "--profile");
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

  const result: { profile?: string; full?: boolean; pretty?: boolean; commandArgs: string[] } = { commandArgs };
  if (profile) result.profile = profile;
  if (full) result.full = true;
  if (pretty) result.pretty = true;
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
  const compact = {} as Record<string, unknown>;
  for (const [key, item] of entries.slice(0, 30)) {
    compact[key] = compactMcpValue(item, depth + 1);
  }
  if (entries.length > 30) compact.truncatedKeys = entries.length - 30;
  return compact;
}

type NotionOutputOptions = { full?: boolean; pretty?: boolean };

function resolveNotionOutputOptions(input: { full?: boolean; pretty?: boolean }): NotionOutputOptions {
  const output: NotionOutputOptions = {};
  if (input.full === true) output.full = true;
  if (input.pretty === true) output.pretty = true;
  return output;
}

function printJson(value: unknown, options: NotionOutputOptions = {}, compactValue = value): void {
  const output = options.full ? value : compactValue;
  process.stdout.write(`${JSON.stringify(output, null, options.pretty ? 2 : 0)}\n`);
}

function resolveNotionStartDir(): string {
  const callerCwd = process.env.NEXUS_CALLER_CWD?.trim();
  return callerCwd || process.cwd();
}

async function run(parsed: NotionParsedCommand, profile: string, output: NotionOutputOptions): Promise<void> {
  switch (parsed.kind) {
    case "login":
      await loginToNotion(profile);
      printJson({ ok: true, authenticated: true, profile }, output);
      return;
    case "login-start":
      printJson(await startManualNotionLogin(profile), output);
      return;
    case "login-finish":
      printJson(await finishManualNotionLogin({ ...parsed, profile }), output);
      return;
    case "status":
      printJson(await notionAuthStatus(profile), output);
      return;
    case "logout":
      printJson({ ok: true, cleared: await clearStoredNotionAuth(profile), profile }, output);
      return;
    case "list-tools":
      {
        const tools = await listNotionTools(profile);
        printJson(tools, output, compactMcpValue(tools));
      }
      return;
    case "search": {
      const toolName = await resolveToolName(profile, ["notion-search", "search"]);
      const result = await callNotionTool(profile, toolName, { query: parsed.query });
      printJson(result, output, compactMcpValue(result));
      return;
    }
    case "get-page": {
      const toolName = await resolveToolName(profile, ["notion-fetch", "fetch"]);
      const result = await callNotionTool(profile, toolName, { id: parsed.pageId });
      printJson(result, output, compactMcpValue(result));
      return;
    }
    case "call":
      {
        const result = await callNotionTool(profile, parsed.toolName, parsed.input);
        printJson(result, output, compactMcpValue(result));
      }
      return;
  }
}

async function main(): Promise<void> {
  try {
    const globalOptions = parseNotionGlobalOptions(process.argv.slice(2));
    const parsed = parseNotionCommandArgs(globalOptions.commandArgs);
    const profile = resolveNotionProfile(globalOptions.profile, resolveNotionStartDir());
    await run(parsed, profile, resolveNotionOutputOptions(globalOptions));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = message.startsWith("Usage:") ? 0 : 1;
  }
}

void main();
