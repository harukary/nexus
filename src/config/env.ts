import { BACKEND_KINDS } from "../backends/contract.js";
import { z } from "zod";
import fs from "node:fs";

const booleanLike = z.preprocess((value) => {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value !== "string") {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  return value;
}, z.boolean());

const emptyStringAsUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => {
    if (typeof value === "string" && value.trim().length === 0) {
      return undefined;
    }
    return value;
  }, schema);

const envSchema = z.object({
  // nexus install root / home directory (absolute recommended).
  // If empty, the runtime defaults to ~/.nexus.
  NEXUS_HOME: z.string().default(""),
  NEXUS_CONTEXT_HOME: z.string().default(""),
  // Default to loopback to reduce accidental external exposure.
  GATEWAY_HOST: z.string().default("127.0.0.1"),
  GATEWAY_PORT: z.coerce.number().int().positive().default(18889),
  PUBLIC_BASE_URL: z.string().default(""),
  NEXUS_CLOUD_ORIGIN: z.string().default(""),
  GATEWAY_AUTH_TOKEN: z.string().min(1, "GATEWAY_AUTH_TOKEN is required"),
  CF_ACCESS_TEAM_DOMAIN: z.string().default(""),
  CF_ACCESS_AUD: z.string().default(""),
  CODEX_COMMAND: z.string().default("codex"),
  CODEX_HOME: z.string().default(""),
  CODEX_APP_SERVER_ARGS: z.string().default("app-server"),
  OPENROUTER_API_KEY: z.string().default(""),
  // Nexus Bots Decision endpoint (OpenAI-compatible chat completions). Empty = no Decision calls.
  NEXUS_BOT_DECISION_URL: z.string().default(""),
  NEXUS_BOT_DECISION_MODEL: z.string().default(""),
  NEXUS_BOT_DECISION_API_KEY: z.string().default(""),
  CODEX_WORKSPACE_PATH: z.string().default(""),
  CODEX_MODEL_PRIMARY: z.string().default("openai-codex/gpt-5.3-codex-spark"),
  CODEX_APPROVAL_POLICY: z.enum(["untrusted", "on-failure", "on-request", "never"]).default("on-request"),
  CODEX_SANDBOX_MODE: z.string().default("workspace-write"),
  CODEX_WEB_SEARCH_MODE: z.enum(["disabled", "cached", "live"]).default("live"),
  AGENT_BACKEND: z.enum(BACKEND_KINDS).default("codex"),
  ANTIGRAVITY_ENABLED: booleanLike.default(false),
  ANTIGRAVITY_COMMAND: z.string().min(1).default("agy"),
  ANTIGRAVITY_APPROVAL_POLICY: z.enum(["on-request", "never"]).optional(),
  ANTIGRAVITY_TERMINAL_SANDBOX: booleanLike.optional(),
  OPENCODE_COMMAND: z.string().default("opencode"),
  OPENCODE_HOME: z.string().default(""),
  OPENCODE_SERVE_ARGS: emptyStringAsUndefined(z.string().default("serve --port 0 --hostname 127.0.0.1")),
  CLAUDE_COMMAND: z.string().default("claude"),
  CLAUDE_HOME: z.string().default(""),
  // Empty = let Claude Code pick its recommended default model (no `--model`).
  CLAUDE_MODEL_PRIMARY: z.string().trim().default(""),
  CLAUDE_ALLOWED_TOOLS: z.string().default(""),
  CLAUDE_PERMISSION_MODE: z.string().default(""),
  CLAUDE_ADDITIONAL_DIRECTORIES: z.string().default(""),
  CLAUDE_APPEND_SYSTEM_PROMPT: z.string().default(""),
  CLAUDE_SKIP_PERMISSIONS: booleanLike.default(false),
  EVENT_LOG_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  BACKEND_EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  EVENT_LOG_MAX_ROWS: z.coerce.number().int().min(1000).max(5000000).default(200000),
  CODEX_BACKEND_EVENT_MAX_ROWS: z.coerce.number().int().min(1000).max(5000000).default(500000),
  OPENCODE_BACKEND_EVENT_MAX_ROWS: z.coerce.number().int().min(1000).max(5000000).default(250000),
  CLAUDE_BACKEND_EVENT_MAX_ROWS: z.coerce.number().int().min(1000).max(5000000).default(250000),
  SQLITE_BUSY_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(1000),
  LOG_RETENTION_INTERVAL_MINUTES: z.coerce.number().int().min(60).max(10080).default(1440),
  LOG_RETENTION_DELETE_BATCH_SIZE: z.coerce.number().int().min(10).max(5000).default(100),
  LOG_RETENTION_BATCH_PAUSE_MS: z.coerce.number().int().min(0).max(5000).default(25),
  LOG_RETENTION_STARTUP_DELETE_BATCH_SIZE: z.coerce.number().int().min(10).max(5000).default(1000),
  LOG_RETENTION_STARTUP_BATCH_PAUSE_MS: z.coerce.number().int().min(0).max(5000).default(0),
  SQLITE_AUTO_VACUUM_MIN_DELETED_ROWS: z.coerce.number().int().min(0).max(5000000).default(25000),
  SQLITE_AUTO_VACUUM_MIN_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(525600).default(720),
  HEARTBEAT_ENABLED: booleanLike.default(false),
  HEARTBEAT_INTERVAL_HOUR: z.coerce.number().int().min(1).max(168).default(1),
  HEARTBEAT_CONVERSATION_ID: z.string().default("heartbeat-main"),
  HEARTBEAT_WORKSPACE_ID: z.string().default("default"),
  HEARTBEAT_RUN_ON_STARTUP: booleanLike.default(false),
  REVIEW_ACK_CONVERSATION_ID: z.string().default(""),
  STARTUP_KICK_CONVERSATION_ID: z.string().default(""),
  STARTUP_KICK_WORKSPACE_ID: z.string().default("default"),
  HOST_ID: z.string().default("local"),
  CONTROL_PLANE_ENABLED: booleanLike.default(true),
  DEFAULT_HOST_ID: z.string().default(""),
  KNOWN_HOST_IDS: z.string().default(""),
  HOST_BASE_URLS: z.string().default(""),
  SQLITE_PATH: z.string().default(""),
  LOG_LEVEL: z.string().default("info")
});

export type Env = z.infer<typeof envSchema>;

export function parseCsvSet(value: string): Set<string> {
  return new Set(
    value
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0)
  );
}

export function parseDelimitedList(value: string): string[] {
  return value
    .split(/\r?\n|,/)
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

export function loadDotenvLike(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const text = fs.readFileSync(filePath, "utf8");
  const out: Record<string, string> = {};

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const idx = line.indexOf("=");
    if (idx <= 0) {
      continue;
    }

    const key = line.slice(0, idx).trim();
    const raw = line.slice(idx + 1).trim();
    const value =
      (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
    out[key] = value;
  }

  return out;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${details}`);
  }
  return result.data;
}
