import { antigravityBucketPool, antigravityQuotaGroupId, CLAUDE_SHARED_QUOTA_GROUP } from "./quota-groups.js";
import type { AccountRateLimitsResponse, AccountRateLimitWindow } from "./contract.js";
import type { AgentBackendPort, BackendKind } from "./port.js";
import { readAntigravityUsage, readClaudeUsage, readOpencodeUsage } from "./usage-readers.js";
import type { Env } from "../config/env.js";
import { normalizeClaudeReset } from "./claude-usage-reset.js";

/** Display order of the unified usage view. */
export const USAGE_BACKEND_ORDER = ["codex", "claude", "antigravity", "opencode"] as const satisfies readonly BackendKind[];

export interface UsageWindowDto {
  label: string;
  quotaGroupId: string | null;
  quotaGroupLabel: string | null;
  bucketId: string | null;
  durationMinutes: number | null;
  usedPercent: number | null;
  /** ISO timestamp when the backend reports an exact reset time. */
  resetsAt: string | null;
  /** Backend-provided reset wording when no exact timestamp exists. */
  resetsText?: string;
}

export interface BackendUsageDto {
  backend: BackendKind;
  configured: boolean;
  available: boolean;
  windows: UsageWindowDto[];
  fetchedAt: string | null;
  raw?: unknown;
  accountScopeId?: string;
  error: string | null;
}

function windowLabel(window: AccountRateLimitWindow, fallback: string): string {
  const minutes = window.windowDurationMins;
  if (!minutes || minutes <= 0) return fallback;
  if (minutes % (60 * 24) === 0) return `${minutes / (60 * 24)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function epochToIso(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  // Codex reports reset times in epoch seconds.
  return new Date(value * 1000).toISOString();
}

function durationMinutes(window: string): number | null {
  const match = /^(\d+)\s*(m(?:in)?|h(?:ours?)?|d(?:ays?)?)$/i.exec(window);
  if (match) return Number(match[1]) * (match[2]!.startsWith("d") ? 1440 : match[2]!.startsWith("h") ? 60 : 1);
  return /^week(?:ly)?$/i.test(window) ? 7 * 1440 : null;
}

export function codexUsageWindows(usage: AccountRateLimitsResponse): UsageWindowDto[] {
  const { rateLimits: primary, rateLimitsByLimitId } = usage;
  const buckets = Object.entries(rateLimitsByLimitId ?? {});
  const signature = (snapshot: typeof primary) =>
    JSON.stringify([snapshot.primary, snapshot.secondary].map(window =>
      window && [window.windowDurationMins, window.resetsAt, window.usedPercent]));
  const matching = buckets.filter(([, snapshot]) => signature(snapshot) === signature(primary));
  const primaryId = primary.limitId ?? (matching.length === 1 ? matching[0]![1].limitId ?? matching[0]![0] : null);
  const snapshots = [
    ...(primaryId || !matching.length ? [{ snapshot: primary, id: primaryId, main: true }] : []),
    ...buckets.map(([id, snapshot]) => ({ snapshot, id: snapshot.limitId ?? id, main: false })),
  ];
  const seen = new Set<string>();
  return snapshots.flatMap(({ snapshot, id, main }) =>
    (["primary", "secondary"] as const).flatMap(slot => {
      const window = snapshot[slot];
      if (!window) return [];
      const duration = window.windowDurationMins;
      const key = JSON.stringify([id, duration ?? slot, window.resetsAt, window.usedPercent]);
      if (seen.has(key)) return [];
      seen.add(key);
      const reportedName = snapshot.limitName ?? (main ? primaryId && rateLimitsByLimitId?.[primaryId]?.limitName : null);
      return [{
        label: windowLabel(window, slot),
        quotaGroupId: id,
        quotaGroupLabel: reportedName ?? (main ? null : id),
        bucketId: null,
        durationMinutes: duration,
        usedPercent: window.usedPercent,
        resetsAt: epochToIso(window.resetsAt),
      }];
    })
  );
}

/** How long `limits` waits for a live reading before answering from what it has. */
export const BACKEND_LIMITS_TIMEOUT_MS = 2_000;
/** How old a successful reading may be and still be reported. */
const REUSE_MS = 15 * 60_000;

export interface BackendLimitWindow {
  label: string;
  usedPercent: number | null;
  resetsAt: string | null;
}

export interface BackendLimit {
  backend: BackendKind;
  /** `unavailable`: the reading failed. `unknown`: there is nothing to judge by. */
  status: "ok" | "unavailable" | "unknown";
  windows: BackendLimitWindow[];
  fetchedAt: string | null;
}

export interface BackendUsageService {
  configured(backend: BackendKind): boolean;
  read(backend: BackendKind): Promise<BackendUsageDto>;
  /** Quota summary of the configured backends. Never rejects and waits at most the timeout. */
  limits(): Promise<BackendLimit[]>;
}

const unmeasured = (backend: BackendKind, status: "unavailable" | "unknown"): BackendLimit =>
  ({ backend, status, windows: [], fetchedAt: null });

function summarize(usage: BackendUsageDto): BackendLimit {
  if (!usage.available) {
    // An unsupported reader or an account switch says nothing about the remaining quota.
    const silent = /_(not_supported|account_changed)$/.test(usage.error ?? "");
    return unmeasured(usage.backend, silent ? "unknown" : "unavailable");
  }
  const windows = usage.windows.map(window => ({
    label: window.quotaGroupLabel && !window.label.startsWith(window.quotaGroupLabel)
      ? `${window.quotaGroupLabel} ${window.label}` : window.label,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt
  }));
  const measured = windows.some(window => window.usedPercent !== null);
  return { backend: usage.backend, status: measured ? "ok" : "unknown", windows, fetchedAt: usage.fetchedAt };
}

export function createBackendUsageService(
  deps: {
    env: Env;
    appServerClient: AgentBackendPort;
    usageAccountScope?: (backend: BackendKind) => Promise<string | null>;
    onUsageRead?: (usage: BackendUsageDto) => void;
  },
  timeoutMs = BACKEND_LIMITS_TIMEOUT_MS
): BackendUsageService {
  const configured = (backend: BackendKind) =>
    deps.appServerClient.listConfiguredBackends?.().includes(backend) ?? deps.env.AGENT_BACKEND === backend;

  const readUsage = async (backend: (typeof USAGE_BACKEND_ORDER)[number]): Promise<BackendUsageDto> => {
    const base = { backend, configured: configured(backend) };
    if (!base.configured) {
      return { ...base, available: false, windows: [], fetchedAt: null, error: `${backend}_backend_not_configured` };
    }
    try {
      switch (backend) {
        case "codex": {
          if (!deps.appServerClient.readAccountRateLimits) {
            return { ...base, available: false, windows: [], fetchedAt: null, error: "codex_usage_not_supported" };
          }
          const windows = codexUsageWindows(await deps.appServerClient.readAccountRateLimits());
          return { ...base, available: true, windows, fetchedAt: new Date().toISOString(), error: null };
        }
        case "claude": {
          const usage = await readClaudeUsage({ command: deps.env.CLAUDE_COMMAND, home: deps.env.CLAUDE_HOME });
          const fetchedAt = new Date();
          const windows: UsageWindowDto[] = [];
          for (const [label, window] of [["session", usage.session], ["week", usage.week]] as const) {
            if (!window) continue;
            const resetsAt = normalizeClaudeReset(window.resets, fetchedAt.getTime(), label);
            windows.push({ label, quotaGroupId: CLAUDE_SHARED_QUOTA_GROUP, quotaGroupLabel: null, bucketId: label,
              durationMinutes: label === "session" ? 300 : 7 * 1440, usedPercent: window.usedPercent, resetsAt, ...(resetsAt || window.resets === null ? {} : { resetsText: window.resets }) });
          }
          return { ...base, available: true, windows, fetchedAt: fetchedAt.toISOString(), error: null };
        }
        case "antigravity": {
          const usage = await readAntigravityUsage({ command: deps.env.ANTIGRAVITY_COMMAND, nexusHome: deps.env.NEXUS_HOME });
          const windows = usage.groups.flatMap((group) =>
            group.buckets
              .filter((bucket) => !bucket.disabled)
              .map((bucket): UsageWindowDto => ({
                label: `${group.name} ${bucket.window}`,
                quotaGroupId: (() => {
                  const pool = antigravityBucketPool(bucket.id);
                  return pool ? antigravityQuotaGroupId(pool) : null;
                })(),
                quotaGroupLabel: group.name,
                bucketId: bucket.id,
                durationMinutes: durationMinutes(bucket.window.toLowerCase()),
                usedPercent: Math.round((1 - bucket.remainingFraction) * 1000) / 10,
                resetsAt: bucket.resetsAt
              }))
          );
          return { ...base, available: true, windows, fetchedAt: new Date().toISOString(), error: null };
        }
        case "opencode": {
          // OpenCode reports token statistics, not rate-limit windows.
          const usage = await readOpencodeUsage({ command: deps.env.OPENCODE_COMMAND, home: deps.env.OPENCODE_HOME });
          return { ...base, available: true, windows: [], fetchedAt: new Date().toISOString(), raw: usage, error: null };
        }
      }
    } catch {
      return { ...base, available: false, windows: [], fetchedAt: null, error: `${backend}_usage_unavailable` };
    }
  };

  // Account identity is part of the cache key. Never reuse a previous account's quota.
  const cache = new Map<BackendKind, { scope: string; value: BackendUsageDto; expires: number }>();
  const inflight = new Map<string, Promise<BackendUsageDto>>();
  // Last successful reading, for `limits` only. It outlives the short cache so a slow reader still answers.
  const recent = new Map<BackendKind, { scope: string | null; value: BackendUsageDto }>();
  // Only Codex and Claude expose an account identity. Without one there, a reading is never reused.
  const reusable = (backend: BackendKind, scope: string | null) =>
    scope !== null || !deps.usageAccountScope || (backend !== "codex" && backend !== "claude");
  const accountScope = async (backend: BackendKind) =>
    (configured(backend) ? await deps.usageAccountScope?.(backend) : null) ?? null;
  const scopedUsage = async (backend: BackendKind, knownScope?: string | null): Promise<BackendUsageDto> => {
    const scope = knownScope === undefined ? await accountScope(backend) : knownScope;
    const old = cache.get(backend);
    if (!scope || old?.scope !== scope) cache.delete(backend);
    if (scope && old?.scope === scope && old.expires > Date.now()) return old.value;
    const key = JSON.stringify([backend,scope]);
    const current = inflight.get(key);
    if (current) return current;
    const next = (async () => {
      const usage = await readUsage(backend);
      const after = scope ? await deps.usageAccountScope?.(backend) : null;
      if (scope && scope !== after) {
        return { ...usage, available: false, windows: [], fetchedAt: null, error: `${backend}_usage_account_changed` };
      }
      if (!scope) {
        if (usage.available && reusable(backend, scope)) recent.set(backend,{scope,value:usage});
        if (usage.available) {
          try { deps.onUsageRead?.(usage); } catch { /* Quota history persistence must never interrupt usage reads. */ }
        }
        return usage;
      }
      const value = {...usage,accountScopeId:scope};
      if (usage.available) {
        cache.set(backend,{scope,value,expires:Date.now()+30_000});
        recent.set(backend,{scope,value});
        try { deps.onUsageRead?.(value); } catch { /* Quota history persistence must never interrupt usage reads. */ }
        return value;
      }
      if (old?.scope === scope && Date.now()-(Date.parse(old.value.fetchedAt??"")||0)<15*60_000) {
        return {...old.value,error:usage.error};
      }
      return value;
    })().finally(()=>{inflight.delete(key);});
    inflight.set(key,next);
    return next;
  };

  const limit = async (backend: BackendKind): Promise<BackendLimit> => {
    // OpenCode reports token statistics only; do not spawn it for a quota it cannot give.
    if (backend === "opencode") return unmeasured(backend, "unknown");
    let fallback: BackendUsageDto | undefined;
    const live = (async () => {
      const scope = await accountScope(backend);
      const last = recent.get(backend);
      const age = Date.now() - Date.parse(last?.value.fetchedAt ?? "");
      if (last && last.scope === scope && reusable(backend, scope) && age < REUSE_MS) fallback = last.value;
      const next = scopedUsage(backend, scope);
      // Answer from the last reading at once and refresh it behind the caller.
      if (fallback) { next.catch(() => undefined); return summarize(fallback); }
      return summarize(await next);
    })().catch(() => unmeasured(backend, "unknown"));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<BackendLimit>(resolve => {
      timer = setTimeout(() => resolve(unmeasured(backend, "unknown")), timeoutMs);
    });
    try { return await Promise.race([live, late]); } finally { clearTimeout(timer); }
  };

  return {
    configured,
    read: backend => scopedUsage(backend),
    limits: () => Promise.all(USAGE_BACKEND_ORDER.filter(configured).map(limit))
  };
}
