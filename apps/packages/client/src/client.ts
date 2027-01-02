import type {
  ActivityResponse,
  SystemActivityResponse,
  TaskExecution,
  SharedContextSettings,
  SharedContextUpdateResult,
  SharedSkillMode,
  ScheduledTask,
  ScheduledTaskSummary,
  AutomationDefinition,
  DecisionActiveUpdate,
  DecisionFilter,
  DecisionProfileCreate,
  DecisionProfileUpdate,
  DecisionModelListInput,
  DecisionModelListResult,
  DecisionModelSettings,
  DecisionModelTestResult,
  DecisionModelUpdate,
  AutomationRunReceipt,
  ScheduledTaskSettings,
  ScheduledTaskCondition,
  AiSettingsState,
  ApiErrorKind,
  ArtifactUploadResponse,
  AuthenticatedBinary,
  RevalidatedBinaryResult,
  BackendKind,
  BackendModelEntry,
  BackendUsageSummary,
  BranchEntry,
  ClientInfo,
  ConversationInteraction,
  ConversationMessage,
  ConversationSnapshot,
  ConversationSyncResponse,
  ConversationSyncUnchanged,
  TimelineCursor,
  TimelinePage,
  TimelineWorkPage,
  ConversationSummary,
  ConversationTurn,
  DevicePairResponse,
  FileContentResponse,
  FileEditContent,
  FileListResponse,
  FileMutation,
  FileRef,
  FileSearchResponse,
  FileSource,
  WritableFileSource,
  ForkBoundary,
  ForkIntent,
  ForkResponse,
  GitCommitListResponse,
  GitDiffResponse,
  GitStatusResponse,
  ProjectRoot,
  ProjectSummary,
  ProviderManagementState,
  ProviderPermissionView,
  OpencodeLoginOption,
  ProviderOperation,
  ProviderOperationSummary,
  ReasoningEffort,
  SendRequestStatusResponse,
  UnifiedUsageResponse,
  UsageWindow
} from "./types";
import { BACKEND_DISPLAY_ORDER } from "./types";
import type {
  BotUsageAnalyticsResponse,
  SkillUsageAnalyticsQuery,
  SkillUsageAnalyticsResponse,
  ThreadUsageAnalyticsDetailResponse,
  ThreadUsageAnalyticsListResponse,
  ThreadUsageAnalyticsQuery,
  UsageAnalyticsQuery,
  UsageAnalyticsSummaryResponse
} from "./usageAnalytics";

export const MAX_BINARY_BYTES = 25 * 1024 * 1024;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    chunk +=
      BASE64_ALPHABET[(n >> 18) & 63] +
      BASE64_ALPHABET[(n >> 12) & 63] +
      BASE64_ALPHABET[(n >> 6) & 63] +
      BASE64_ALPHABET[n & 63];
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = "";
    }
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    chunk += `${BASE64_ALPHABET[(n >> 18) & 63]}${BASE64_ALPHABET[(n >> 12) & 63]}==`;
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    chunk += `${BASE64_ALPHABET[(n >> 18) & 63]}${BASE64_ALPHABET[(n >> 12) & 63]}${BASE64_ALPHABET[(n >> 6) & 63]}=`;
  }
  parts.push(chunk);
  return parts.join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampPercent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
}

function readPercent(source: Record<string, unknown>): number | null {
  for (const key of ["usedPercent", "utilizationPercent", "percentUsed", "percent", "utilization"]) {
    const pct = clampPercent(source[key]);
    if (pct !== null) return pct;
  }
  const remaining = clampPercent(source.remainingPercent);
  return remaining !== null ? 100 - remaining : null;
}

function readString(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** Normalizes a backend usage payload into explicit windows. Unknown shapes yield no windows. */
export function normalizeUsageWindows(usage: unknown): UsageWindow[] {
  if (!isRecord(usage)) return [];
  const rawWindows = Array.isArray(usage.windows) ? usage.windows : null;
  if (rawWindows) {
    return rawWindows.filter(isRecord).map((w, idx) => ({
      label: readString(w, ["label", "name", "window", "id"]) ?? `#${idx + 1}`,
      usedPercent: readPercent(w),
      ...(typeof w.quotaGroupId === "string" || w.quotaGroupId === null ? { quotaGroupId: w.quotaGroupId } : {}),
      ...(typeof w.quotaGroupLabel === "string" || w.quotaGroupLabel === null ? { quotaGroupLabel: w.quotaGroupLabel } : {}),
      ...(typeof w.bucketId === "string" || w.bucketId === null ? { bucketId: w.bucketId } : {}),
      ...(typeof w.durationMinutes === "number" || w.durationMinutes === null ? { durationMinutes: w.durationMinutes } : {}),
      resetsAt: readString(w, ["resetsAt", "resetAt"]),
      ...(typeof w.resetsText==="string"&&w.resetsText?{resetsText:w.resetsText}:{})
    }));
  }
  const usedPercent = readPercent(usage);
  const resetsAt = readString(usage, ["resetsAt", "resetAt"]);
  if (usedPercent === null && resetsAt === null) return [];
  return [{ label: readString(usage, ["label", "window"]) ?? "current", usedPercent, resetsAt }];
}

function isBackendKind(value: unknown): value is BackendKind {
  return typeof value === "string" && (BACKEND_DISPLAY_ORDER as readonly string[]).includes(value);
}

export function normalizeUnifiedUsage(raw: unknown, backends: readonly BackendKind[]): UnifiedUsageResponse {
  const root = isRecord(raw) ? raw : {};
  const fetchedAt = typeof root.fetchedAt === "string" ? root.fetchedAt : new Date().toISOString();
  const byBackend = new Map<BackendKind, Record<string, unknown>>();
  if (Array.isArray(root.backends)) {
    for (const entry of root.backends) {
      if (isRecord(entry) && isBackendKind(entry.backend)) byBackend.set(entry.backend, entry);
    }
  } else if (isRecord(root.backends)) {
    for (const [key, entry] of Object.entries(root.backends)) {
      if (isBackendKind(key) && isRecord(entry)) byBackend.set(key, entry);
    }
  }
  const ordered = BACKEND_DISPLAY_ORDER.filter((b) => backends.includes(b));
  return {
    fetchedAt,
    backends: ordered.map((backend): BackendUsageSummary => {
      const entry = byBackend.get(backend);
      if (!entry) {
        return { backend, available: false, windows: [], fetchedAt: null, error: "not_reported" };
      }
      const windows = normalizeUsageWindows(entry.windows ? entry : entry.usage ?? entry);
      const available = typeof entry.available === "boolean" ? entry.available : windows.length > 0;
      return {
        backend,
        ...(typeof entry.configured === "boolean" ? { configured: entry.configured } : {}),
        available,
        windows,
        ...(typeof entry.accountScopeId==="string" && /^[a-f0-9]{64}$/.test(entry.accountScopeId)?{accountScopeId:entry.accountScopeId}:{}),
        fetchedAt: readString(entry, ["fetchedAt", "updatedAt"]),
        error: readString(entry, ["error", "reason"])
      };
    })
  };
}

export class NexusApiError extends Error {
  constructor(
    public readonly kind: ApiErrorKind,
    message: string,
    public readonly statusCode?: number,
    public readonly code?: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "NexusApiError";
  }
}

/** Schedule UI read models are projections of the canonical Automation DTO.
 * List responses never hydrate prompts or executable probe bodies. */
function scheduledTaskSummary(def:AutomationDefinition):ScheduledTaskSummary {
  if(def.trigger.kind!=="schedule"||def.action.kind!=="agent"||def.action.target.kind==="fork")
    throw new NexusApiError("unavailable","Not an agent schedule");
  return {id:def.id,name:def.name,enabled:def.enabled,schedule:def.trigger.schedule,deleteAfterRun:def.trigger.deleteAfterRun,
    conversationId:def.conversationId??(def.action.target.kind==="conversation"?def.action.target.conversationId:null),
    target:def.action.target,disabledBy:def.disabledBy??null,
    conditional:Boolean(def.conditional),running:def.running,nextRunAtMs:def.nextRunAtMs,
    lastRunAtMs:def.lastRunAtMs,lastStatus:def.lastDispatchStatus,configVersion:def.revision};
}
function scheduledTaskDetail(def:AutomationDefinition):ScheduledTask {
  if(def.action.kind!=="agent"||typeof def.action.prompt!=="string")
    throw new NexusApiError("unavailable","The host did not return the schedule instructions");
  return {...scheduledTaskSummary(def),message:def.action.prompt,probe:def.filter?.probe??null,condition:def.filter?.condition??null,
    decision:def.filter?.decision??null};
}

/** Only a first submission with an explicit pre-acceptance rejection can be
 * restored without an ambiguity warning. Missing GET receipts, transport errors,
 * malformed successes and conflicting request identities never prove non-delivery.
 */
export function isDefiniteSubmissionRejection(error:unknown):boolean{
  return error instanceof NexusApiError&&Boolean(error.code)&&
    ([400,401,403,404,409,413,422].includes(error.statusCode??0)||
      error.statusCode===503&&["backend_models_unavailable","backend_default_model_unverified"].includes(error.code!))&&
    !["client_request_id_conflict","send_reservation_conflict","native_fork_unconfirmed"].includes(error.code!);
}

export function sendReceiptDisposition(receipt:Pick<SendRequestStatusResponse,"status">&Partial<Pick<SendRequestStatusResponse,"abandoned">>){
  if(receipt.status==="uncertain"&&receipt.abandoned)return "abandoned" as const;
  return receipt.status;
}

function validateSendReceipt<T>(receipt:T,conversationId:string,requestId?:string):T{
  const value=receipt as Partial<SendRequestStatusResponse>|null;
  if(!value||value.conversationId!==conversationId||
    requestId!==undefined&&value.clientRequestId!==requestId||
    !["accepted","reserved","uncertain","rejected"].includes(value.status??"")||
    requestId!==undefined&&typeof value.abandoned!=="boolean"){
    throw new NexusApiError("uncertain","Invalid send receipt");
  }
  return receipt;
}

export function validateServerOrigin(rawOrigin: string, options: { allowLoopbackHttp?: boolean } = {}): string {
  const trimmed = rawOrigin.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new NexusApiError("validation", "Invalid server URL");
  }
  const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(options.allowLoopbackHttp && isLoopback && url.protocol === "http:")) {
    throw new NexusApiError("tls", "HTTPS origin is required");
  }
  if (url.username || url.password) {
    throw new NexusApiError("validation", "Origin must not embed credentials");
  }
  return url.origin;
}

function classifyHttpStatus(status: number, bodyError?: string): ApiErrorKind {
  if (bodyError === "native_fork_unconfirmed") return "uncertain";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  if (status === 409) return "conflict";
  if (status === 413 || status === 429) return "limit";
  if (status === 501) return "unsupported";
  if (status === 400 || status === 422) return "validation";
  if (bodyError && /uncertain/i.test(bodyError)) return "uncertain";
  return "unavailable";
}

export function isRedirectResponse(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

export interface NexusApiClientOptions {
  origin: string;
  token?: string;
  onUnauthorized?: () => void;
  fetchImpl?: typeof fetch;
  allowLoopbackHttp?: boolean;
  /**
   * Opts into `If-None-Match` revalidation of polling JSON reads, with an in-memory
   * cache scoped to this paired identity. Omitted: every request is unconditional.
   */
  conditionalGet?: { serverId: string; deviceId: string; authGeneration: number };
}

const MAX_CACHED_RESPONSES = 128;
/** Reads for which the Host emits a validator. `/sync` is deliberately absent. */
const CONDITIONAL_GET_PATH =
  /^\/api\/(?:client\/info|system\/activity|automation\/definitions|conversations\/navigation|conversations\/[^/]+\/branches|bots\/(?!needs-you$)[^/]+(?:\/work-threads)?)$/;

interface CachedResponse {
  etag: string;
  body: unknown;
}

function fileEndpoint(source: FileSource) {
  const project = (id: string) => "/api/projects/" + encodeURIComponent(id);
  if (source.kind === "project") return { base: project(source.projectId) + "/files", rootId: source.rootId };
  if (source.kind === "thread") return {base:"/api/conversations/"+encodeURIComponent(source.conversationId)+"/files",rootId:source.rootId};
  const parent = source.kind === "repository-skill" ? project(source.projectId) + "/context/" + encodeURIComponent(source.checkoutRootId) : "/api/context/shared";
  return { base: parent + "/skills/" + encodeURIComponent(source.kind==="shared-skill"?source.packageId:source.skillName) + "/files", rootId: "primary" };
}

export class NexusApiClient {
  public readonly origin: string;
  private readonly token: string | undefined;
  private readonly onUnauthorized: (() => void) | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly cacheScope: string | null;
  private readonly responseCache = new Map<string, CachedResponse>();
  /** Bumped on every clear so that an in-flight read cannot repopulate the cache. */
  private cacheGeneration = 0;

  constructor(options: NexusApiClientOptions) {
    this.origin = validateServerOrigin(options.origin, {
      allowLoopbackHttp: options.allowLoopbackHttp
    });
    this.token = options.token;
    this.onUnauthorized = options.onUnauthorized;
    this.fetchFn = options.fetchImpl ?? fetch;
    const scope = options.conditionalGet;
    this.cacheScope = scope
      ? JSON.stringify([this.origin, scope.serverId, scope.deviceId, scope.authGeneration])
      : null;
  }

  /** Drops cached bodies. Call when the credential behind this client stops being valid. */
  clearResponseCache(): void {
    this.cacheGeneration += 1;
    this.responseCache.clear();
  }

  private unauthorized(): void {
    this.clearResponseCache();
    this.onUnauthorized?.();
  }

  private cacheKey(method: string, pathWithQuery: string): string | null {
    if (this.cacheScope === null || method !== "GET") return null;
    const [path = "", query = ""] = pathWithQuery.split("?", 2);
    if (!CONDITIONAL_GET_PATH.test(path)) return null;
    return `${this.cacheScope} ${path}?${query.split("&").filter(Boolean).sort().join("&")}`;
  }

  private rememberResponse(key: string, entry: CachedResponse): void {
    this.responseCache.delete(key);
    this.responseCache.set(key, entry);
    if (this.responseCache.size > MAX_CACHED_RESPONSES) {
      this.responseCache.delete(this.responseCache.keys().next().value!);
    }
  }

  private async request<T>(
    method: string,
    pathWithQuery: string,
    options: {
      body?: unknown;
      authenticated?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
      headers?: Record<string, string>;
      /** Set for the single retry after a `304` that had no stored body. */
      unconditional?: boolean;
    } = {}
  ): Promise<T> {
    const authenticated = options.authenticated ?? true;
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...options.headers
    };
    if (authenticated && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const cacheKey = authenticated ? this.cacheKey(method, pathWithQuery) : null;
    const generation = this.cacheGeneration;
    const cached = cacheKey !== null && !options.unconditional ? this.responseCache.get(cacheKey) : undefined;
    if (cached) headers["If-None-Match"] = cached.etag;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
    const abort=()=>controller.abort();
    if(options.signal?.aborted)abort();else options.signal?.addEventListener("abort",abort,{once:true});

    let response: Response;
    try {
      response = await this.fetchFn(`${this.origin}${pathWithQuery}`, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        redirect: "manual",
        signal: controller.signal
      });
    } catch (error) {
      clearTimeout(timer);
      if (error instanceof Error && error.name === "AbortError") {
        throw new NexusApiError("uncertain", "Request timed out; delivery status is uncertain");
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (/certificate|ssl|tls/i.test(msg)) {
        throw new NexusApiError("tls", `TLS verification failed: ${msg}`);
      }
      throw new NexusApiError("network", `Network error: ${msg}`);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort",abort);
    }

    // A 304 sits in the 3xx range but revalidates our own stored body; handle it first.
    if (cacheKey !== null && response.status === 304) {
      if (cached && generation === this.cacheGeneration) {
        this.rememberResponse(cacheKey, cached);
        return cached.body as T;
      }
      if (!options.unconditional) return this.request<T>(method, pathWithQuery, { ...options, unconditional: true });
      throw new NexusApiError("unavailable", "The host revalidated a response that is not cached", 304);
    }

    // Never follow cross-origin redirects with credentials.
    if (isRedirectResponse(response)) {
      throw new NexusApiError("tls", "Unexpected redirect rejected for security", response.status, "redirect_blocked");
    }

    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const code = typeof parsed?.error === "string" ? parsed.error : undefined;
      const msg = typeof parsed?.message === "string" ? parsed.message : code ?? `HTTP ${response.status}`;
      const kind = classifyHttpStatus(response.status, code);
      if (response.status === 401 && authenticated) {
        this.unauthorized();
      }
      throw new NexusApiError(kind, msg, response.status, code, parsed ?? text);
    }

    if (cacheKey !== null && generation === this.cacheGeneration) {
      const etag = response.headers.get("etag");
      if (etag && parsed) this.rememberResponse(cacheKey, { etag, body: parsed });
      else this.responseCache.delete(cacheKey);
    }

    return (parsed ?? {}) as T;
  }

  pairDevice(input: {
    serverId: string;
    code: string;
    deviceName: string;
    origin?: string;
    platform?: "ios" | "android" | "other";
  }): Promise<DevicePairResponse> {
    return this.request<DevicePairResponse>("POST", "/api/devices/pair", {
      body: input,
      authenticated: false
    });
  }

  getServerIdentity(signal?:AbortSignal):Promise<{serverId:string}> {
    return this.request("GET","/api/devices/server-identity",{authenticated:false,signal});
  }

  getClientInfo(signal?:AbortSignal): Promise<ClientInfo> {
    return this.request<ClientInfo>("GET", "/api/client/info",{signal});
  }

  getCloudHostLink(signal?:AbortSignal):Promise<import("./cloudNotifications").CloudHostLinkStatus> {
    return this.request("GET","/api/system/host/cloud-notifications",{signal});
  }

  linkCloudHost(input:{origin:string;accountId:string;ticket:string}):Promise<import("./cloudNotifications").CloudHostLinkStatus> {
    return this.request("POST","/api/system/host/cloud-notifications",{body:input});
  }

  setCloudNotificationContext(accountId:string,includeNotificationContext:boolean):Promise<import("./cloudNotifications").CloudHostLinkStatus> {
    return this.request("PATCH","/api/system/host/cloud-notifications",{body:{accountId,includeNotificationContext}});
  }

  unlinkCloudHost(accountId:string):Promise<import("./cloudNotifications").CloudHostLinkStatus> {
    return this.request("DELETE","/api/system/host/cloud-notifications",{body:{accountId}});
  }

  revokeSelf(): Promise<{ status: string; deviceId: string }> {
    return this.request("DELETE", "/api/devices/me");
  }

  listNavigation(params: {limit?:number;cursor?:string;q?:string;projectId?:string;unassigned?:boolean;archived?:boolean;activity?:boolean;signal?:AbortSignal}={}):Promise<import("./types").NavigationPage> {
    const qs=new URLSearchParams();
    for(const [key,value] of Object.entries(params)){
      if(key!=="signal"&&value!==undefined&&value!==false)qs.set(key,String(value));
    }
    return this.request("GET","/api/conversations/navigation?"+qs.toString(),{signal:params.signal});
  }

  listConversations(params: {
    limit?: number;
    cursor?: string;
    q?: string;
    projectId?: string;
    includeArchived?: boolean;
    order?: "recent" | "created";
    botFilter?: import("./bots").BotFilter;
  } = {}): Promise<{ conversations: ConversationSummary[]; nextCursor: string | null }> {
    const qs = new URLSearchParams();
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);
    if (params.q) qs.set("q", params.q);
    if (params.projectId) qs.set("projectId", params.projectId);
    if (params.includeArchived) qs.set("includeArchived", "true");
    if (params.order) qs.set("order", params.order);
    if (params.botFilter) qs.set("botFilter", params.botFilter);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request("GET", `/api/conversations${suffix}`);
  }

  private botEndpoint(id: string, suffix = ""): string {
    return "/api/bots/" + encodeURIComponent(id) + suffix;
  }
  listBots(signal?: AbortSignal): Promise<{ bots: import("./bots").BotSummary[] }> {
    return this.request("GET", "/api/bots", { signal });
  }
  getBot(id: string, signal?: AbortSignal): Promise<import("./bots").BotDetail> {
    return this.request("GET", this.botEndpoint(id), { signal });
  }
  /** `null` when the Host predates this route. A paired device gets 403 there instead of 404. */
  async listBotWorkThreads(id: string, signal?: AbortSignal): Promise<import("./bots").BotWorkThreadsResponse | null> {
    try {
      return await this.request("GET", this.botEndpoint(id, "/work-threads"), { signal });
    } catch (error) {
      if (error instanceof NexusApiError && (error.code === "device_scope_forbidden"
        || error.kind === "not_found" && error.code !== "bot_not_found")) return null;
      throw error;
    }
  }
  /** `null` when the Host predates this route. A paired device gets 403 there instead of 404. */
  async getBotHomeContents(id: string, signal?: AbortSignal): Promise<import("./bots").BotHomeContents | null> {
    try {
      // Reading the native Skill catalog can start a backend process.
      return await this.request("GET", this.botEndpoint(id, "/home-contents"), { signal, timeoutMs: 60_000 });
    } catch (error) {
      if (error instanceof NexusApiError && (error.code === "device_scope_forbidden"
        || error.kind === "not_found" && error.code !== "bot_not_found")) return null;
      throw error;
    }
  }
  setBotHomeItem(id: string, patch: import("./bots").BotHomeItemPatch): Promise<{ bot: import("./bots").Bot }> {
    return this.request("PATCH", this.botEndpoint(id, "/home-contents"), { body: patch });
  }
  updateBot(id: string, patch: import("./bots").BotPatch): Promise<{ bot: import("./bots").Bot }> {
    return this.request("PATCH", this.botEndpoint(id), { body: patch });
  }
  pauseBot(id: string): Promise<{ bot: import("./bots").Bot }> {
    return this.request("POST", this.botEndpoint(id, "/pause"), { body: {} });
  }
  resumeBot(id: string): Promise<{ bot: import("./bots").Bot }> {
    return this.request("POST", this.botEndpoint(id, "/resume"), { body: {} });
  }
  stopAllBot(id: string): Promise<import("./bots").BotStopResult> {
    return this.request("POST", this.botEndpoint(id, "/stop-all"), { body: {}, timeoutMs: 60_000 });
  }
  deleteBot(id: string): Promise<import("./bots").BotDeleteResult> {
    return this.request("DELETE", this.botEndpoint(id), { timeoutMs: 60_000 });
  }
  resetBotHome(id: string, expectedHomeConversationId?: string): Promise<{ homeConversationId: string }> {
    return this.request("POST", this.botEndpoint(id, "/reset-home"), { body: { expectedHomeConversationId }, timeoutMs: 60_000 });
  }
  /** This Bot's Home is on screen; its reports count as read. `passive` marks a refresh
   * of an already open Home, which does not show the person is still there. */
  /** `unreadFrom` is where the unread replies started before this visit. Older Hosts return only `seen`. */
  markBotSeen(id: string, passive = false): Promise<{ seen: true; lastReadMessageId?: number | null; unreadFrom?: import("./bots").BotUnreadFrom | null }> {
    return this.request("POST", this.botEndpoint(id, "/seen"), { body: passive ? { passive } : {} });
  }
  setBotPreferences(id: string, preferences: import("./bots").BotPreferences): Promise<{ bot: import("./bots").Bot }> {
    return this.request("POST", this.botEndpoint(id, "/preferences"), { body: preferences });
  }
  undoBotMemory(id: string): Promise<{ undone: true }> {
    return this.request("POST", this.botEndpoint(id, "/memory/undo"), { body: {} });
  }
  answerBotAsk(botId: string, askId: string, answer: string): Promise<import("./bots").BotAskAnswer> {
    return this.request("POST", this.botEndpoint(botId, "/asks/" + encodeURIComponent(askId) + "/answer"), { body: { answer } });
  }
  dismissBotAsk(botId: string, askId: string): Promise<{ ask: { id: string; state: string } }> {
    return this.request("POST", this.botEndpoint(botId, "/asks/" + encodeURIComponent(askId) + "/dismiss"), { body: {} });
  }
  listBotNeedsYou(botId?: string, signal?: AbortSignal): Promise<import("./bots").BotNeedsYou> {
    return this.request("GET", "/api/bots/needs-you" + (botId === undefined ? "" : "?botId=" + encodeURIComponent(botId)), { signal });
  }

  /** Pass `compact` only to a Host that advertises `capabilities.activityCompact`. */
  getSystemActivity(signal?:AbortSignal,options:{compact?:boolean}={}): Promise<SystemActivityResponse> {
    return this.request("GET", "/api/system/activity?mode=live"+(options.compact?"&view=compact":""),{signal});
  }
  getTaskExecution(id:string,signal?:AbortSignal):Promise<TaskExecution> {
    return this.request("GET",`/api/system/activity/tasks/${encodeURIComponent(id)}`,{signal});
  }
  listTaskExecutions(before?:{createdAt:string;id:string},signal?:AbortSignal):Promise<{tasks:import("./types").TaskExecution[];next:{createdAt:string;id:string}|null}>{
    const query=new URLSearchParams({limit:"30"});
    if(before){query.set("beforeCreatedAt",before.createdAt);query.set("beforeId",before.id);}
    return this.request("GET","/api/system/activity/tasks?"+query.toString(),{signal});
  }
  getTaskExecutionLogs(id:string,tail=120,signal?:AbortSignal):Promise<{content:string;truncated:boolean}> {
    return this.request("GET",`/api/system/activity/tasks/${encodeURIComponent(id)}/logs?tail=${tail}`,{signal});
  }
  cancelTaskExecution(id:string):Promise<{status:"requested";task:TaskExecution}>{
    return this.request("POST",`/api/system/activity/tasks/${encodeURIComponent(id)}/cancel`,{body:{}});
  }
  getActivityHistory(beforeId?:number,signal?:AbortSignal):Promise<{history:SystemActivityResponse["history"];nextBeforeId?:number|null}>{
    return this.request("GET", `/api/system/activity?mode=history${beforeId?`&beforeId=${beforeId}`:""}`,{signal});
  }
  listPrompts(location:import("./types").ContextLocation,signal?:AbortSignal):Promise<import("./types").PromptCatalog>{
    return this.request("GET",this.definitionEndpoint("prompt",location),{signal});
  }

  private definitionEndpoint(kind:import("./types").ContextDefinitionKind,location:import("./types").ContextLocation,entry?:{scope:import("./types").PromptScope;name:string}):string {
    const qs=new URLSearchParams({
      scope:entry?.scope??(location.kind==="shared"?"shared":"repo"),
      ...(entry?{name:entry.name}:{}),
      ...(location.kind==="repository"?{projectId:location.projectId,rootId:location.rootId}:{})
    });
    return "/api/context/"+kind+"s"+(entry?"/entry":"")+"?"+qs.toString();
  }

  getPrompt(location:import("./types").ContextLocation,scope:import("./types").PromptScope,name:string,signal?:AbortSignal):Promise<import("./types").PromptDetail>{
    return this.request("GET",this.definitionEndpoint("prompt",location,{scope,name}),{signal});
  }

  savePrompt(location:import("./types").ContextLocation,scope:"repo"|"user",name:string,content:string,expectedRevision:string|null):Promise<import("./types").PromptDetail>{
    return this.request("PUT",this.definitionEndpoint("prompt",location,{scope,name}),{body:{content,expectedRevision},timeoutMs:60000});
  }

  deletePrompt(location:import("./types").ContextLocation,scope:"repo"|"user",name:string,expectedRevision:string):Promise<{status:"deleted";publication:"current"}>{
    return this.request("DELETE",this.definitionEndpoint("prompt",location,{scope,name}),{body:{expectedRevision,confirm:true},timeoutMs:60000});
  }

  listSubagents(location:import("./types").ContextLocation,signal?:AbortSignal):Promise<import("./types").SubagentCatalog>{
    return this.request("GET",this.definitionEndpoint("subagent",location),{signal});
  }
  getSubagent(location:import("./types").ContextLocation,scope:import("./types").PromptScope,name:string,signal?:AbortSignal):Promise<import("./types").SubagentDetail>{
    return this.request("GET",this.definitionEndpoint("subagent",location,{scope,name}),{signal});
  }
  saveSubagent(location:import("./types").ContextLocation,scope:"repo"|"user",name:string,metadata:import("./types").SubagentMetadata,instructions:string,expectedRevision:string|null):Promise<import("./types").SubagentDetail>{
    return this.request("PUT",this.definitionEndpoint("subagent",location,{scope,name}),{body:{metadata,instructions,expectedRevision},timeoutMs:60000});
  }
  deleteSubagent(location:import("./types").ContextLocation,scope:"repo"|"user",name:string,expectedRevision:string):Promise<{status:"deleted"}>{
    return this.request("DELETE",this.definitionEndpoint("subagent",location,{scope,name}),{body:{expectedRevision,confirm:true},timeoutMs:60000});
  }

  private skillCatalogEndpoint(location:import("./types").ContextLocation):string {
    return location.kind==="shared"?"/api/context/shared/skills":
      `/api/projects/${encodeURIComponent(location.projectId)}/context/${encodeURIComponent(location.rootId)}/skills`;
  }

  async createSkill(location:import("./types").ContextLocation,input:import("./types").SkillCreation):Promise<import("./types").SkillPackageResult>{
    const result=await this.request<import("./types").SkillPackageResult>("POST",this.skillCatalogEndpoint(location),{body:input,timeoutMs:60000});
    if(result.name!==input.name||(location.kind==="shared"&&typeof result.context?.published!=="boolean"))
      throw new NexusApiError("uncertain","Skill creation result could not be confirmed");
    return result;
  }

  getSkillPackage(location:import("./types").ContextLocation,name:string,signal?:AbortSignal):Promise<import("./types").SkillPackageInfo>{
    return this.request("GET",this.skillCatalogEndpoint(location)+"/"+encodeURIComponent(name)+"/package",{signal});
  }

  async deleteSkill(location:import("./types").ContextLocation,name:string,expectedRevision:string):Promise<import("./types").SkillPackageResult>{
    const result=await this.request<import("./types").SkillPackageResult>("DELETE",this.skillCatalogEndpoint(location)+"/"+encodeURIComponent(name)+"/package",{body:{expectedRevision,confirm:true},timeoutMs:60000});
    if(location.kind==="shared"?(result.packageId!==name||typeof result.context?.published!=="boolean"):result.name!==name)
      throw new NexusApiError("uncertain","Skill removal result could not be confirmed");
    return result;
  }

  previewExternalSkills(source:import("./types").ExternalSkillSource):Promise<import("./types").ExternalSkillPreview>{
    return this.request("POST","/api/context/shared/skills/external/preview",{body:source,timeoutMs:120000});
  }
  applyExternalSkills(input:import("./types").ExternalSkillApply):Promise<import("./types").ExternalSkillResult>{
    return this.request("POST","/api/context/shared/skills/external/apply",{body:input,timeoutMs:120000});
  }
  uninstallExternalSkill(name:string,expectedRevision:string):Promise<import("./types").ExternalSkillResult>{
    return this.request("POST","/api/context/shared/skills/external/uninstall",{body:{name,expectedRevision,confirm:true},timeoutMs:60000});
  }

  publishSharedSkills():Promise<{context:import("./types").SkillPublication}>{
    return this.request("POST","/api/context/shared/skills/publish",{timeoutMs:60000,body:{}});
  }

  private hookEndpoint(location:import("./types").ContextLocation,suffix=""):string{
    return "/api/context/hooks"+suffix+(location.kind==="repository"?"?"+new URLSearchParams({projectId:location.projectId,rootId:location.rootId}).toString():"");
  }
  listHooks(location:import("./types").ContextLocation,signal?:AbortSignal):Promise<import("./types").HookCatalog>{
    return this.request("GET",this.hookEndpoint(location),{signal});
  }
  requestHookAccess(location:import("./types").ContextLocation):Promise<import("./types").HookAccessStatus>{
    return this.request("POST",this.hookEndpoint(location,"/access/request"),{body:{confirm:true}});
  }
  closeHookAccess(location:import("./types").ContextLocation):Promise<import("./types").HookAccessStatus>{
    return this.request("DELETE",this.hookEndpoint(location,"/access/request"));
  }
  createHook(location:import("./types").ContextLocation,input:import("./types").HookCreateInput):Promise<import("./types").HookSourceMutation>{
    return this.request("POST",this.hookEndpoint(location),{body:input});
  }
  saveHookFile(location:import("./types").ContextLocation,id:string,input:import("./types").HookSourceEditInput):Promise<import("./types").HookSourceMutation>{
    return this.request("PUT",this.hookEndpoint(location,"/"+encodeURIComponent(id)+"/source"),{body:input});
  }
  getHookSource(location:import("./types").ContextLocation,id:string,signal?:AbortSignal):Promise<import("./types").HookSource>{
    return this.request("GET",this.hookEndpoint(location,"/"+encodeURIComponent(id)+"/source"),{signal});
  }
  approveHook(location:import("./types").ContextLocation,id:string,expectedRevision:string,expectedDigest:string,backends:import("./types").BackendKind[]):Promise<import("./types").HookCatalog>{
    return this.request("POST",this.hookEndpoint(location,"/"+encodeURIComponent(id)+"/approve"),{body:{expectedRevision,expectedDigest,backends,confirm:true}});
  }
  setHookEnabled(location:import("./types").ContextLocation,id:string,expectedRevision:string,backend:import("./types").BackendKind,enabled:boolean):Promise<import("./types").HookCatalog>{
    return this.request("POST",this.hookEndpoint(location,"/"+encodeURIComponent(id)+"/enablement"),{body:{expectedRevision,backend,enabled,confirm:true}});
  }
  revokeHook(id:string,expectedRevision:string,location:import("./types").ContextLocation={kind:"shared"}):Promise<{revision:string;revoked:boolean}>{
    return this.request("POST",this.hookEndpoint(location,"/"+encodeURIComponent(id)+"/revoke"),{body:{expectedRevision,confirm:true}});
  }
  publishHooks(location:import("./types").ContextLocation,expectedRevision:string,onlyBackends?:BackendKind[]):Promise<import("./types").HookPublishResult>{
    return this.request("POST",this.hookEndpoint(location,"/publish"),{body:{expectedRevision,confirm:true,onlyBackends},timeoutMs:60000});
  }

  getSharedContextSettings(signal?:AbortSignal,mcpRuntime=false): Promise<SharedContextSettings> {
    return this.request("GET", "/api/context/shared"+(mcpRuntime?"?mcpRuntime=true":""),{signal});
  }
  updateSharedSkill(name:string,input:{expectedRevision:string;mode:SharedSkillMode}):Promise<SharedContextUpdateResult> {
    return this.request("PATCH", `/api/context/shared/skills/${encodeURIComponent(name)}`, {body:input});
  }
  createMcpFromPreset(input:import("./types").McpPresetInput):Promise<SharedContextUpdateResult&{connectionIds:string[];connectionId:string|null}>{
    return this.request("POST","/api/mcp/connections/from-preset",{body:input});
  }
  removeMcpDefinition(id:string,expectedRevision:string):Promise<SharedContextUpdateResult>{
    return this.request("POST",`/api/mcp/connections/${encodeURIComponent(id)}/remove`,{body:{expectedRevision,confirm:true},timeoutMs:45000});
  }
  updateSharedMcp(id:string,input:import("./types").McpEnableInput):Promise<SharedContextUpdateResult> {
    return this.request("PATCH", `/api/mcp/connections/${encodeURIComponent(id)}`, {body:input});
  }
  updateMcpBinding(id:string,backend:import("./types").BackendKind,input:import("./types").McpEnableInput):Promise<SharedContextUpdateResult> {
    return this.request("PATCH", `/api/mcp/connections/${encodeURIComponent(id)}/bindings/${encodeURIComponent(backend)}`, {body:input});
  }
  updateMcpBackend(backend:import("./types").BackendKind,input:import("./types").McpEnableInput):Promise<SharedContextUpdateResult> {
    return this.request("PATCH", `/api/mcp/backends/${encodeURIComponent(backend)}`, {body:input});
  }
  updateNativeMcp(id:string,input:import("./types").McpEnableInput):Promise<SharedContextUpdateResult> {
    return this.request("PATCH", `/api/mcp/native/${encodeURIComponent(id)}`, {body:input});
  }
  startNativeMcpLogin(input:{connectionId:string;backend:import("./types").BackendKind;expectedRevision:string;mode?:import("./types").NativeMcpLoginMode}):Promise<import("./types").NativeMcpLoginView>{
    return this.request("POST","/api/mcp/native/login",{body:input,timeoutMs:30000});
  }
  getNativeMcpLogin(id:string):Promise<import("./types").NativeMcpLoginView>{
    return this.request("GET",`/api/mcp/native/login/${encodeURIComponent(id)}`);
  }
  submitNativeMcpCallback(id:string,callbackUrl:string):Promise<import("./types").NativeMcpLoginView>{
    return this.request("POST",`/api/mcp/native/login/${encodeURIComponent(id)}/callback`,{body:{callbackUrl},timeoutMs:30000});
  }
  cancelNativeMcpLogin(id:string):Promise<import("./types").NativeMcpLoginView>{
    return this.request("POST",`/api/mcp/native/login/${encodeURIComponent(id)}/cancel`,{body:{},timeoutMs:15000});
  }
  setupWorkspace(backend:"codex"|"antigravity"):Promise<{verified:true}>{
    return this.request("POST","/api/mcp/workspace/setup",{body:{backend,confirm:true},timeoutMs:130000});
  }
  changeCodexApps(action:"when_idle"|"cancel"):Promise<{verified:true}|{verified:false;queued:true}|{cancelled:true}>{
    return this.request("POST","/api/mcp/workspace/setup",{body:{backend:"codex",confirm:true,action},timeoutMs:30000});
  }
  getNativeMcpStatus():Promise<{backends:import("./types").NativeMcpBackendStatus[]}>{
    return this.request("GET","/api/mcp/native/status",{timeoutMs:45000});
  }
  getMcpOAuthStatuses():Promise<{items:import("./types").McpOAuthStatusView[]}>{
    return this.request("GET","/api/mcp/oauth/status",{timeoutMs:15000});
  }
  getMcpOAuthStatus(id:string):Promise<import("./types").McpOAuthStatusView>{
    return this.request("GET",`/api/mcp/oauth/${encodeURIComponent(id)}/status`,{timeoutMs:15000});
  }
  startMcpOAuth(id:string):Promise<import("./types").McpOAuthStartResult>{
    return this.request("POST",`/api/mcp/oauth/${encodeURIComponent(id)}/start`,{body:{},timeoutMs:30000});
  }
  completeMcpOAuth(id:string,callbackUrl:string):Promise<import("./types").McpOAuthCompleteResult>{
    return this.request("POST",`/api/mcp/oauth/${encodeURIComponent(id)}/complete`,{body:{callbackUrl},timeoutMs:30000});
  }
  cancelMcpOAuth(id:string):Promise<{connectionId:string;cancelled:boolean}>{
    return this.request("POST",`/api/mcp/oauth/${encodeURIComponent(id)}/cancel`,{body:{},timeoutMs:15000});
  }
  signOutMcpOAuth(id:string):Promise<{connectionId:string;state:"needs_sign_in"}>{
    return this.request("POST",`/api/mcp/oauth/${encodeURIComponent(id)}/sign-out`,{body:{},timeoutMs:15000});
  }
  getHostManagement(signal?:AbortSignal):Promise<import("./types").HostManagement>{
    return this.request("GET","/api/system/host",{signal});
  }
  getProjectRoots(signal?:AbortSignal):Promise<{roots:string[]}>{
    return this.request("GET","/api/system/host/project-roots",{signal});
  }

  updateProjectRoots(expectedRoots:string[],roots:string[]):Promise<{roots:string[]}>{
    return this.request("PUT","/api/system/host/project-roots",{body:{expectedRoots,roots}});
  }

  getHostDevices(signal?:AbortSignal):Promise<import("./types").HostDevices>{
    return this.request("GET","/api/system/host/devices",{signal});
  }
  revokeHostDevice(id:string):Promise<{status:string;deviceId:string}>{
    return this.request("DELETE","/api/system/host/devices/"+encodeURIComponent(id),{body:{confirm:true}});
  }
  setHostPower(input:import("./types").HostPowerIntent&{expectedRevision:number;resume?:boolean}):Promise<import("./types").HostPowerStatus>{
    return this.request("PATCH","/api/system/host/power",{body:input,timeoutMs:45000});
  }
  checkHostUpdate():Promise<unknown>{
    return this.request("POST","/api/system/host/update/check",{body:{},timeoutMs:90000});
  }
  requestHostUpdate(expectedRevision:string,targetRevision:string):Promise<import("./types").HostUpdate>{
    return this.request("POST","/api/system/host/update",{body:{expectedRevision,targetRevision,confirm:true}});
  }
  requestRestart(force = false): Promise<{status:string;requestId:string}> {
    return this.request("POST", "/api/system/activity/restart", {body:{force}});
  }
  listScheduledRuns(params:{jobId?:string;beforeSeq?:number;limit?:number}={},signal?:AbortSignal):Promise<import("./types").ScheduledRunPage>{
    const query=new URLSearchParams();
    if(params.jobId)query.set("jobId",params.jobId);
    if(params.beforeSeq!==undefined)query.set("beforeSeq",String(params.beforeSeq));
    if(params.limit!==undefined)query.set("limit",String(params.limit));
    return this.request("GET","/api/system/activity/runs"+(query.toString()?"?"+query.toString():""),{signal});
  }
  getScheduledRun(id:string,signal?:AbortSignal):Promise<import("./types").ScheduledRun>{
    return this.request("GET","/api/system/activity/runs/"+encodeURIComponent(id),{signal});
  }

  listAutomations(signal?:AbortSignal):Promise<import("./types").AutomationDefinition[]> {
    return this.request("GET","/api/automation/definitions",{signal});
  }
  getAutomation(id:string,signal?:AbortSignal):Promise<import("./types").AutomationDefinition> {
    return this.request("GET","/api/automation/definitions/"+encodeURIComponent(id),{signal});
  }
  setAutomationEnabled(id:string,enabled:boolean,expectedRevision:string):Promise<import("./types").AutomationDefinition> {
    return this.request("PATCH","/api/automation/definitions/"+encodeURIComponent(id),{body:{enabled,expectedRevision}});
  }
  deleteAutomation(id:string,expectedRevision:string):Promise<{status:string}> {
    return this.request("DELETE","/api/automation/definitions/"+encodeURIComponent(id),{body:{expectedRevision}});
  }
  /** Supply one UUID per user intent. Only replay it with the same actor,
   * definition and revision while the Run is retained. Legacy unkeyed calls
   * still work but cannot recover an ambiguous submission by replay. */
  async runAutomation(id:string,expectedRevision:string,clientRequestId?:string):Promise<AutomationRunReceipt> {
    const receipt=await this.request<AutomationRunReceipt>("POST","/api/automation/definitions/"+encodeURIComponent(id)+"/run",{
      body:{expectedRevision,clientRequestId}
    });
    if(receipt.status!=="queued"||typeof receipt.runId!=="string"||!receipt.runId.trim()||
      (clientRequestId!==undefined&&receipt.runId!==clientRequestId)){
      throw new NexusApiError("uncertain","Manual run receipt unconfirmed. Check Run history before retrying.");
    }
    return receipt;
  }
  testAutomation(id:string,expectedRevision:string):Promise<{status:"tested";matched:boolean;exitCode:number}> {
    return this.request("POST","/api/automation/definitions/"+encodeURIComponent(id)+"/test",{body:{expectedRevision},timeoutMs:70_000});
  }
  async listScheduledTasks(target?:string|{conversationId?:string;botId?:string}):Promise<ScheduledTaskSummary[]> {
    const filter=typeof target==="string"?{conversationId:target}:(target??{});
    const query=new URLSearchParams({kind:"schedule",action:"agent",...(filter.conversationId?{conversationId:filter.conversationId}:{}),...(filter.botId?{botId:filter.botId}:{})});
    const definitions=await this.request<AutomationDefinition[]>("GET","/api/automation/definitions?"+query);
    return definitions.map(scheduledTaskSummary);
  }
  async getScheduledTask(id:string):Promise<ScheduledTask> {
    return scheduledTaskDetail(await this.getAutomation(id));
  }
  async createScheduledTask(input:ScheduledTaskSettings&({conversationId:string;botId?:never}|{botId:string;conversationId?:never})):Promise<ScheduledTask> {
    const {name,enabled,schedule,message,deleteAfterRun}=input;
    const target="botId" in input && input.botId
      ? {kind:"bot" as const,botId:input.botId}
      : {kind:"conversation" as const,conversationId:input.conversationId!};
    const definition=await this.request<AutomationDefinition>("POST","/api/automation/definitions",{body:{
      name,enabled,trigger:{kind:"schedule",schedule,deleteAfterRun},
      action:{kind:"agent",target,prompt:message}
    }});
    return scheduledTaskDetail(definition);
  }
  async updateScheduledTask(id:string,input:ScheduledTaskSettings&{expectedConfigVersion:string;condition?:ScheduledTaskCondition|null;decision?:DecisionFilter}):Promise<ScheduledTask> {
    const {name,enabled,schedule,message,deleteAfterRun,expectedConfigVersion,condition,decision}=input;
    // Sent only when edited, so an older Host still accepts the rest of the edit.
    const filter={...(condition!==undefined?{condition}:{}),...(decision?{decision}:{})};
    const definition=await this.request<AutomationDefinition>("PATCH","/api/automation/definitions/"+encodeURIComponent(id),{body:{
      name,enabled,expectedRevision:expectedConfigVersion,trigger:{kind:"schedule",schedule,deleteAfterRun},
      action:{prompt:message},...(Object.keys(filter).length?{filter}:{})
    }});
    return scheduledTaskDetail(definition);
  }
  async setScheduledTaskEnabled(id:string,enabled:boolean,expectedConfigVersion:string):Promise<ScheduledTask> {
    return scheduledTaskDetail(await this.setAutomationEnabled(id,enabled,expectedConfigVersion));
  }
  deleteScheduledTask(id:string,expectedConfigVersion:string):Promise<{status:string}> {
    return this.deleteAutomation(id,expectedConfigVersion);
  }
  testScheduledTask(id:string,expectedConfigVersion:string):Promise<{status:"tested";matched:boolean;exitCode:number}> {
    return this.testAutomation(id,expectedConfigVersion);
  }

  getActivity(limit = 50, cursor?: string): Promise<ActivityResponse> {
    const qs = new URLSearchParams({ view: "activity", limit: String(limit) });
    if (cursor) qs.set("cursor", cursor);
    return this.request("GET", `/api/conversations?${qs.toString()}`);
  }

  createConversation(input: {
    projectId?: string;
    target?: {rootId:string;workingDirectory?:string};
    cwd?:string;
    title?: string;
    aiSettings?: {
      backend?: BackendKind | null;
      model?: string | null;
      reasoningEffort?: ReasoningEffort | null;
    };
  } = {}): Promise<ConversationSummary> {
    return this.request("POST", "/api/conversations", { body: input });
  }

  async createFreshThread(id:string,expectedRevision:number,clientRequestId:string):Promise<{conversation:ConversationSummary;sourceArchived:boolean;requestId:string}>{
    const value=await this.request<{conversation:ConversationSummary;sourceArchived:boolean;requestId:string}>("POST","/api/conversations",{body:{clientRequestId,freshFrom:{conversationId:id,expectedRevision}}});
    if(!value||value.requestId!==clientRequestId||typeof value.sourceArchived!=="boolean"||
      typeof value.conversation?.conversationId!=="string"||!value.conversation.conversationId||value.conversation.conversationId===id)
      throw new Error("Fresh Thread creation receipt unconfirmed.");
    return value;
  }

  getConversation(id: string): Promise<ConversationSummary> {
    return this.request("GET", `/api/conversations/${encodeURIComponent(id)}`);
  }

  patchConversation(
    id: string,
    input: { expectedRevision: number; title?: string | null; pinned?: boolean; archived?: boolean; abandonExecution?:true }
  ): Promise<ConversationSummary> {
    return this.request("PATCH", `/api/conversations/${encodeURIComponent(id)}`, { body: input });
  }

  deleteConversation(id: string, expectedRevision: number): Promise<{status: "deleted"}> {
    return this.request("DELETE", `/api/conversations/${encodeURIComponent(id)}`, {body:{expectedRevision}});
  }

  getSnapshot(id: string,signal?:AbortSignal): Promise<ConversationSnapshot> {
    return this.request("GET", `/api/conversations/${encodeURIComponent(id)}/snapshot?view=timeline`,{signal});
  }

  /** With `extrasRevision`, the Host may omit the extras; see `readConversationSync`. */
  getConversationSync(id: string, after: number,signal?:AbortSignal,extrasRevision?:string): Promise<ConversationSyncResponse|ConversationSyncUnchanged> {
    return this.request(
      "GET",
      `/api/conversations/${encodeURIComponent(id)}/sync?after=${encodeURIComponent(String(after))}&view=timeline`,
      {signal,...(extrasRevision?{headers:{"X-Nexus-Extras-Revision":extrasRevision}}:{})}
    );
  }

  getMessages(id: string, params: { limit?: number; before?: number; around?:number;after?:number } = {},signal?:AbortSignal): Promise<{
    messages: ConversationMessage[];
    turns: ConversationTurn[];
  }> {
    const qs = new URLSearchParams();
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.before) qs.set("before", String(params.before));
    if (params.around) qs.set("around", String(params.around));
    if (params.after) qs.set("after",String(params.after));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request("GET", `/api/conversations/${encodeURIComponent(id)}/messages${suffix}`,{signal});
  }

  getTimeline(id:string,cursor:TimelineCursor={},signal?:AbortSignal):Promise<TimelinePage>{
    const query=new URLSearchParams();
    for(const [key,value] of Object.entries(cursor))if(value!==undefined)query.set(key,String(value));
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/timeline?${query}`,{signal});
  }

  /** Offers the blocks already held. An older Host answers with a full TimelinePage. */
  getTimelineDelta(id:string,cursor:TimelineCursor,known:readonly import("./types").TimelineBlockRef[],signal?:AbortSignal):Promise<TimelinePage|import("./types").TimelineDeltaPage>{
    const query=new URLSearchParams();
    for(const [key,value] of Object.entries(cursor))if(value!==undefined)query.set(key,String(value));
    const headers:Record<string,string>=known.length?{"X-Nexus-Timeline-Blocks":known.map(block=>`${block.id}.${block.digest}`).join(",")}:{};
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/timeline?${query}`,{signal,headers});
  }

  getTimelineWork(id:string,cursor:{first:number;last:number;after?:number;limit?:number},signal?:AbortSignal):Promise<TimelineWorkPage>{
    const query=new URLSearchParams();
    for(const [key,value] of Object.entries(cursor))if(value!==undefined)query.set(key,String(value));
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/timeline/work?${query}`,{signal});
  }

  searchMessages(id:string,q:string,signal?:AbortSignal):Promise<{matches:import("./types").MessageMatch[]}>{
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/search?${new URLSearchParams({q})}`,{signal});
  }

  getInputTarget(id:string,cursor:{before?:number;after?:number}={},signal?:AbortSignal):Promise<{messageId:number|null}>{
    const qs=new URLSearchParams();
    if(cursor.before!==undefined)qs.set("before",String(cursor.before));
    if(cursor.after!==undefined)qs.set("after",String(cursor.after));
    const suffix=qs.toString();
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/input-target${suffix?"?"+suffix:""}`,{signal});
  }

  completeInput(id:string,kind:"file"|"context"|"subagent",query:string,signal?:AbortSignal):Promise<import("./types").ComposerCompletionResult>{
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/completions?${new URLSearchParams({kind,query})}`,{signal});
  }

  getQueue(id:string,signal?:AbortSignal):Promise<import("./types").ConversationQueue>{
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/queue`,{signal});
  }

  async enqueueInput(id:string,input:import("./types").QueueEnqueueRequest):Promise<import("./types").QueueEnqueueReceipt>{
    const receipt=await this.request<import("./types").QueueEnqueueReceipt>("POST",`/api/conversations/${encodeURIComponent(id)}/queue`,{body:input,timeoutMs:30_000});
    return this.confirmQueueReceipt(id,input.clientRequestId,receipt);
  }

  async getQueueRequest(id:string,requestId:string):Promise<import("./types").QueueEnqueueReceipt>{
    const receipt=await this.request<import("./types").QueueEnqueueReceipt>("GET",`/api/conversations/${encodeURIComponent(id)}/queue/requests/${encodeURIComponent(requestId)}`);
    return this.confirmQueueReceipt(id,requestId,receipt);
  }

  private confirmQueueReceipt(id:string,requestId:string,receipt:import("./types").QueueEnqueueReceipt){
    if(receipt?.item?.conversationId!==id||receipt.item.requestId!==requestId||
      !["queued","dispatching","accepted","failed","uncertain","removed"].includes(receipt.item.status)||
      !Number.isSafeInteger(receipt.queue?.revision)||!Array.isArray(receipt.queue?.items))
      throw new NexusApiError("uncertain","Queue registration could not be confirmed");
    return receipt;
  }

  mutateQueue(id:string,input:import("./types").QueueMutation):Promise<import("./types").ConversationQueue>{
    return this.request("PATCH",`/api/conversations/${encodeURIComponent(id)}/queue`,{body:input,timeoutMs:30_000});
  }

  sendMessage(
    id: string,
    input: {
      clientRequestId: string;
      text: string;
      fileRefs?: FileRef[];
      artifactIds?: string[];
      invocations?:import("./types").InvocationRef[];
      intent?: "send" | "steer";

    }
  ): Promise<{
    status: "accepted" | "reserved" | "uncertain" | "rejected";
    conversationId: string;
    threadId?: string;
    turnId?: string;
    mode?: "start" | "steer";
    backend?: BackendKind;
  }> {
    return this.request<{
      status:"accepted"|"reserved"|"uncertain"|"rejected";conversationId:string;
      threadId?:string;turnId?:string;mode?:"start"|"steer";backend?:BackendKind;
    }>("POST", `/api/conversations/${encodeURIComponent(id)}/messages`, {
      body: input,
      timeoutMs: 30_000
    }).then(receipt=>validateSendReceipt(receipt,id));
  }

  getSendRequest(id: string, clientRequestId: string): Promise<SendRequestStatusResponse> {
    return this.request<SendRequestStatusResponse>(
      "GET",
      `/api/conversations/${encodeURIComponent(id)}/send-requests/${encodeURIComponent(clientRequestId)}`
    ).then(receipt=>validateSendReceipt(receipt,id,clientRequestId));
  }

  abortTurn(id: string, turnId: string): Promise<{ status: string; turnId?: string }> {
    return this.request(
      "POST",
      `/api/conversations/${encodeURIComponent(id)}/turns/${encodeURIComponent(turnId)}/abort`
    );
  }


  getModels(backend: BackendKind, signal?: AbortSignal): Promise<{ backend: BackendKind; data: BackendModelEntry[] }> {
    return this.request("GET", `/api/conversations/models?backend=${encodeURIComponent(backend)}`, { signal });
  }

  getSettings(id: string): Promise<AiSettingsState> {
    return this.request("GET", `/api/conversations/${encodeURIComponent(id)}/settings`);
  }

  patchSettings(
    id: string,
    input: {
      expectedRevision: number;
      backend?: BackendKind | null;
      model?: string | null;
      reasoningEffort?: ReasoningEffort | null;
    }
  ): Promise<AiSettingsState> {
    return this.request("PATCH", `/api/conversations/${encodeURIComponent(id)}/settings`, { body: input });
  }

  getInteractionHistory(id:string,params:{kind:"approval"|"question";limit?:number;before?:string;signal?:AbortSignal}):Promise<{interactions:ConversationInteraction[];nextCursor:string|null}> {
    const qs=new URLSearchParams({kind:params.kind,limit:String(params.limit??50)});
    if(params.before)qs.set("before",params.before);
    return this.request("GET",`/api/conversations/${encodeURIComponent(id)}/interactions/history?${qs}`,{signal:params.signal});
  }

  getInteractions(id: string): Promise<{ interactions: ConversationInteraction[] }> {
    return this.request("GET", `/api/conversations/${encodeURIComponent(id)}/interactions`);
  }

  resolveInteraction(
    id: string,
    requestId: string,
    body:
      | { kind: "approval"; decision: "accept" | "decline"; action?: "accept" | "accept_always" | "decline" | "interrupt"; message?: string }
      | { kind: "question"; decision: "answer" | "cancel"; expectedRevision: number; answers?: string[][] }
  ): Promise<Record<string, unknown>> {
    return this.request(
      "POST",
      `/api/conversations/${encodeURIComponent(id)}/interactions/${encodeURIComponent(requestId)}/resolve`,
      { body }
    );
  }

  createFork(
    id: string,
    input: {
      boundary?: ForkBoundary;
      intent: ForkIntent;
      clientRequestId: string;
      aiSettings?: {
        backend?: BackendKind | null;
        model?: string | null;
        reasoningEffort?: ReasoningEffort | null;
      };
      fileRefs?: FileRef[];
      artifactIds?: string[];
      invocations?:import("./types").InvocationRef[];
      target?: {rootId:string;workingDirectory?:string};
      cwd?:string;
    }
  ): Promise<ForkResponse> {
    return this.request("POST", `/api/conversations/${encodeURIComponent(id)}/forks`, { body: input });
  }

  askSideQuestion(id:string,question:string):Promise<{answer:string}>{
    return this.request("POST", `/api/conversations/${encodeURIComponent(id)}/side-questions`, { body: {question}, timeoutMs: 150_000 });
  }

  compactConversation(id:string,clientRequestId:string):Promise<{status:"accepted"}>{
    return this.request("POST", `/api/conversations/${encodeURIComponent(id)}/compact`, { body: {clientRequestId} });
  }

  listBranches(id: string,signal?:AbortSignal): Promise<{ branches: BranchEntry[] }> {
    return this.request("GET", `/api/conversations/${encodeURIComponent(id)}/branches`,{signal});
  }

  goalAction(body: {
    action: "show" | "start" | "pause" | "resume" | "cancel";
    conversationId: string;
    objective?: string;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    return this.request("POST", "/api/goals/current", { body });
  }

  async getBackendUsage(backend: BackendKind): Promise<{
    backend: BackendKind;
    available: boolean;
    usage?: Record<string, unknown>;
    error?: string;
  }> {
    if (backend === "codex") {
      return { backend, available: false, error: "codex_usage_endpoint_unavailable" };
    }
    try {
      const res = await this.request<{ backend: BackendKind; usage: Record<string, unknown> }>(
        "GET",
        `/api/${backend}/usage`
      );
      return { backend, available: true, usage: res.usage };
    } catch (error) {
      return {
        backend,
        available: false,
        error: error instanceof Error ? error.message : "unavailable"
      };
    }
  }

  /**
   * Unified usage across backends. Servers without GET /api/usage (404/501) fall back to the
   * per-backend endpoints; every requested backend is always present with an explicit availability.
   */
  getDecisionModel(signal?:AbortSignal):Promise<DecisionModelSettings> {
    return this.request("GET","/api/decision-model",{signal});
  }
  updateDecisionModel(input:DecisionModelUpdate):Promise<DecisionModelSettings> {
    return this.request("PUT","/api/decision-model",{body:input});
  }
  deleteDecisionModelApiKey():Promise<DecisionModelSettings> {
    return this.request("DELETE","/api/decision-model/api-key");
  }
  createDecisionProfile(input:DecisionProfileCreate):Promise<DecisionModelSettings> {
    return this.request("POST","/api/decision-model/profiles",{body:input});
  }
  updateDecisionProfile(profileId:string,input:DecisionProfileUpdate):Promise<DecisionModelSettings> {
    return this.request("PATCH","/api/decision-model/profiles/"+encodeURIComponent(profileId),{body:input});
  }
  deleteDecisionProfile(profileId:string):Promise<DecisionModelSettings> {
    return this.request("DELETE","/api/decision-model/profiles/"+encodeURIComponent(profileId));
  }
  setActiveDecisionModel(input:DecisionActiveUpdate):Promise<DecisionModelSettings> {
    return this.request("PUT","/api/decision-model/active",{body:input});
  }
  testDecisionModel(profileId?:string):Promise<DecisionModelTestResult> {
    return this.request("POST","/api/decision-model/test",{timeoutMs:40_000,...(profileId?{body:{profileId}}:{})});
  }
  listDecisionModelModels(input?:DecisionModelListInput,signal?:AbortSignal):Promise<DecisionModelListResult> {
    const params=new URLSearchParams();
    if(input?.preset)params.set("preset",input.preset);
    if(input?.baseUrl)params.set("baseUrl",input.baseUrl);
    if(input?.profileId)params.set("profileId",input.profileId);
    const query=params.toString();
    return this.request("GET","/api/decision-model/models"+(query?"?"+query:""),{timeoutMs:40_000,signal});
  }

  async getProviderManagement(signal?:AbortSignal): Promise<ProviderManagementState[]> {
    return this.request("GET", "/api/provider-management", { timeoutMs: 35_000,signal });
  }

  async getProviderPermissions(backend: BackendKind, signal?: AbortSignal): Promise<ProviderPermissionView> {
    return this.request("GET", `/api/provider-management/${encodeURIComponent(backend)}/permissions`, {signal, timeoutMs: 35_000});
  }

  async updateProviderPermissions(backend: BackendKind, revision: string, changes: Record<string,string>): Promise<ProviderPermissionView> {
    return this.request("PUT", `/api/provider-management/${encodeURIComponent(backend)}/permissions`, {body:{revision,changes,confirm:true},timeoutMs:35_000});
  }

  async getOpencodeLoginOptions(): Promise<OpencodeLoginOption[]> {
    return this.request("GET","/api/provider-management/opencode/login-options",{timeoutMs:35_000});
  }
  async startProviderOperation(backend: BackendKind, action: ProviderOperation["action"], selection?: Pick<OpencodeLoginOption,"integrationId"|"methodId">, apiKey?:string): Promise<ProviderOperation> {
    if(apiKey!==undefined&&!this.origin.startsWith("https://"))throw new NexusApiError("tls","API key registration requires HTTPS");
    return this.request("POST", `/api/provider-management/${encodeURIComponent(backend)}/operations`, { body: { action, ...(selection?{selection}:{}), ...(apiKey!==undefined?{apiKey}:{}) } });
  }

  async listProviderOperations(signal?:AbortSignal): Promise<ProviderOperationSummary[]> {
    return this.request("GET", "/api/provider-management/operations",{signal});
  }

  async getProviderOperation(id: string): Promise<ProviderOperation> {
    return this.request("GET", `/api/provider-management/operations/${encodeURIComponent(id)}`);
  }

  async submitProviderCode(id: string, code: string): Promise<ProviderOperation> {
    return this.request("POST", `/api/provider-management/operations/${encodeURIComponent(id)}/code`, { body: { code } });
  }

  async cancelProviderOperation(id: string): Promise<ProviderOperation> {
    return this.request("DELETE", `/api/provider-management/operations/${encodeURIComponent(id)}`);
  }

  async getUnifiedUsage(backends: readonly BackendKind[] = BACKEND_DISPLAY_ORDER,signal?:AbortSignal): Promise<UnifiedUsageResponse> {
    try {
      const raw = await this.request<unknown>("GET", backends.length===1 ? `/api/usage?backend=${encodeURIComponent(backends[0])}` : "/api/usage", { timeoutMs: 45_000,signal });
      return normalizeUnifiedUsage(raw, backends);
    } catch (error) {
      if (!(error instanceof NexusApiError) || (error.kind !== "not_found" && error.kind !== "unsupported")) {
        throw error;
      }
    }
    const ordered = BACKEND_DISPLAY_ORDER.filter((b) => backends.includes(b));
    const results = await Promise.all(ordered.map((b) => this.getBackendUsage(b)));
    const fetchedAt = new Date().toISOString();
    return {
      fetchedAt,
      backends: results.map((r): BackendUsageSummary => {
        const windows = r.available ? normalizeUsageWindows(r.usage) : [];
        return {
          backend: r.backend,
          available: r.available,
          windows,
          fetchedAt: r.available ? fetchedAt : null,
          error: r.error ?? null
        };
      })
    };
  }

  listGitHubItems(projectId:string,kind:import("./types").GitHubItemKind,state:"open"|"closed"|"merged"|"all",page=1,signal?:AbortSignal):Promise<import("./types").GitHubItemPage>{
    return this.request("GET",`/api/projects/${encodeURIComponent(projectId)}/github?kind=${kind}&state=${state}&page=${page}`,{signal,timeoutMs:35000});
  }
  getGitHubItem(projectId:string,kind:import("./types").GitHubItemKind,number:number,signal?:AbortSignal):Promise<import("./types").GitHubItemDetail>{
    return this.request("GET",`/api/projects/${encodeURIComponent(projectId)}/github/${kind}/${number}`,{signal,timeoutMs:65000});
  }
  workOnGitHubItem(projectId:string,kind:import("./types").GitHubItemKind,number:number,requestId:string):Promise<unknown>{
    return this.request("POST",`/api/projects/${encodeURIComponent(projectId)}/github/${kind}/${number}/work`,{body:{requestId},timeoutMs:100000});
  }
  listProjectSkills(projectId:string,checkoutRootId:string,signal?:AbortSignal):Promise<{skills:import("./types").ProjectSkill[];creationToken:string|null}>{
    return this.request("GET",`/api/projects/${encodeURIComponent(projectId)}/context/${encodeURIComponent(checkoutRootId)}/skills`,{signal});
  }

  listProjects(
    signal?: AbortSignal,
    options?: { view?: "summary" | "full"; q?: string }
  ): Promise<{ projects: ProjectSummary[]; deviceProjectRoots: string[]; projectCreation?: { roots: string[] } }> {
    const qs = new URLSearchParams({ view: options?.view ?? "summary" });
    if (options?.q) qs.set("q", options.q);
    return this.request("GET", `/api/projects?${qs.toString()}`, { signal });
  }

  listProjectFolders(params: { path?: string; prefix?: string; cursor?: string; folderName?: string } = {}, signal?: AbortSignal) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, value);
    return this.request<import("./types").ProjectFolderPage>("GET", `/api/project-folders?${query}`, { signal });
  }

  lookupProjectRepository(input: { kind: "git"; url: string } | { kind: "github"; repository: string }, signal?: AbortSignal) {
    return this.request<import("./types").ProjectRepositoryLookup>("POST", "/api/project-repositories/lookup", {
      body: input, signal, timeoutMs: 30_000
    });
  }

  submitProjectCreation(input: import("./types").ProjectCreationRequest, signal?: AbortSignal) {
    return this.request<import("./types").ProjectCreationOperation>("POST", "/api/project-creation/operations", { body: input, signal });
  }

  getProjectCreation(id: string, signal?: AbortSignal) {
    return this.request<import("./types").ProjectCreationOperation>("GET", `/api/project-creation/operations/${encodeURIComponent(id)}`, { signal });
  }

  /** `created` is false when the folder was already registered; the existing project is kept as is. */
  createProject(input: { path: string; name?: string }): Promise<{ project: { id: string; name: string }; created: boolean }> {
    return this.request("POST", "/api/projects", { body: input });
  }

  updateProject(projectId: string, input: { path?: string; name?: string; iconPath?: string | null; pinned?: boolean }): Promise<unknown> {
    return this.request("PATCH", `/api/projects/${encodeURIComponent(projectId)}`, { body: input });
  }

  /** Removes the registration only; the folder and conversations remain. */
  deleteProject(projectId: string): Promise<unknown> {
    return this.request("DELETE", `/api/projects/${encodeURIComponent(projectId)}`);
  }

  listProjectWorktrees(projectId:string,signal?:AbortSignal) {
    return this.request<import("./types").ProjectWorkTargets>("GET",`/api/projects/${encodeURIComponent(projectId)}/worktrees`,{signal});
  }

  submitWorktreeOperation(projectId:string,input:import("./types").WorktreeOperationRequest) {
    const base=`/api/projects/${encodeURIComponent(projectId)}/worktrees`;
    if(input.action==="create"){
      const {action,...body}=input;
      return this.request<unknown>("POST",base,{body,timeoutMs:45000});
    }
    const {requestId,rootId,expectedRevision}=input;
    return this.request<unknown>("DELETE",base+"/"+encodeURIComponent(rootId),{body:{requestId,confirm:true,expectedRevision},timeoutMs:45000});
  }

  getWorktreeOperation(projectId:string,requestId:string,signal?:AbortSignal) {
    return this.request<import("./types").WorktreeOperation>("GET",
      `/api/projects/${encodeURIComponent(projectId)}/worktree-operations/${encodeURIComponent(requestId)}`,{signal});
  }

  listProjectRoots(projectId: string): Promise<{ projectId: string; roots: ProjectRoot[] }> {
    return this.request("GET", `/api/projects/${encodeURIComponent(projectId)}/roots`);
  }

  /** Pages of every Project on the host. */
  listPages(signal?: AbortSignal): Promise<{ projects: import("./types").ProjectPages[] }> {
    return this.request("GET", "/api/pages", { signal });
  }

  listProjectPages(projectId: string, signal?: AbortSignal): Promise<import("./types").ProjectPages> {
    return this.request("GET", `/api/projects/${encodeURIComponent(projectId)}/pages`, { signal });
  }

  readPage(page: import("./types").PageLocation, signal?: AbortSignal): Promise<import("./types").PageContent> {
    const qs = new URLSearchParams({ rootId: page.rootId, path: page.path });
    return this.request("GET", `/api/projects/${encodeURIComponent(page.projectId)}/pages/content?${qs.toString()}`, { signal });
  }

  addPageFolder(folder: import("./types").PageLocation): Promise<{ created: boolean; folder: import("./types").PageFolder }> {
    return this.request("POST", `/api/projects/${encodeURIComponent(folder.projectId)}/page-folders`, { body: { rootId: folder.rootId, path: folder.path } });
  }

  /** Removes the registration only; the files remain. */
  removePageFolder(folder: import("./types").PageLocation): Promise<unknown> {
    const qs = new URLSearchParams({ rootId: folder.rootId, path: folder.path });
    return this.request("DELETE", `/api/projects/${encodeURIComponent(folder.projectId)}/page-folders?${qs.toString()}`);
  }

  listFiles(source: FileSource, relPath = "", signal?: AbortSignal, includeHidden = false): Promise<FileListResponse> {
    const endpoint = fileEndpoint(source);
    const qs = new URLSearchParams({ rootId: endpoint.rootId });
    if (relPath) qs.set("path", relPath);
    if (includeHidden) qs.set("includeHidden", "true");
    return this.request("GET", `${endpoint.base}?${qs.toString()}`,{signal});
  }

  searchFiles(
    source: FileSource,
    query: string,
    mode: "name" | "content" = "name",
    signal?: AbortSignal
  ): Promise<FileSearchResponse> {
    const endpoint = fileEndpoint(source);
    const qs = new URLSearchParams({ rootId: endpoint.rootId, q: query, mode });
    return this.request("GET", `${endpoint.base}/search?${qs.toString()}`, { signal });
  }

  readFileContent(
    source: FileSource,
    relPath: string,
    options: { startLine?: number; endLine?: number; revision?: string; signal?: AbortSignal; revealSensitive?: boolean } = {}
  ): Promise<FileContentResponse> {
    const endpoint = fileEndpoint(source);
    const qs = new URLSearchParams({
      rootId: endpoint.rootId,
      path: relPath
    });
    if (options.startLine) qs.set("startLine", String(options.startLine));
    if (options.endLine) qs.set("endLine", String(options.endLine));
    if (options.revision) qs.set("revision", options.revision);
    return this.request("GET", `${endpoint.base}/content?${qs.toString()}`, {
      signal: options.signal,
      ...(options.revealSensitive && source.kind === "project" ? { headers: { "X-Nexus-Reveal-Sensitive": "true" } } : {})
    });
  }

  getFileDownloadUrl(source: FileSource, relPath: string): string {
    const endpoint = fileEndpoint(source);
    const qs = new URLSearchParams({ rootId: endpoint.rootId, path: relPath });
    return `${this.origin}${endpoint.base}/download?${qs.toString()}`;
  }

  getProjectIconUrl(projectId: string, version?: string | null): string {
    const qs = version ? `?v=${encodeURIComponent(version)}` : "";
    return `${this.origin}/api/projects/${encodeURIComponent(projectId)}/icon${qs}`;
  }

  async readEditableFile(source: WritableFileSource, path: string, rootToken: string, signal?: AbortSignal): Promise<FileEditContent> {
    const endpoint = fileEndpoint(source);
    const qs = new URLSearchParams({ rootId: endpoint.rootId, path, rootToken });
    const result = await this.request<FileEditContent>("GET", `${endpoint.base}/editable?${qs.toString()}`, { signal });
    if (result.path !== path || typeof result.text !== "string" || !/^[0-9a-f]{64}$/.test(result.revision)) {
      throw new NexusApiError("unavailable", "The host did not return editable text");
    }
    return result;
  }

  async mutateFile(source: WritableFileSource, rootToken: string, operation: FileMutation): Promise<{ path: string;context?:import("./types").SkillPublication }> {
    const endpoint = fileEndpoint(source);
    const result = await this.request<{ path: string;context?:import("./types").SkillPublication }>("POST", endpoint.base + "/mutate", {
      body: { ...operation, rootToken, rootId: endpoint.rootId }, timeoutMs: 60_000
    });
    const expected = "destination" in operation ? operation.destination : operation.path;
    if (result.path !== expected || (source.kind==="shared-skill"&&typeof result.context?.published!=="boolean")) throw new NexusApiError("uncertain", "The host did not confirm the file operation");
    return result;
  }

  getGitStatus(projectId: string, rootId = "primary",signal?:AbortSignal): Promise<GitStatusResponse> {
    return this.request(
      "GET",
      `/api/projects/${encodeURIComponent(projectId)}/git/status?rootId=${encodeURIComponent(rootId)}`,{signal}
    );
  }

  getGitDiff(
    projectId: string,
    params: {
      rootId?: string;
      comparison?: "working" | "staged" | "commit";
      path?: string;
      commitSha?: string;
      lineOffset?: number;
      lineLimit?: number;
      revision?: string;
      signal?: AbortSignal;
    } = {}
  ): Promise<GitDiffResponse> {
    const qs = new URLSearchParams({
      rootId: params.rootId ?? "primary",
      comparison: params.comparison ?? "working"
    });
    if (params.path) qs.set("path", params.path);
    if (params.commitSha) qs.set("commitSha", params.commitSha);
    if (params.lineOffset !== undefined) qs.set("lineOffset", String(params.lineOffset));
    if (params.lineLimit !== undefined) qs.set("lineLimit", String(params.lineLimit));
    if (params.revision) qs.set("revision", params.revision);
    return this.request("GET", `/api/projects/${encodeURIComponent(projectId)}/git/diff?${qs.toString()}`, {
      signal: params.signal
    });
  }

  async listGitCommits(projectId: string, rootId = "primary", limit = 30): Promise<GitCommitListResponse> {
    const qs = new URLSearchParams({ rootId, limit: String(limit) });
    const raw = await this.request<{
      rootId: string;
      commits: Array<{
        sha: string;
        shortSha: string;
        subject: string;
        author?: string | null;
        committedAt?: string | null;
        authoredAt?: string | null;
      }>;
    }>("GET", `/api/projects/${encodeURIComponent(projectId)}/git/commits?${qs.toString()}`);
    return {
      rootId: raw.rootId,
      commits: (raw.commits ?? []).map((c) => ({
        sha: c.sha,
        shortSha: c.shortSha,
        subject: c.subject,
        author: c.author ?? null,
        committedAt: c.committedAt ?? c.authoredAt ?? null
      }))
    };
  }

  private async requestAuthenticatedBinary(
    urlOrPath: string,
    options: { fallbackMimeType?: string; maxBytes?: number; signal?: AbortSignal; ifNoneMatch?: string } = {}
  ): Promise<RevalidatedBinaryResult> {
    const maxBytes = options.maxBytes ?? MAX_BINARY_BYTES;
    let target: URL;
    try {
      target = new URL(urlOrPath, `${this.origin}/`);
    } catch {
      throw new NexusApiError("validation", "Invalid content URL");
    }
    if (target.origin !== this.origin) {
      throw new NexusApiError("forbidden", "Refusing to send credentials to a different origin");
    }
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (options.ifNoneMatch) headers["If-None-Match"] = options.ifNoneMatch;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    const abort=()=>controller.abort();
    if(options.signal?.aborted)abort();else options.signal?.addEventListener("abort",abort,{once:true});
    let response: Response;
    try {
      response = await this.fetchFn(target.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal
      });
    } catch (error) {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort",abort);
      const msg = error instanceof Error ? error.message : String(error);
      throw new NexusApiError("network", `Network error: ${msg}`);
    }

    try {
      const etag = response.headers.get("etag")?.trim() || undefined;
      if (options.ifNoneMatch && response.status === 304) {
        return { status: "not_modified", ...(etag ? { etag } : {}) };
      }
      if (isRedirectResponse(response)) {
        throw new NexusApiError("tls", "Unexpected redirect rejected for security", response.status, "redirect_blocked");
      }
      if (!response.ok) {
        if (response.status === 401) this.unauthorized();
        throw new NexusApiError(classifyHttpStatus(response.status), `HTTP ${response.status}`, response.status);
      }
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > maxBytes) {
        controller.abort();
        void response.body?.cancel?.().catch(() => {});
        throw new NexusApiError("limit", "File is too large to preview", 413, "too_large");
      }
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > maxBytes) {
        controller.abort();
        throw new NexusApiError("limit", "File is too large to preview", 413, "too_large");
      }
      const headerMime = (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
      return {
        status: "ok",
        binary: {
          bytes: new Uint8Array(buffer),
          mimeType: headerMime || options.fallbackMimeType || "application/octet-stream",
          sizeBytes: buffer.byteLength,
          ...(etag ? { etag } : {})
        }
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort",abort);
    }
  }

  /**
   * Downloads a same-origin binary with the device token. Cross-origin URLs and redirects are
   * rejected so the Bearer token never leaves the paired origin.
   */
  async fetchAuthenticatedBinary(
    urlOrPath: string,
    options: { fallbackMimeType?: string; maxBytes?: number; signal?: AbortSignal } = {}
  ): Promise<AuthenticatedBinary> {
    const result = await this.requestAuthenticatedBinary(urlOrPath, options);
    if (result.status !== "ok") {
      throw new NexusApiError(classifyHttpStatus(304), "HTTP 304", 304);
    }
    return result.binary;
  }

  /**
   * Revalidates a same-origin binary with the device token and optional `If-None-Match` validator.
   * Returns `{ status: "not_modified" }` only when the authenticated Host confirms `304`.
   */
  revalidateAuthenticatedBinary(
    urlOrPath: string,
    options: { ifNoneMatch?: string; fallbackMimeType?: string; maxBytes?: number; signal?: AbortSignal } = {}
  ): Promise<RevalidatedBinaryResult> {
    return this.requestAuthenticatedBinary(urlOrPath, options);
  }

  isSameOrigin(url: string): boolean {
    try {
      return new URL(url, `${this.origin}/`).origin === this.origin;
    } catch {
      return false;
    }
  }

  uploadArtifact(
    conversationId: string,
    input: { fileName: string; mimeType?: string; contentBase64: string }
  ): Promise<ArtifactUploadResponse> {
    return this.request("POST", `/api/conversations/${encodeURIComponent(conversationId)}/artifacts`, {
      body: input,
      timeoutMs: 60_000
    });
  }

  getArtifactContentUrl(artifactId: string): string {
    return `${this.origin}/api/artifacts/${encodeURIComponent(artifactId)}/content`;
  }

  /** Request only from a Host that advertises `capabilities.artifactThumbnails`. */
  getArtifactThumbnailUrl(artifactId: string, size: 256 | 512 = 512): string {
    return `${this.origin}/api/artifacts/${encodeURIComponent(artifactId)}/thumbnail?size=${size}`;
  }

  private buildUsageAnalyticsParams(query?: UsageAnalyticsQuery & { sort?: string; limit?: number }): string {
    const params = new URLSearchParams();
    if (query?.range) params.set("range", query.range);
    if (query?.from) params.set("from", query.from);
    if (query?.to) params.set("to", query.to);
    if (query?.backend) params.set("backend", query.backend);
    if (query?.projectId) params.set("projectId", query.projectId);
    if (query?.botId) params.set("botId", query.botId);
    if (query?.origin) params.set("origin", query.origin);
    if (query?.sort) params.set("sort", query.sort);
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const encoded = params.toString();
    return encoded ? `?${encoded}` : "";
  }

  getUsageAnalyticsSummary(query?: UsageAnalyticsQuery): Promise<UsageAnalyticsSummaryResponse> {
    return this.request("GET", `/api/monitoring/analytics/summary${this.buildUsageAnalyticsParams(query)}`, {
      timeoutMs: 30_000
    });
  }

  listBotUsageAnalytics(query?: UsageAnalyticsQuery): Promise<BotUsageAnalyticsResponse> {
    return this.request("GET", `/api/monitoring/analytics/bots${this.buildUsageAnalyticsParams(query)}`, {
      timeoutMs: 30_000
    });
  }

  listThreadUsageAnalytics(query?: ThreadUsageAnalyticsQuery): Promise<ThreadUsageAnalyticsListResponse> {
    return this.request("GET", `/api/monitoring/analytics/threads${this.buildUsageAnalyticsParams(query)}`, {
      timeoutMs: 30_000
    });
  }

  getThreadUsageAnalytics(
    conversationId: string,
    query?: UsageAnalyticsQuery
  ): Promise<ThreadUsageAnalyticsDetailResponse> {
    return this.request(
      "GET",
      `/api/monitoring/analytics/threads/${encodeURIComponent(conversationId)}${this.buildUsageAnalyticsParams(query)}`,
      { timeoutMs: 30_000 }
    );
  }

  listSkillUsageAnalytics(query?: SkillUsageAnalyticsQuery): Promise<SkillUsageAnalyticsResponse> {
    const params = new URLSearchParams();
    if (query?.range) params.set("range", query.range);
    if (query?.from) params.set("from", query.from);
    if (query?.to) params.set("to", query.to);
    if (query?.backend) params.set("backend", query.backend);
    if (query?.projectId) params.set("projectId", query.projectId);
    if (query?.scope) params.set("scope", query.scope);
    if (query?.mode) params.set("mode", query.mode);
    if (query?.unusedOnly) params.set("unusedOnly", "true");
    const encoded = params.toString();
    return this.request(
      "GET",
      `/api/monitoring/analytics/skills${encoded ? `?${encoded}` : ""}`,
      { timeoutMs: 30_000 }
    );
  }
}
