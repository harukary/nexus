#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { buildGatewayEnv, fail, loadNexusDotenv, parseArgs, requestJson, CliInputError } from "../lib/cli-common.mjs";

const APPROVAL_POLICIES = new Set(["untrusted", "on-failure", "on-request", "never"]);
const WEB_SEARCH_MODES = new Set(["disabled", "cached", "live"]);
const CWD_POLICIES = new Set(["restricted", "unrestricted"]);
const TARGETS = new Set(["runtime", "automation", "heartbeat", "secrets", "codex-config", "web-search-mode"]);

const SETTINGS_SCHEMA = {
  runtime: {
    endpoint: "/api/settings",
    fields: {
      model: { type: "string" },
      approvalPolicy: { type: "enum", values: [...APPROVAL_POLICIES], readOnly: true },
      webSearchMode: { type: "enum", values: [...WEB_SEARCH_MODES] },
      cwdPolicy: { type: "enum", values: [...CWD_POLICIES] }
    }
  },
  automation: {
    endpoint: "/api/automation/settings",
    fields: {
      cronEnabled: { type: "boolean" },
      cronTickSec: { type: "integer", min: 60, max: 3600 }
    }
  },
  heartbeat: {
    endpoint: "/api/heartbeat/settings",
    fields: {
      enabled: { type: "boolean" },
      intervalHour: { type: "integer", min: 1, max: 168 },
      workspaceId: { type: "string" },
      conversationId: { type: "string" },
      runOnStartup: { type: "boolean" }
    }
  },
  secrets: {
    endpoint: "/api/secrets/status",
    fields: {
      complete: { type: "boolean" },
      required: { type: "array" }
    }
  },
  "codex-config": {
    endpoint: "/api/codex/config",
    fields: {
      config: { type: "object" },
      origins: { type: "object" },
      layers: { type: "array", optional: true }
    }
  },
  "web-search-mode": {
    endpoint: "/api/codex/web-search-mode",
    fields: {
      runtime: { type: "enum", values: [...WEB_SEARCH_MODES] },
      codexConfig: { type: "enum", values: [...WEB_SEARCH_MODES, null] },
      inSync: { type: "boolean" }
    }
  }
};

function usage() {
  console.log(`Usage:
  nexusctl settings get runtime [--pretty]
  nexusctl settings options <runtime|automation|heartbeat> [--pretty]
  nexusctl settings schema [--target <runtime|automation|heartbeat|secrets|codex-config|web-search-mode>] [--full] [--pretty]
  nexusctl settings diff <runtime|automation|heartbeat> (--json <json> | --json-file <path>) [--full] [--pretty]
  nexusctl settings set runtime [--model <id>] [--web-search-mode <mode>] [--cwd-policy <restricted|unrestricted>] [--pretty]
  nexusctl settings get automation [--pretty]
  nexusctl settings get heartbeat [--pretty]
  nexusctl settings get secrets [--pretty]
  nexusctl settings set automation [--cron-enabled <true|false>] [--cron-tick-sec <60..3600>] [--pretty]
  nexusctl settings set heartbeat [--enabled <true|false>] [--interval-hour <1..168>] [--workspace-id <id>] [--conversation-id <id>] [--run-on-startup <true|false>] [--pretty]
  nexusctl settings get codex-config [--cwd <path>] [--include-layers] [--full] [--pretty]
  nexusctl settings get web-search-mode [--pretty]

Output:
  default  compact JSON with only command-relevant fields
  --full   retain verbose API payloads where a compact projection exists
  --pretty format the selected output with indentation

Environment:
  GATEWAY_AUTH_TOKEN (required)
  NEXUS_BASE_URL (default: http://127.0.0.1:${process.env.GATEWAY_PORT ?? "18889"})
`);
}

function isFlagEnabled(flags, name) {
  return String(flags[name] ?? "").trim().toLowerCase() === "true";
}

function compactSchemaEntry(entry) {
  const compact = {};
  for (const key of ["type", "values", "min", "max", "appliesTo", "optional"]) {
    if (entry[key] !== undefined) compact[key] = entry[key];
  }
  return compact;
}

function compactSchemaTarget(target, schema) {
  return {
    target,
    fields: Object.fromEntries(Object.entries(schema.fields).map(([key, entry]) => [key, compactSchemaEntry(entry)]))
  };
}

function compactSettingsSchema(target) {
  if (target) return compactSchemaTarget(target, SETTINGS_SCHEMA[target]);
  return {
    targets: Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key, schema]) => [key, compactSchemaTarget(key, schema)]))
  };
}

function compactCodexValue(value, depth = 0, key = "") {
  if (typeof value === "string") return value.length <= 240 ? value : `${value.slice(0, 240)}…`;
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => compactCodexValue(item, depth + 1));
    return items.length === value.length ? items : { count: value.length, items, truncated: true };
  }
  if (key === "env") {
    const keys = Object.keys(value);
    return { count: keys.length, keys };
  }
  const entries = Object.entries(value);
  const compact = {};
  for (const [entryKey, entryValue] of entries.slice(0, 40)) {
    compact[entryKey] = compactCodexValue(entryValue, depth + 1, entryKey);
  }
  if (entries.length > 40) compact.truncatedKeys = entries.length - 40;
  return compact;
}

function compactCodexConfigPayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return compactCodexValue(data);
  const compact = {};
  for (const [key, value] of Object.entries(data)) {
    compact[key] = compactCodexValue(value, 0, key);
  }
  return compact;
}

function compactDiffPayload(target, provider, changes) {
  return {
    target,
    ...(provider ? { provider } : {}),
    changed: changes.length > 0,
    changes: changes.map((change) => ({
      key: change.key,
      before: compactCodexValue(change.before),
      after: compactCodexValue(change.after)
    }))
  };
}

function printJson(value, flags = {}, compactValue = value) {
  const output = isFlagEnabled(flags, "full") ? value : compactValue;
  console.log(JSON.stringify(output, null, isFlagEnabled(flags, "pretty") ? 2 : 0));
}

function optionsPayload(target) {
  if (target === "runtime") {
    return {
      target,
      options: {
        webSearchMode: [...WEB_SEARCH_MODES],
        cwdPolicy: [...CWD_POLICIES]
      }
    };
  }
  if (target === "automation") {
    return {
      target,
      options: {
        cronEnabled: [true, false],
        cronTickSec: { min: 60, max: 3600 }
      }
    };
  }
  if (target === "heartbeat") {
    return {
      target,
      options: {
        enabled: [true, false],
        intervalHour: { min: 1, max: 168 },
        workspaceId: "string",
        conversationId: "string",
        runOnStartup: [true, false]
      }
    };
  }
  throw new CliInputError(`Unsupported options target: ${target}`);
}

function shallowDiff(before, after) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changes = [];
  for (const key of keys) {
    const prev = before?.[key];
    const next = after?.[key];
    if (JSON.stringify(prev) === JSON.stringify(next)) {
      continue;
    }
    changes.push({ key, before: prev, after: next });
  }
  return changes;
}

async function getTargetCurrent(target, flags, request) {
  if (target === "runtime") {
    return request("GET", "/api/settings");
  }
  if (target === "automation") {
    return request("GET", "/api/automation/settings");
  }
  if (target === "heartbeat") {
    return request("GET", "/api/heartbeat/settings");
  }
  throw new CliInputError(`Unsupported diff target: ${target}`);
}

function parseBoolean(name, raw) {
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new CliInputError(`Invalid boolean for --${name}: ${raw}`);
}

function parseIntInRange(name, raw, min, max) {
  const num = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isInteger(num)) {
    throw new CliInputError(`Invalid integer for --${name}: ${raw}`);
  }
  if (num < min || num > max) {
    throw new CliInputError(`Out of range for --${name}: ${num} (expected ${min}..${max})`);
  }
  return num;
}

function parseJsonInput(flags) {
  const json = flags.json;
  const jsonFile = flags["json-file"];
  if (json && jsonFile) {
    throw new CliInputError("Specify either --json or --json-file, not both");
  }

  if (!json && !jsonFile) {
    throw new CliInputError("JSON input is required: --json <json> or --json-file <path>");
  }

  const raw = jsonFile ? fs.readFileSync(path.resolve(process.cwd(), jsonFile), "utf8") : json;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new CliInputError(`Invalid JSON input: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let env;

async function request(method, endpoint, body, timeoutMs) {
  return requestJson({ method, endpoint, env:env??=buildGatewayEnv(loadNexusDotenv().dotenv), ...(body === undefined ? {} : { body }), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));

  if (positional.length === 0 || positional[0] === "-h" || positional[0] === "--help" || positional[0] === "help") {
    usage();
    return;
  }

  const verb = positional[0];
  const target = positional[1];

  if (verb === "get" && target === "runtime") {
    const data = await request("GET", "/api/settings");
    printJson(data, flags);
    return;
  }

  if (verb === "get" && target === "automation") {
    const data = await request("GET", "/api/automation/settings");
    printJson(data, flags);
    return;
  }

  if (verb === "get" && target === "heartbeat") {
    const data = await request("GET", "/api/heartbeat/settings");
    printJson(data, flags);
    return;
  }

  if (verb === "get" && target === "secrets") {
    const data = await request("GET", "/api/secrets/status");
    printJson(data, flags);
    return;
  }

  if (verb === "get" && target === "codex-config") {
    const params = new URLSearchParams();
    if (flags.cwd) {
      params.set("cwd", flags.cwd);
    }
    if (flags["include-layers"] === "true") {
      params.set("includeLayers", "true");
    }
    const suffix = params.toString().length > 0 ? `?${params.toString()}` : "";
    const data = await request("GET", `/api/codex/config${suffix}`);
    printJson(data, flags, compactCodexConfigPayload(data));
    return;
  }

  if (verb === "get" && target === "web-search-mode") {
    const data = await request("GET", "/api/codex/web-search-mode");
    printJson(data, flags);
    return;
  }

  if (verb === "options") {
    const optionsTarget = positional[1];
    if (!optionsTarget || !new Set(["runtime", "automation", "heartbeat"]).has(optionsTarget)) {
      throw new CliInputError("options requires target: runtime|automation|heartbeat");
    }
    printJson(optionsPayload(optionsTarget), flags);
    return;
  }

  if (verb === "schema") {
    const schemaTarget = flags.target;
    if (schemaTarget && !TARGETS.has(schemaTarget)) {
      throw new CliInputError(`Invalid --target: ${schemaTarget}`);
    }
    if (schemaTarget) {
      printJson({ target: schemaTarget, schema: SETTINGS_SCHEMA[schemaTarget] }, flags, compactSchemaTarget(schemaTarget, SETTINGS_SCHEMA[schemaTarget]));
      return;
    }
    printJson({ targets: SETTINGS_SCHEMA }, flags, compactSettingsSchema());
    return;
  }

  if (verb === "diff") {
    const diffTarget = positional[1];
    if (!diffTarget || !new Set(["runtime", "automation", "heartbeat"]).has(diffTarget)) {
      throw new CliInputError("diff requires target: runtime|automation|heartbeat");
    }
    const patch = parseJsonInput(flags);
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
      throw new CliInputError("diff patch must be a JSON object");
    }
    const current = await getTargetCurrent(diffTarget, flags, request);
    const next = {
      ...current,
      ...patch
    };
    const changes = shallowDiff(current, next);
    printJson(
      {
        target: diffTarget,
        current,
        patch,
        next,
        changes,
        changed: changes.length > 0
      },
      flags,
      compactDiffPayload(diffTarget, flags.provider, changes)
    );
    return;
  }

  if (verb === "set" && target === "runtime") {
    const model = flags.model;
    if (flags["approval-policy"] !== undefined) throw new CliInputError("Use nexusctl backends permissions --backend codex for approval policy changes");
    const webSearchMode = flags["web-search-mode"];
    const cwdPolicy = flags["cwd-policy"];

    if (model === undefined && !webSearchMode && !cwdPolicy) {
      throw new CliInputError("set runtime requires at least one flag: --model / --web-search-mode / --cwd-policy");
    }

    if (webSearchMode && !WEB_SEARCH_MODES.has(webSearchMode)) {
      throw new CliInputError(`Invalid --web-search-mode: ${webSearchMode}`);
    }
    if (cwdPolicy && !CWD_POLICIES.has(cwdPolicy)) {
      throw new CliInputError(`Invalid --cwd-policy: ${cwdPolicy}`);
    }

    const current = await request("GET", "/api/settings");
    const next = {
      model: model ?? current.model,
      webSearchMode: webSearchMode ?? current.webSearchMode,
      cwdPolicy: cwdPolicy ?? current.cwdPolicy
    };

    const updated = await request("PUT", "/api/settings", next);
    printJson(updated, flags);
    return;
  }

  if (verb === "set" && target === "automation") {
    const cronEnabledRaw = flags["cron-enabled"];
    const cronTickSecRaw = flags["cron-tick-sec"];

    if (!cronEnabledRaw && !cronTickSecRaw) {
      throw new CliInputError("set automation requires at least one flag: --cron-enabled / --cron-tick-sec");
    }

    const enabled=cronEnabledRaw===undefined?undefined:parseBoolean("cron-enabled",cronEnabledRaw);
    const tick=cronTickSecRaw===undefined?undefined:parseIntInRange("cron-tick-sec",cronTickSecRaw,60,3600);
    const current = await request("GET", "/api/automation/settings");
    const next = {cronEnabled:enabled??current.cronEnabled,cronTickSec:tick??current.cronTickSec};

    const updated = await request("PUT", "/api/automation/settings", next);
    printJson(updated, flags);
    return;
  }

  if (verb === "set" && target === "heartbeat") {
    const enabledRaw = flags.enabled;
    const intervalHourRaw = flags["interval-hour"];
    const workspaceIdRaw = flags["workspace-id"];
    const conversationIdRaw = flags["conversation-id"];
    const runOnStartupRaw = flags["run-on-startup"];

    if (!enabledRaw && !intervalHourRaw && !workspaceIdRaw && !conversationIdRaw && !runOnStartupRaw) {
      throw new CliInputError(
        "set heartbeat requires at least one flag: --enabled / --interval-hour / --workspace-id / --conversation-id / --run-on-startup"
      );
    }

    const current = await request("GET", "/api/heartbeat/settings");
    const next = {
      enabled: enabledRaw === undefined ? current.enabled : parseBoolean("enabled", enabledRaw),
      intervalHour: intervalHourRaw === undefined ? current.intervalHour : parseIntInRange("interval-hour", intervalHourRaw, 1, 168),
      workspaceId: workspaceIdRaw === undefined ? current.workspaceId : String(workspaceIdRaw),
      conversationId: conversationIdRaw === undefined ? current.conversationId : String(conversationIdRaw),
      runOnStartup: runOnStartupRaw === undefined ? current.runOnStartup : parseBoolean("run-on-startup", runOnStartupRaw)
    };

    if (next.workspaceId.trim().length === 0) {
      throw new CliInputError("--workspace-id cannot be empty");
    }
    if (next.conversationId.trim().length === 0) {
      throw new CliInputError("--conversation-id cannot be empty");
    }

    const updated = await request("PUT", "/api/heartbeat/settings", next);
    printJson(updated, flags);
    return;
  }

  throw new CliInputError(`Unknown command: ${positional.join(" ")}`);
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error),error instanceof CliInputError?2:1);
});
