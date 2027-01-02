export type AuthActor =
  | { kind: "admin" }
  | { kind: "device"; deviceId: string; deviceName: string; scope: "mobile_operator" };

const REQUEST_ACTOR_SYMBOL = Symbol.for("nexus.http.authActor");

export function setRequestActor(request: object, actor: AuthActor): void {
  (request as Record<symbol, AuthActor>)[REQUEST_ACTOR_SYMBOL] = actor;
}

export function getRequestActor(request: object): AuthActor | null {
  return (request as Record<symbol, AuthActor | undefined>)[REQUEST_ACTOR_SYMBOL] ?? null;
}

export function actorIdFromRequest(request: object): string {
  const actor = getRequestActor(request);
  if (actor?.kind === "device") {
    return `device:${actor.deviceId}`;
  }
  return "authenticated_operator";
}

/** One path segment (`:id`), excluding empty, `.` and `..` segments. */
const SEG = "(?!\\.{1,2}(?:/|$))[^/]+";

function route(method: string, template: string): { method: string; pattern: RegExp } {
  const source = template
    .split("/")
    .map((part) => (part === ":p" ? SEG : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return { method, pattern: new RegExp(`^${source}$`) };
}

/**
 * Exact route templates that paired mobile devices (`mobile_operator`) may access (Mobile P0).
 * Every other route, including admin endpoints and unknown sub-resources, is denied.
 */
const MOBILE_OPERATOR_ROUTES: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  route("GET", "/api/client/info"),
  route("DELETE", "/api/devices/me"),

  route("GET", "/api/conversations"),
  route("POST", "/api/conversations"),
  route("GET", "/api/conversation-create-requests/:p"),
  route("GET", "/api/conversations/models"),
  route("GET", "/api/conversations/navigation"),
  route("GET", "/api/conversations/:p"),
  route("PATCH", "/api/conversations/:p"),
  route("DELETE", "/api/conversations/:p"),
  route("GET", "/api/conversations/:p/snapshot"),
  route("GET", "/api/conversations/:p/sync"),
  route("GET", "/api/conversations/:p/messages"),
  route("GET", "/api/conversations/:p/timeline"),
  route("GET", "/api/conversations/:p/timeline/work"),
  route("GET", "/api/conversations/:p/input-target"),
  route("GET", "/api/conversations/:p/search"),
  route("GET", "/api/conversations/:p/completions"),
  route("GET", "/api/conversations/:p/queue"),
  route("GET", "/api/conversations/:p/queue/:p"),
  route("GET", "/api/conversations/:p/queue/requests/:p"),
  route("POST", "/api/conversations/:p/queue"),
  route("PATCH", "/api/conversations/:p/queue"),
  route("POST", "/api/conversations/:p/subagents"),
  route("GET", "/api/conversations/:p/subagents/:p"),
  route("POST", "/api/conversations/:p/messages"),
  route("GET", "/api/conversations/:p/events"),
  route("GET", "/api/conversations/:p/stream"),
  route("GET", "/api/conversations/:p/settings"),
  route("PATCH", "/api/conversations/:p/settings"),
  route("GET", "/api/conversations/:p/interactions"),
  route("GET", "/api/conversations/:p/interactions/history"),
  route("POST", "/api/conversations/:p/interactions/:p/resolve"),
  route("POST", "/api/conversations/:p/turns/:p/abort"),
  route("POST", "/api/conversations/:p/forks"),
  route("POST", "/api/conversations/:p/compact"),
  route("POST", "/api/conversations/:p/side-questions"),
  route("GET", "/api/conversations/:p/branches"),
  route("GET", "/api/conversations/:p/send-requests/:p"),
  route("POST", "/api/conversations/:p/artifacts"),

  route("GET", "/api/artifacts/:p/content"),
  route("GET", "/api/artifacts/:p/thumbnail"),

  // `nexus bot` endpoints (/api/bots/agent/*) stay Host-only.
  route("GET", "/api/bots"),
  route("GET", "/api/bots/needs-you"),
  route("POST", "/api/bots/:p/memory/undo"),
  route("GET", "/api/bots/:p"),
  route("GET", "/api/bots/:p/work-threads"),
  route("PATCH", "/api/bots/:p"),
  route("GET", "/api/bots/:p/home-contents"),
  route("PATCH", "/api/bots/:p/home-contents"),
  route("DELETE", "/api/bots/:p"),
  route("POST", "/api/bots/:p/reset-home"),
  route("POST", "/api/bots/:p/pause"),
  route("POST", "/api/bots/:p/resume"),
  route("POST", "/api/bots/:p/stop-all"),
  route("POST", "/api/bots/:p/asks/:p/answer"),
  route("POST", "/api/bots/:p/asks/:p/dismiss"),
  route("POST", "/api/bots/:p/seen"),
  route("POST", "/api/bots/:p/preferences"),

  route("GET", "/api/project-folders"),
  route("POST", "/api/project-repositories/lookup"),
  route("POST", "/api/project-creation/operations"),
  route("GET", "/api/project-creation/operations/:p"),
  route("GET", "/api/projects"),
  route("POST", "/api/projects"),
  route("PATCH", "/api/projects/:p"),
  route("DELETE", "/api/projects/:p"),
  route("GET", "/api/projects/:p/icon"),
  route("GET", "/api/projects/:p/roots"),
  route("GET", "/api/projects/:p/worktrees"),
  route("GET", "/api/projects/:p/worktree-operations/:p"),
  route("POST", "/api/projects/:p/worktrees"),
  route("DELETE", "/api/projects/:p/worktrees/:p"),
  route("GET", "/api/projects/:p/github"),
  route("GET", "/api/projects/:p/github/:p/:p"),
  route("POST", "/api/projects/:p/github/:p/:p/work"),
  route("GET", "/api/projects/:p/context/:p/skills"),
  route("POST", "/api/projects/:p/context/:p/skills"),
  route("GET", "/api/projects/:p/context/:p/skills/:p/package"),
  route("DELETE", "/api/projects/:p/context/:p/skills/:p/package"),
  route("GET", "/api/projects/:p/context/:p/skills/:p/files"),
  route("GET", "/api/projects/:p/context/:p/skills/:p/files/search"),
  route("GET", "/api/projects/:p/context/:p/skills/:p/files/content"),
  route("GET", "/api/projects/:p/context/:p/skills/:p/files/download"),
  route("GET", "/api/projects/:p/context/:p/skills/:p/files/editable"),
  route("POST", "/api/projects/:p/context/:p/skills/:p/files/mutate"),
  route("GET", "/api/conversations/:p/files"),
  route("GET", "/api/conversations/:p/files/search"),
  route("GET", "/api/conversations/:p/files/content"),
  route("GET", "/api/conversations/:p/files/download"),
  route("GET", "/api/conversations/:p/files/editable"),
  route("POST", "/api/conversations/:p/files/mutate"),
  route("GET", "/api/projects/:p/files"),
  route("GET", "/api/projects/:p/files/search"),
  route("GET", "/api/projects/:p/files/content"),
  route("GET", "/api/projects/:p/files/download"),
  route("GET", "/api/projects/:p/files/editable"),
  route("POST", "/api/projects/:p/files/mutate"),
  route("GET", "/api/pages"),
  route("GET", "/api/projects/:p/pages"),
  route("GET", "/api/projects/:p/pages/content"),
  route("POST", "/api/projects/:p/page-folders"),
  route("DELETE", "/api/projects/:p/page-folders"),
  route("GET", "/api/projects/:p/git/status"),
  route("GET", "/api/projects/:p/git/diff"),
  route("GET", "/api/projects/:p/git/commits"),

  route("GET", "/api/decision-model"),
  route("PUT", "/api/decision-model"),
  route("GET", "/api/decision-model/models"),
  route("DELETE", "/api/decision-model/api-key"),
  route("POST", "/api/decision-model/test"),
  route("PUT", "/api/decision-model/active"),
  route("POST", "/api/decision-model/profiles"),
  route("PATCH", "/api/decision-model/profiles/:p"),
  route("DELETE", "/api/decision-model/profiles/:p"),
  route("GET", "/api/provider-management"),
  route("GET", "/api/provider-management/:p/permissions"),
  route("PUT", "/api/provider-management/:p/permissions"),
  route("GET", "/api/provider-management/opencode/login-options"),
  route("GET", "/api/provider-management/operations"),
  route("POST", "/api/provider-management/:p/operations"),
  route("GET", "/api/provider-management/operations/:p"),
  route("POST", "/api/provider-management/operations/:p/code"),
  route("DELETE", "/api/provider-management/operations/:p"),
  route("GET", "/api/usage"),
  route("GET", "/api/claude/usage"),
  route("GET", "/api/antigravity/usage"),
  route("GET", "/api/opencode/usage"),
  route("GET", "/api/monitoring/analytics/summary"),
  route("GET", "/api/monitoring/analytics/bots"),
  route("GET", "/api/monitoring/analytics/threads"),
  route("GET", "/api/monitoring/analytics/threads/:p"),
  route("GET", "/api/monitoring/analytics/skills"),

  route("GET", "/api/system/activity"),
  route("GET", "/api/system/host"),
  route("GET", "/api/system/host/cloud-notifications"),
  route("POST", "/api/system/host/cloud-notifications"),
  route("PATCH", "/api/system/host/cloud-notifications"),
  route("DELETE", "/api/system/host/cloud-notifications"),
  route("GET", "/api/system/host/project-roots"),
  route("PUT", "/api/system/host/project-roots"),
  route("GET", "/api/system/host/devices"),
  route("DELETE", "/api/system/host/devices/:p"),
  route("PATCH", "/api/system/host/power"),
  route("POST", "/api/system/host/update/check"),
  route("POST", "/api/system/host/update"),
  route("GET", "/api/system/activity/tasks"),
  route("GET", "/api/system/activity/tasks/:p"),
  route("GET", "/api/system/activity/runs"),
  route("GET", "/api/system/activity/runs/:p"),
  route("GET", "/api/system/activity/tasks/:p/logs"),
  route("POST", "/api/system/activity/tasks/:p/cancel"),
  route("POST", "/api/system/activity/restart"),
  route("GET", "/api/automation/definitions"),
  route("POST", "/api/automation/definitions"),
  route("GET", "/api/automation/definitions/:p"),
  route("PATCH", "/api/automation/definitions/:p"),
  route("DELETE", "/api/automation/definitions/:p"),
  route("POST", "/api/automation/definitions/:p/run"),
  route("POST", "/api/automation/definitions/:p/test"),
  route("GET", "/api/context/shared"),
  route("GET", "/api/context/hooks"),
  // Hook management routes additionally require a live, scope-bound Host-admin grant.
  route("POST", "/api/context/hooks/access/request"),
  route("DELETE", "/api/context/hooks/access/request"),
  route("GET", "/api/context/hooks/:p/source"),
  route("PUT", "/api/context/hooks/:p/source"),
  route("POST", "/api/context/hooks"),
  route("POST", "/api/context/hooks/:p/approve"),
  route("POST", "/api/context/hooks/:p/enablement"),
  route("POST", "/api/context/hooks/:p/revoke"),
  route("POST", "/api/context/hooks/publish"),
  route("GET", "/api/context/subagents"),
  route("GET", "/api/context/subagents/entry"),
  route("PUT", "/api/context/subagents/entry"),
  route("DELETE", "/api/context/subagents/entry"),
  route("GET", "/api/context/prompts"),
  route("GET", "/api/context/prompts/entry"),
  route("PUT", "/api/context/prompts/entry"),
  route("DELETE", "/api/context/prompts/entry"),
  route("PATCH", "/api/context/shared/skills/:p"),
  route("POST", "/api/context/shared/skills"),
  route("POST", "/api/context/shared/skills/publish"),
  route("POST", "/api/context/shared/skills/external/preview"),
  route("POST", "/api/context/shared/skills/external/apply"),
  route("POST", "/api/context/shared/skills/external/uninstall"),
  route("GET", "/api/context/shared/skills/:p/package"),
  route("DELETE", "/api/context/shared/skills/:p/package"),
  route("GET", "/api/context/shared/skills/:p/files/editable"),
  route("POST", "/api/context/shared/skills/:p/files/mutate"),
  route("GET", "/api/context/shared/skills/:p/files"),
  route("GET", "/api/context/shared/skills/:p/files/search"),
  route("GET", "/api/context/shared/skills/:p/files/content"),
  route("GET", "/api/context/shared/skills/:p/files/download"),
  route("POST", "/api/mcp/connections/from-preset"),
  route("POST", "/api/mcp/connections/:p/remove"),
  route("PATCH", "/api/mcp/connections/:p"),
  route("PATCH", "/api/mcp/connections/:p/bindings/:p"),
  route("PATCH", "/api/mcp/backends/:p"),
  route("PATCH", "/api/mcp/native/:p"),
  route("POST", "/api/mcp/workspace/setup"),
  route("GET", "/api/mcp/native/status"),
  route("POST", "/api/mcp/native/login"),
  route("GET", "/api/mcp/native/login/:p"),
  route("POST", "/api/mcp/native/login/:p/callback"),
  route("POST", "/api/mcp/native/login/:p/cancel"),
  route("GET", "/api/mcp/oauth/status"),
  route("GET", "/api/mcp/oauth/:p/status"),
  route("POST", "/api/mcp/oauth/:p/start"),
  route("POST", "/api/mcp/oauth/:p/complete"),
  route("POST", "/api/mcp/oauth/:p/cancel"),
  route("POST", "/api/mcp/oauth/:p/sign-out"),
  route("POST", "/api/goals/current")
];

export function isMobileOperatorRouteAllowed(methodRaw: string, pathnameRaw: string): boolean {
  const method = methodRaw.toUpperCase();
  const pathname = pathnameRaw.split("?", 1)[0] ?? "";
  return MOBILE_OPERATOR_ROUTES.some((entry) => entry.method === method && entry.pattern.test(pathname));
}

const MOBILE_GOAL_ACTIONS = new Set(["show", "start", "pause", "resume", "cancel"]);

/** Goal actions a paired mobile device may perform through `POST /api/goals/current`. */
export function isMobileGoalActionAllowed(action: string): boolean {
  return MOBILE_GOAL_ACTIONS.has(action);
}

/**
 * Tracks active SSE streams per deviceId so device revocation terminates open streams immediately.
 */
export class DeviceStreamRegistry {
  private readonly streamsByDevice = new Map<string, Set<() => void>>();

  register(deviceId: string, close: () => void): () => void {
    let bucket = this.streamsByDevice.get(deviceId);
    if (!bucket) {
      bucket = new Set();
      this.streamsByDevice.set(deviceId, bucket);
    }
    bucket.add(close);
    return () => {
      const current = this.streamsByDevice.get(deviceId);
      if (!current) return;
      current.delete(close);
      if (current.size === 0) {
        this.streamsByDevice.delete(deviceId);
      }
    };
  }

  revokeDeviceStreams(deviceId: string): number {
    const bucket = this.streamsByDevice.get(deviceId);
    if (!bucket) return 0;
    this.streamsByDevice.delete(deviceId);
    let closed = 0;
    for (const close of bucket) {
      try {
        close();
      } catch {
        // Ignore already-closed socket errors.
      }
      closed += 1;
    }
    return closed;
  }

  activeStreamCount(deviceId?: string): number {
    if (deviceId) {
      return this.streamsByDevice.get(deviceId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.streamsByDevice.values()) {
      total += set.size;
    }
    return total;
  }
}
