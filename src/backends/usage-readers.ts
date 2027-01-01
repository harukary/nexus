import { antigravityCliArgs } from "../config/paths.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveOpencodeConfigPath } from "../config/paths.js";
import { safeChildEnvironment } from "../config/child-env.js";

const execFileAsync = promisify(execFile);

export type ClaudeUsageWindow = {
  usedPercent: number;
  resets: string | null;
};

export type ClaudeUsage = {
  session: ClaudeUsageWindow | null;
  week: ClaudeUsageWindow | null;
};

export type AntigravityUsage = {
  groups: Array<{
    name: string;
    buckets: Array<{
      id: string;
      window: string;
      remainingFraction: number;
      disabled: boolean;
      resetsAt: string | null;
    }>;
  }>;
};

export type OpencodeUsage = {
  days: number;
  sessions: number;
  prompts: number;
  tokens: number;
  models: Array<{ name: string; tokens: number }>;
};

const opencodeTokensSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  reasoning: z.number().int().nonnegative(),
  cache: z.object({
    read: z.number().int().nonnegative(),
    write: z.number().int().nonnegative()
  })
});

const opencodeStatsSchema = z.object({
  sessions: z.number().int().nonnegative(),
  prompts: z.number().int().nonnegative(),
  tokens: opencodeTokensSchema,
  models: z.array(z.object({
    model: z.object({ id: z.string(), providerID: z.string() }),
    tokens: opencodeTokensSchema
  }))
});

function totalTokens(tokens: z.infer<typeof opencodeTokensSchema>): number {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}

export function parseClaudeUsage(output: string): ClaudeUsage {
  const result: ClaudeUsage = { session: null, week: null };
  for (const line of output.split(/\r?\n/)) {
    const match = /^Current (session|week \(all models\)):\s*(\d+(?:\.\d+)?)% used(?:\s*[·•](?!\s*resets\b)[^·•]+)*(?:\s*[·•-]\s*resets\s+(.+))?\s*$/.exec(line.trim());
    if (!match) continue;
    const percent = Number(match[2]);
    const resets = match[3]?.trim() ?? null;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100 || (resets !== null && !/^[\w\s().,:/+\-]{1,100}$/.test(resets))) continue;
    const window = { usedPercent: percent, resets };
    if (match[1] === "session") result.session = window;
    else result.week = window;
  }
  if (!result.session && !result.week) throw new Error("claude_usage_unrecognized");
  return result;
}

export function parseOpencodeUsage(output: string): OpencodeUsage {
  const data = opencodeStatsSchema.parse(JSON.parse(output));
  return {
    days: 7,
    sessions: data.sessions,
    prompts: data.prompts,
    tokens: totalTokens(data.tokens),
    models: data.models
      .map((item) => ({
        name: `${item.model.providerID}/${item.model.id}`,
        tokens: totalTokens(item.tokens)
      }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 5)
  };
}

export function parseAntigravityUsage(output: string): AntigravityUsage {
  const data = z.object({
    status: z.literal("SUCCESS"),
    num_turns: z.literal(0),
    command: z.object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(z.object({
          name: z.string().min(1).max(100),
          buckets: z.array(z.object({
            id: z.string().min(1),
            window: z.string().min(1).max(40),
            // The CLI can report slightly more than a full quota (e.g. 1.0058).
            remaining_fraction: z.number().min(0).transform(value => Math.min(value, 1)),
            disabled: z.boolean().optional(),
            reset_time: z.string().optional()
          })).min(1).max(5)
        })).min(1).max(5)
      })
    })
  }).parse(JSON.parse(output));
  return {
    groups: data.command.data.groups.map(group => ({
      name: group.name,
      buckets: group.buckets.map(bucket => {
        const reset = Date.parse(bucket.reset_time ?? "");
        return {
          id: bucket.id,
          window: bucket.window,
          remainingFraction: bucket.remaining_fraction,
          disabled: bucket.disabled ?? false,
          resetsAt: Number.isFinite(reset) && reset > 0 ? new Date(reset).toISOString() : null
        };
      })
    }))
  };
}

export async function readAntigravityUsage(input: { command: string; nexusHome: string }): Promise<AntigravityUsage> {
  const { stdout } = await execFileAsync(
    input.command,
    antigravityCliArgs(input.nexusHome, ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"]),
    { env: safeChildEnvironment(), timeout: 25_000, maxBuffer: 128 * 1024 }
  );
  return parseAntigravityUsage(stdout);
}

export async function readClaudeUsage(input: { command: string; home: string }): Promise<ClaudeUsage> {
  const { stdout } = await execFileAsync(
    input.command,
    ["-p", "/usage", "--no-session-persistence", "--no-chrome", "--setting-sources", "project", "--strict-mcp-config"],
    {
      env: { ...safeChildEnvironment(), CLAUDE_HOME: input.home, CLAUDE_CONFIG_DIR: input.home },
      timeout: 25_000,
      maxBuffer: 64 * 1024
    }
  );
  return parseClaudeUsage(stdout);
}

export async function readOpencodeUsage(input: { command: string; home: string }): Promise<OpencodeUsage> {
  const { stdout } = await execFileAsync(
    input.command,
    ["stats", "--days", "7", "--models", "--json"],
    {
      env: {
        ...safeChildEnvironment(),
        OPENCODE_HOME: input.home,
        OPENCODE_CONFIG_DIR: input.home,
        OPENCODE_CONFIG: resolveOpencodeConfigPath(input.home)
      },
      timeout: 40_000,
      maxBuffer: 512 * 1024
    }
  );
  return parseOpencodeUsage(stdout);
}
