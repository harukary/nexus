export type BackendKind = "codex" | "claude" | "antigravity" | "opencode";

export const BACKEND_DISPLAY_ORDER: readonly BackendKind[] = [
  "codex",
  "claude",
  "antigravity",
  "opencode"
];

export const BACKEND_LABELS: Record<BackendKind, { full: string; short: string }> = {
  codex: { full: "Codex", short: "Codex" },
  claude: { full: "Claude Code", short: "Claude" },
  antigravity: { full: "Antigravity", short: "Antigravity" },
  opencode: { full: "OpenCode", short: "OpenCode" }
};

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export type ApiErrorKind =
  | "validation"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "limit"
  | "unsupported"
  | "unavailable"
  | "uncertain"
  | "network"
  | "tls";

export type FileSource =
  | { kind: "project"; projectId: string; rootId: string }
  | { kind: "thread"; conversationId: string; rootId: string }
  | { kind: "repository-skill"; projectId: string; checkoutRootId: string; skillName: string }
  | { kind: "shared-skill"; packageId: string };

// Writability is granted by the host's file capability, not inferred from source kind.
export type WritableFileSource = FileSource;

export type FileMutation =
  | { action: "create-file" | "create-directory"; path: string }
  | { action: "save"; path: string; revision: string; text: string }
  | { action: "move" | "duplicate"; path: string; revision: string; destination: string }
  | { action: "trash"; path: string; revision: string }
  | { action: "upload"; path: string; contentBase64: string };

export interface FileEditContent { path: string; revision: string; text: string }

export interface FileWriteCapabilities {
  rootToken: string;
  move: boolean;
  trash: boolean;
  maxUploadBytes: number;
  entries: Array<{ path: string; revision: string; edit: boolean }>;
}

export interface FileRef {
  kind?: "file" | "directory";
  rootId: string;
  path: string;
  revision?: string;
  startLine?: number;
  endLine?: number;
}

export interface FileCompletionItem {
  kind:"file"|"directory";
  label:string;
  detail:string;
  reference:FileRef;
}
export type InvocationScope="common"|"user"|"repository";
export interface DefinitionInvocationRef {
  kind:"skill"|"prompt";
  scope:InvocationScope;
  id:string;
  name:string;
  revision:string;
}
export type SubagentSelection=
  | {kind:"named";scope:InvocationScope;name:string;revision:string}
  | {kind:"model";settings:WorkerSettings};
export interface SubagentInvocationRef {
  kind:"subagent";
  selection:SubagentSelection;
}
export type InvocationRef=DefinitionInvocationRef|SubagentInvocationRef;
export interface InvocationCompletionItem {
  kind:"skill"|"prompt";
  label:string;
  detail:InvocationScope;
  description:string|null;
  reference:DefinitionInvocationRef;
}
export interface SubagentCompletionItem {
  kind:"subagent";
  label:string;
  detail:string;
  description:string|null;
  reference:SubagentInvocationRef;
  unavailable?:string;
}
export type CompletionItem=FileCompletionItem|InvocationCompletionItem|SubagentCompletionItem;
export type CompletionReference=FileRef|InvocationRef;
export interface ComposerCompletionResult {
  items:CompletionItem[];
  truncated:boolean;
  unavailableBackends?:BackendKind[];
}

export interface PairingQrPayload {
  v: 1;
  type: "nexus-pair";
  serverId: string;
  origin: string;
  code: string;
}

export interface DevicePairResponse {
  deviceId: string;
  deviceName: string;
  platform: "ios" | "android" | "other" | null;
  serverId: string;
  token: string;
  createdAt: string;
}

export interface ClientInfo {
  serverId: string;
  apiVersion: string;
  serverVersion: string;
  actor: { kind: "admin" } | { kind: "device"; deviceId: string; deviceName: string };
  backends: {
    configured: BackendKind[];
    default: BackendKind;
  };
  capabilities: {
    forks: boolean;
    handoff: boolean;
    files: boolean;
    gitDiff: boolean;
    artifacts: boolean;
    goals: boolean;
    usage: boolean;
    push: boolean;
    queue: boolean;
    reviewComments: boolean;
    worktreeCreate: boolean;
    /** Absent from hosts that predate in-Thread search. */
    messageSearch?: boolean;
    /** Absent from hosts that predate resized project icon thumbnails. */
    projectIcon?: boolean;
    /** `GET /api/system/activity?mode=live&view=compact`. */
    activityCompact?: boolean;
    /** `GET /api/artifacts/:id/thumbnail` (macOS Hosts with `sips`). */
    artifactThumbnails?: boolean;
    /** Registered HTML folders (`GET /api/pages`). Absent from hosts that predate Pages. */
    pages?: boolean;
  };
  features: Record<string, boolean>;
}

export interface AiSettingsState {
  effective: {
    backend: BackendKind;
    model: string | null;
    reasoningEffort: ReasoningEffort | null;
  };
  override: {
    backend: BackendKind | null;
    model: string | null;
    reasoningEffort: ReasoningEffort | null;
  };
  revision: number;
}

export interface BackendModelEntry {
  model: string;
  name: string;
  isDefault: boolean;
  quotaGroupId?: string | null;
  reasoningEfforts: Array<{ reasoningEffort: ReasoningEffort; description?: string }>;
}

export interface ConversationTurn {
  conversationId: string;
  current:boolean;
  backendKind: BackendKind;
  backendSessionId: string;
  turnId: string;
  status: "running" | "completed" | "failed" | "interrupted" | "unknown";
  updatedAt: string;
  requestedModel?:string|null;
  requestedEffort?:string|null;
  metadata?:{
    model?:string;effort?:string;contextModel?:string;contextUsedTokens?:number;contextWindowTokens?:number;
    usage?:{scope:"latest_sample"|"turn_total";inputTokens?:number;outputTokens?:number;reasoningTokens?:number;cachedInputTokens?:number;cacheCreationInputTokens?:number;totalTokens?:number};
  }|null;
  workTarget?:ConversationWorkTarget|null;
  handoff?:{sourceConversationId:string;boundarySeq:number;fromBackend:BackendKind|null;meta:Record<string,unknown>;selection:Array<{messageId:number;revision:number;includedChars:number;totalChars:number}>}|null;
}

export type ActivityBucket = "needs_attention" | "running" | "unread" | null;

export type NavigationConversation = Pick<ConversationSummary,"conversationId"|"title"|"createdAt"|"project"|"archivedAt"> & Partial<Pick<ConversationSummary,
  "firstUserMessagePreview"|"lastMessagePreview"|"pinned"|"pendingApprovalCount"|"pendingQuestionCount"|"hasFailedTurn"|"activityBucket"|"latestSeq"|"scheduledTaskCount"|"parentConversationId"|"botId">> & {activeTurn?:Pick<ConversationTurn,"status">|null;terminalTurnSeq?:number|null;
  /** Latest message update, or creation time when empty. Absent from older hosts. */
  lastMessageAt?:string;
  /** Absent from hosts that predate backend icons. */
  backend?:BackendKind;
  /** Only on search results: the message that matched. Absent from older hosts. */
  match?:{messageId:number;snippet:string}};
export interface MessageMatch {messageId:number;direction:string;snippet:string;createdAt:string}
export interface NavigationPage { conversations: NavigationConversation[]; nextCursor: string|null; activityCursor?:number; }

export interface ConversationSummary {
  conversationId: string;
  executionClosedAt:string|null;
  executionHeadSessionId?:string|null;
  title: string | null;
  pinned: boolean;
  archivedAt: string | null;
  attrRevision: number;
  parentConversationId: string | null;
  /** Set on Bot Homes and Bot work Threads. */
  botId?: string | null;
  botRole?: "home" | "work" | null;
  forkMode: "native_fork" | "context_handoff" | "fresh" | null;
  handoffMeta: Record<string, unknown> | null;
  executionHead: {
    backend: BackendKind;
    sessionId: string | null;
  } | null;
  lastMessagePreview: string | null;
  firstUserMessagePreview?: string | null;
  project: { id: string; name: string } | null;
  workingDirectory: string | null;
  activeTurn: ConversationTurn | null;
  aiSettings: AiSettingsState;
  pendingApprovalCount: number;
  pendingQuestionCount: number;
  hasFailedTurn: boolean;
  scheduledTaskCount?: number;
  activityBucket: ActivityBucket;
  latestSeq: number;
  createdAt: string;
  updatedAt: string;
}

export type ScheduledTaskSchedule =
  | {kind:"at";atMs:number}
  | {kind:"every";everySec:number}
  | {kind:"hourly";minute:number;timeZone:string}
  | {kind:"interval";everySec:number;hour:number;minute:number;timeZone:string}
  | {kind:"daily";hour:number;minute:number;timeZone:string}
  | {kind:"weekly";weekday:number;hour:number;minute:number;timeZone:string};

export type ScheduledTaskCondition =
  | {kind:"always"|"command_success"|"stdout_changed"}
  | {kind:"command_exit_code";exitCode:number}
  | {kind:"stdout_contains";value:string}
  | {kind:"stdout_regex";pattern:string;flags?:string};

export type AutomationDisabledBy = "operator" | "bot";

export interface DecisionFilter {enabled:boolean;prompt:string}
export type DecisionPreset="openrouter"|"openai"|"gemini"|"custom";
export interface DecisionModelSettings {
  preset:DecisionPreset;
  baseUrl:string|null;
  effectiveBaseUrl:string|null;
  model:string;
  enabled:boolean;
  apiKeyConfigured:boolean;
  apiKeyHint:string|null;
  /** Why the Host switched the model off by itself. Absent on older Hosts. */
  disabledReason?:"auth_error"|null;
  /** Saved connections. Absent on Hosts that keep only one. The fields above are the active one. */
  activeProfileId?:string|null;
  profiles?:DecisionProfile[];
}
export interface DecisionProfile {
  id:string;
  label:string;
  preset:DecisionPreset;
  baseUrl:string|null;
  apiKeyConfigured:boolean;
  disabledReason:"auth_error"|null;
  savedModels:string[];
}
export interface DecisionProfileCreate {
  label?:string;
  preset:DecisionPreset;
  baseUrl?:string|null;
  model?:string;
  savedModels?:string[];
  apiKey?:string;
}
/** Omitted fields are kept; apiKey null removes the stored key. */
export type DecisionProfileUpdate=Partial<Omit<DecisionProfileCreate,"apiKey">>&{apiKey?:string|null};
export interface DecisionActiveUpdate {
  profileId?:string;
  model?:string;
  enabled?:boolean;
}
export interface DecisionModelUpdate {
  preset:DecisionPreset;
  baseUrl?:string|null;
  model:string;
  enabled:boolean;
  apiKey?:string;
}
export type DecisionModelTestResult={ok:true;trigger:boolean;reason:string}|{ok:false;error:string};
export type DecisionModelListSource="catalog"|"provider";
export type DecisionModelListResult=
  |{ok:true;models:string[];source:DecisionModelListSource}
  |{ok:false;error:string};
export interface DecisionModelListInput {
  preset?:DecisionPreset;
  baseUrl?:string|null;
  profileId?:string;
}

export interface ScheduledTaskSettings {
  name:string;
  enabled:boolean;
  schedule:ScheduledTaskSchedule;
  message:string;
  deleteAfterRun:boolean;
}
export interface ScheduledTaskSummary extends Omit<ScheduledTaskSettings,"message"> {
  id:string;
  conversationId:string|null;
  target:{kind:"conversation";conversationId:string}|{kind:"dedicated"}|{kind:"new_each_run"}|{kind:"bot";botId:string};
  disabledBy?:AutomationDisabledBy|null;
  conditional:boolean;
  running:boolean;
  nextRunAtMs:number|null;
  lastRunAtMs:number|null;
  lastStatus:string|null;
  configVersion:string;
}
export interface ScheduledTask extends ScheduledTaskSummary {
  message:string;
  probe:{kind:"command";command:string;cwd?:string;timeoutSec?:number}|null;
  condition:ScheduledTaskCondition|null;
  decision?:DecisionFilter|null;
}

export type AutomationTrigger =
  | {kind:"schedule";schedule:ScheduledTaskSchedule;deleteAfterRun:boolean}
  | {kind:"event";event:"thread.created"|"input.accepted"|"turn.started"|"turn.completed"|"turn.failed"|"turn.interrupted"|"thread.idle"|"task.completed";idleSeconds?:number};
export type AutomationWorkTarget = "source"|{projectId:string;rootId:string;workingDirectory?:string};
/** A retained manual run was queued, not necessarily started or completed. */
export type AutomationRunReceipt = {status:"queued";runId:string};
export type AutomationDefinition = {
  id:string;name:string;enabled:boolean;disabledBy?:AutomationDisabledBy|null;revision:string;trigger:AutomationTrigger;conversationId?:string|null;
  action:({kind:"agent";target:ScheduledTask["target"]|{kind:"fork"};backend?:BackendKind|"inherit";model?:string;reasoningEffort?:string;prompt?:string;workTarget?:AutomationWorkTarget}
    |{kind:"command";shell:string;timeoutSec:number;script?:string;workTarget:AutomationWorkTarget});
  filter?:{projectIds?:string[];conversationIds?:string[];backends?:BackendKind[];origins?:string[];
    probe?:NonNullable<ScheduledTask["probe"]>;condition?:ScheduledTaskCondition;decision?:DecisionFilter};
  conditional?:boolean;running:boolean;nextRunAtMs:number|null;revisitAtMs?:number|null;lastRunAtMs:number|null;lastDispatchStatus:string|null;
  permissions:{readBody:boolean;manage:boolean;run:boolean;test:boolean};
};

export interface TaskExecution {
  id:string;
  anchorMessageId?:number|null;
  kind?:"background"|"subagent";
  subagent?:{selection:SubagentSelection;settings:WorkerSettings;projectId:string|null}|null;
  finishNotificationAbandonedAt?:string|null;
  finishNotificationAbandonReason?:string|null;
  durationMs?:number|null;
  failureCode?:string|null;
  cancelRequestedAt?:string|null;
  cancelAvailable?:boolean;
  status:"queued"|"running"|"succeeded"|"failed";
  createdAt:string;
  updatedAt:string;
  startedAt:string|null;
  finishedAt:string|null;
  exitCode:number|null;
  conversationId:string|null;
  projectId:string|null;
  goalId:string|null;
  logsAvailable:boolean;
}

/** A live Activity entry. `view=compact` sends only these fields of a `ScheduledRun`. */
export type ScheduledRunSummary = Pick<ScheduledRun,
  "id"|"seq"|"kind"|"jobId"|"jobName"|"mode"|"triggerKind"|"targetKind"|"actionKind"|"state"|"reasonCode"|"taskStatus"|
  "turnStatus"|"turnUpdatedAt"|"startedAtMs"|"finishedAtMs"|"conversationId"|"anchorMessageId"|"noticeCount">;

export interface ScheduledRun {
  id:string;
  seq:number;
  kind:"scheduled";
  jobId:string;
  jobName:string;
  mode:"scheduled"|"manual"|"event";
  triggerKind?:"schedule"|"event";
  eventType?:string|null;
  sourceConversationId?:string|null;
  sourceTaskId?:string|null;
  taskId?:string|null;
  queuedAtMs?:number|null;
  actionKind?:"agent"|"command";
  taskStatus?:"queued"|"running"|"succeeded"|"failed"|"interrupted"|null;
  targetKind:ScheduledTask["target"]["kind"]|"fork";
  forkMode?:"native_fork"|"context_handoff"|"fresh"|null;
  scheduledForMs:number|null;
  startedAtMs:number;
  finishedAtMs:number|null;
  dispatchDurationMs:number|null;
  state:"queued"|"preparing"|"dispatching"|"accepted"|"skipped"|"failed"|"uncertain"|"interrupted";
  reasonCode:string|null;
  decisionStatus?:"unconfigured"|"passed"|"filtered"|"error"|null;
  decisionReason?:string|null;
  conversationId:string|null;
  anchorMessageId:number|null;
  projectId:string|null;
  backendKind:BackendKind|null;
  turnId:string|null;
  turnStatus:"running"|"completed"|"failed"|"interrupted"|"unknown"|null;
  turnUpdatedAt:string|null;
  /** Bot runs only: reports and questions raised in that turn. */
  noticeCount?:number;
  definitionAvailable:boolean;
}
export interface ScheduledRunPage {runs:ScheduledRun[];nextBeforeSeq:number|null;}

export interface SystemActivityResponse {
  startedAt: string;
  serverVersion?: string|null;
  restartState: "idle" | "requested" | "draining" | "restarting" | "failed";
  restartRequestId?:string|null;
  updateOperation?:{operationId:string;state:"draining"|"building"|"restarting"|"completed"|"failed"|"interrupted";startedAt:string;updatedAt:string}|null;
  providerMaintenanceActive?: boolean;
  cronEnabled: boolean;
  jobs: Array<{id:string;name:string;conditional?:boolean;schedule?:ScheduledTaskSchedule;enabled:boolean;running:boolean;nextRunAtMs:number|null;lastRunAtMs:number|null;lastStatus:string|null;conversationId:string|null}>;
  tasks: TaskExecution[];
  scheduledRuns?:ScheduledRunSummary[];
  history: Array<{id:number;title:string;status:string;category?:"task"|"system";createdAt:string;conversationId:string|null;sourceConversationId:string|null;detail:string|null;operationId?:string}>;
}

export type SkillOrigin = "repository" | "common" | "user";

export type SharedSkillMode = "auto" | "manual" | "disabled";
export type SharedContextRuntimeStatus = "catalog_reloaded" | "future_sessions" | "failed";

export interface McpConnectionView {
  id: string;
  serviceId: string;
  serviceLabel: string;
  label: string;
  enabled: boolean;
  auth: "oauth" | "native" | "bearer" | "local";
  oauth?: { hasClientId: boolean; hasClientSecretEnv: boolean; scopes: string[] };
  bindings: Partial<Record<BackendKind,{nativeName:string;enabled:boolean}>>;
  backends: Record<BackendKind,"configured"|"pending"|"disabled"|"unavailable"|"conflict">;
}

export interface NativeMcpRouteView {
  id:string;
  backend:BackendKind;
  label:string;
  source:"configuration"|"plugin"|"app";
  enabled:"enabled"|"disabled"|"unknown";
  authentication:"authenticated"|"required"|"not_required"|"unknown";
  control:"configuration"|"manual";
}
export interface NativeMcpOverlapView {
  connectionId:string;
  backend:BackendKind;
  nativeId:string;
  kind:"name_conflict"|"possible_duplicate";
  managedEnabled:boolean;
  nativeEnabled:NativeMcpRouteView["enabled"];
}
export interface CodexAppsPolicyView {
  featuresEnabled:boolean;
  defaultEnabled:boolean;
  defaultControl:"configuration"|"manual";
  defaultRouteId:string;
}
export interface ClaudeConnectorsPolicyView {
  connectorsEnabled:boolean;
  control:"configuration"|"manual";
  routeId:string;
}
export interface NativeMcpInventoryView {
  revision:string;
  coverage:Record<BackendKind,"partial"|"unavailable"|"not_configured">;
  items:NativeMcpRouteView[];
  overlaps:NativeMcpOverlapView[];
  codexAppsPolicy?:CodexAppsPolicyView;
  claudeConnectorsPolicy?:ClaudeConnectorsPolicyView;
}
export interface McpNativePreset {
  id:string;
  label:string;
  endpoint:string;
  requiresClientConfig?:boolean;
  defaultScopes?:readonly string[];
}
export interface McpPresetInput {
  preset:string;
  label:string;
  backends:BackendKind[];
  expectedRevision:string;
  confirm:true;
  mode?:"oauth"|"native";
  clientId?:string;
  clientSecretEnv?:string;
  scopes?:string[];
}
export type McpOAuthState = "signed_in" | "needs_sign_in" | "expired" | "vault_unavailable";
export interface McpOAuthStatusView {
  connectionId:string;
  state:McpOAuthState;
  pending:boolean;
  expiresAt:number|null;
  hasClientId:boolean;
  hasClientSecretEnv:boolean;
  hasScopes:boolean;
  error?:string;
}
export interface McpOAuthStartResult {
  connectionId:string;
  authorizationUrl:string;
  expiresAt:number;
}
export interface McpOAuthCompleteResult {
  connectionId:string;
  state:"signed_in";
  expiresAt:number|null;
}
export interface McpEnableInput {
  expectedRevision:string;
  enabled:boolean;
  coexistenceRevision?:string;
}
export type NativeMcpLoginMode = "host_browser" | "relay";
export interface NativeMcpLoginView {
  id:string;connectionId:string;backend:BackendKind;nativeName:string;
  mode:NativeMcpLoginMode;
  state:"running"|"awaiting_callback"|"completing"|"completed"|"failed";
  startedAt:number;updatedAt:number;
  authorizationUrl?:string;exitCode?:number|null;error?:string;
}
export interface NativeMcpServerStatus {
  id:string;name:string;
  status:"connected"|"needs_authentication"|"failed"|"not_reported"|"unknown";
  reason?: "cli_catalog_empty" | "cli_server_not_listed";
}
export interface NativeMcpBackendStatus {
  appsEnabled?: boolean;
  appsSetup?: "waiting" | "applying" | "failed" | "expired" | "idle";
  workspace?: Array<{
  service: "gmail" | "google-drive" | "google-calendar";
  state: "available" | "disabled" | "inaccessible" | "connected" | "sign_in" | "enabled" | "unknown";
  reason?: "catalog_timeout" | "catalog_request_failed" | "catalog_response_invalid" | "catalog_incomplete";
}>;
  backend:BackendKind;
  statusScope:"native_cli"|"plugin_registration"|"unavailable";
  servers:NativeMcpServerStatus[];
  registered?:boolean;
  exitCode?:number|null;
}

export interface SharedContextSettings {
  configuredBackends: BackendKind[];
  constraints: {
    runningSessionsMayRetainContext: boolean;
    restartPerformed: boolean;
    mcpCredentialOwnership: "connection";
  };
  skills: {
    revision: string;
    creationToken: string | null;
    items: SharedSkill[];
  };
  mcp: {
    revision: string;
    backendMcpEnabled: Record<BackendKind,boolean>;
    items: McpConnectionView[];
    presets?:readonly McpNativePreset[];
    native: NativeMcpInventoryView;
  };
}

export interface SharedContextUpdateResult {
  lifecycle: {
    saved: boolean;
    published: boolean;
    runtime: Partial<Record<BackendKind, { status: SharedContextRuntimeStatus; detail: string }>>;
  };
  current: SharedContextSettings;
}

export interface ActivityResponse {
  conversations: ConversationSummary[];
  nextCursor: string | null;
  activity: {
    needsAttention: ConversationSummary[];
    running: ConversationSummary[];
    unread: ConversationSummary[];
  };
}

export interface ConversationInput {
  text:string;
  fileRefs:FileRef[];
  artifactIds:string[];
  invocations?:InvocationRef[];
}
export type QueueItemStatus="queued"|"dispatching"|"accepted"|"failed"|"uncertain"|"removed";
export interface ConversationQueueItem {
  id:string;
  conversationId:string;
  requestId:string;
  position:number;
  revision:number;
  status:QueueItemStatus;
  input:ConversationInput|null;
  settings:{backend:BackendKind;model:string;reasoningEffort:ReasoningEffort|null};
  errorCode:string|null;
  createdAt:string;
  updatedAt:string;
}
export interface ConversationQueue {
  revision:number;
  paused:boolean;
  pauseReason:string|null;
  items:ConversationQueueItem[];
}
export interface QueueEnqueueRequest {
  clientRequestId:string;
  expectedSettings?:AiSettingsState["effective"]&{revision:number};
  input:ConversationInput;
}
export interface QueueEnqueueReceipt {item:ConversationQueueItem;queue:ConversationQueue;}
export type QueueMutation=
  | {action:"pause"|"resume"|"clear";expectedRevision:number}
  | {action:"remove";expectedRevision:number;itemId:string}
  | {action:"reorder";expectedRevision:number;itemIds:string[]}
  | {action:"edit";expectedRevision:number;itemId:string;input:ConversationInput}
  | {action:"steer";expectedRevision:number;itemId:string};

export interface ConversationArtifactMeta {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface ConversationMessage extends ConversationInput {
  messageId: number;
  conversationId: string;
  inContext:boolean;
  turnId: string | null;
  execution?: {backendKind: BackendKind | null;backendSessionId:string;turnId:string|null;itemId:string|null;
    requestedModel?:string;requestedEffort?:string;metadata?:NonNullable<ConversationTurn["metadata"]>};
  direction: "inbound" | "outbound";
  kind: string;
  phase: string;
  mediaUrls: string[];
  artifacts?: ConversationArtifactMeta[];
  sourceConversationId: string | null;
  sourceMessageId: number | null;
  sourceWorkTarget?:ConversationWorkTarget|null;
  committedSeq: number | null;
  /** Set when the Host wrote this input itself. Older Hosts omit it. */
  automated?: "bot_wake" | "automation" | "task" | "goal";
  /** A Bot Home's <no_reply/> and the turn it closed: history only, never unread. */
  silent?: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Input-delimited, compact conversation history. Tool bodies have a separate paged endpoint. */
export interface TimelineWorkGroup {
  kind:"work";
  firstId:number;
  lastId:number;
  count:number;
  activeCount:number;
  revision:number;
}
export type TimelinePart=TimelineWorkGroup|{kind:"message";message:ConversationMessage};
export interface TimelineBlock {
  id:number;
  lastId:number;
  backend:BackendKind|null;
  running:boolean;
  parts:TimelinePart[];
}
export interface TimelinePage {
  blocks:TimelineBlock[];
  latestSeq:number;
  hasMoreOlder:boolean;
  hasMoreNewer:boolean;
}
/** A block the reader already holds, offered back so an unchanged one is not resent. */
export interface TimelineBlockRef {id:number;digest:string}
/** `digest` covers the whole block as returned, not only its text. */
export type TimelineDeltaBlock=TimelineBlockRef&({unchanged:true}|{block:TimelineBlock});
/** The same range and order as TimelinePage. Only answered to X-Nexus-Timeline-Blocks. */
export interface TimelineDeltaPage {
  view:"delta";
  blocks:TimelineDeltaBlock[];
  latestSeq:number;
  hasMoreOlder:boolean;
  hasMoreNewer:boolean;
}
export interface TimelineCursor {
  limit?:number;
  before?:number;
  after?:number;
  around?:number;
  from?:number;
  through?:number;
}
export interface TimelineWorkPage {
  messages:ConversationMessage[];
  nextAfter:number|null;
}

export type ApprovalAction="accept"|"accept_always"|"decline"|"interrupt";
/** What the native request can be answered with; absent on hosts that predate it. */
export interface ApprovalCapabilities {
  actions:ApprovalAction[];
  declineEffect:"continue"|"interrupt"|"unknown";
  message:boolean;
  remember?:{scope:"project"|"session"|"local";targets:string[]};
  group?:string;
}

export interface ApprovalInteraction {
  capabilities?:ApprovalCapabilities;
  detail?:string|null;
  id: string;
  kind: "approval";
  status: string;
  attemptedDecision?: "accept" | "decline" | null;
  method: string;
  backend: BackendKind;
  turnId: string;
  current:boolean;
  actionable?:boolean;
  command: string | null;
  cwd: string | null;
  files: string[];
  resources?: string[];
  reason: string | null;
}

export interface QuestionPromptOption {
  id: string;
  label: string;
  description: string;
}

export interface QuestionPrompt {
  id: string;
  header: string;
  question: string;
  multiple: boolean;
  custom: boolean;
  options: QuestionPromptOption[];
}

export interface QuestionInteraction {
  id: string;
  kind: "question";
  status: string;
  current:boolean;
  actionable?:boolean;
  revision: number;
  answers: string[][];
  backend: BackendKind;
  prompts: QuestionPrompt[];
}

export type ConversationInteraction = ApprovalInteraction | QuestionInteraction;

export type ConversationWorkTarget =
  | {projectId:string;rootId:string;workingDirectory:string|null}
  | {projectId:null;rootId:string|null;workingDirectory:string};

export interface ConversationGoal {
  id: string;
  status: string;
  objective: string;
  stopReason?: string | null;
  turnCount?: number;
  elapsedMs?: number;
}

export interface ConversationExecutionContext {
  backend: BackendKind;
  model: string | null;
  reasoningEffort: string | null;
  usedTokens: number | null;
  windowTokens: number | null;
}

export interface ConversationSnapshot {
  conversation: ConversationSummary;
  messages: ConversationMessage[];
  turns: ConversationTurn[];
  latestSeq: number;
  aiSettings: AiSettingsState;
  executionContext?: ConversationExecutionContext | null;
  recoveryRequired?:boolean;
  queue?:ConversationQueue;
  turnSteer?:boolean;
  project: { id: string; name: string } | null;
  interactions: ConversationInteraction[];

  workTarget?: ConversationWorkTarget | null;
  goal?: ConversationGoal | null;
  /** The extras of the last timeline sync, kept so that the Host may omit them while unchanged. */
  extrasBasis?: ConversationExtrasBasis;
}

/** Current state that a cursor delta carries besides its events. */
export type ConversationSyncExtras = Pick<ConversationSnapshot,
  "aiSettings"|"executionContext"|"recoveryRequired"|"queue"|"turnSteer"|"project"|"interactions"|"workTarget"|"goal">;

export interface ConversationExtrasBasis {
  conversationId: string;
  extrasRevision: string;
  extras: ConversationSyncExtras;
}

/** A timeline sync whose extras equal the revision the reader sent: none are repeated. */
export interface ConversationSyncUnchanged {
  resetRequired: false;
  cursor: number;
  latestSeq: number;
  hasMore: boolean;
  conversation: ConversationSummary;
  messages: ConversationMessage[];
  turns: ConversationTurn[];
  extrasRevision: string;
}

export type ConversationSyncResponse =
  | {
      resetRequired: true;
      cursor: number;
      latestSeq: number;
      hasMore: false;
    }
  | {
      resetRequired: false;
      cursor: number;
      latestSeq: number;
      hasMore: boolean;
      conversation: ConversationSummary;
      messages: ConversationMessage[];
      turns: ConversationTurn[];
      aiSettings: AiSettingsState;
      executionContext?: ConversationExecutionContext | null;
      recoveryRequired?:boolean;
      queue?:ConversationQueue;
      turnSteer?:boolean;
      project: { id: string; name: string } | null;
      interactions: ConversationInteraction[];

      workTarget?: ConversationWorkTarget | null;
      goal?: ConversationGoal | null;
      /** Sent by Hosts that can omit unchanged extras. */
      extrasRevision?: string;
    };

export interface ConversationEvent {
  seq: number;
  conversationId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type ForkBoundary =
  | { kind: "latest"; expectedSeq: number }
  | { kind: "beforeInput"; messageId: number; revision: number }
  | { kind: "afterMessage"; messageId: number; revision: number };

export type ForkIntent =
  | { kind: "fork"; text?: string }
  | { kind: "edit"; text: string }
  | { kind: "retry" }
  | { kind: "regenerate"; assistantMessageId: number };

export interface RegenerateCandidate {
  messageId: number;
  revision: number;
  textPreview: string;
  createdAt: string;
}

export interface ForkResponse {
  conversation: ConversationSummary;
  copiedMessageCount: number;
  replayed: boolean;
  /** Present for Edit/Retry: false means the replaced Thread could not be archived and was kept. */
  sourceArchived?: boolean;
  sendStatus: "not_requested" | "accepted" | "reserved" | "uncertain" | "rejected" | "failed";
  sendResult?: {
    status: string;
    conversationId: string;
    turnId?: string;
    backend?: BackendKind;
  };
  sendInput?:ConversationInput;
  sendError?: string;
}

export interface BranchEntry {
  conversationId: string;
  title: string | null;
  parentConversationId: string | null;
  forkMode: "native_fork" | "context_handoff" | "fresh" | null;
  forkIntent: "fork" | "edit" | "retry" | null;
  forkBoundaryKind: ForkBoundary["kind"] | null;
  forkBoundaryMessageId: number | null;
  handoffMeta: Record<string, unknown> | null;
  relation: "parent" | "self" | "sibling" | "child";
  createdAt: string;
  updatedAt: string;
}

export interface SendRequestStatusResponse {
  conversationId: string;
  clientRequestId: string;
  abandoned:boolean;
  status: "reserved" | "accepted" | "uncertain" | "rejected";
  backend: BackendKind | null;
  threadId: string | null;
  turnId: string | null;
  mode: "start" | "steer" | null;
}

export interface ProjectRoot {
  rootId: string;
  label: string;
  access: "read_write" | "read_only";
  isPrimary: boolean;
}

export interface ProjectWorktree {
  rootId: string;
  label: string;
  isPrimary: boolean;
  branch: string | null;
  head: string | null;
  locked: boolean;
  dirtyCount: number | null;
  revision: string | null;
  removalBlocker: string | null;
}

export interface ProjectWorkTargets {
  roots: ProjectRoot[];
  worktrees: ProjectWorktree[];
  canCreate: boolean;
}

export interface WorkTargetSelection {
  rootId: string;
  workingDirectory?: string;
}

export type WorktreeOperationRequest={requestId:string}&(
  | {action:"create";folderName:string;branch:string;createBranch:boolean}
  | {action:"remove";rootId:string;expectedRevision:string}
);
export interface WorktreeOperation {
  requestId:string;
  action:"create"|"remove";
  status:"running"|"succeeded"|"failed"|"interrupted";
  result:{worktree:ProjectWorktree}|{deleted:true}|GitHubWorkResult|null;
  error:string|null;
}

export type GitHubItemKind = "issues" | "pulls";
export interface GitHubWorkResult {conversationId:string;draft:string}
export interface GitHubItemSummary {number:number;title:string;state:string;updatedAt:string;author:string|null;url:string}
export interface GitHubItemDetail extends GitHubItemSummary {repository:string;body:string;changes?:{files:number;additions:number;deletions:number};comments:Array<{id:number;body:string;createdAt:string;author:string|null}>}
export interface GitHubItemPage {repository:string;items:GitHubItemSummary[];nextPage:number|null}
export type PromptScope = "common" | "user" | "repo";
export type ContextLocation = {kind:"shared"} | {kind:"repository";projectId:string;rootId:string};

export type HookBackendState={backend:BackendKind;state:"excluded"|"unsupported"|"disabled"|"out_of_sync"|"conflict"|"published";enabled:boolean;detail:string;runtime:"unverified";trust:"native_required"|"unverified"};
export type ContextHook={id:string;origin:"common"|"user"|"project";name:string;digest:string|null;problem:"invalid_name"|"invalid_package"|null;
  definition:{name:string;description:string;event:"PreToolUse"|"PostToolUse";command?:string;args?:string[];backends:BackendKind[];timeoutSeconds:number}|null;
  approval:"unapproved"|"source_changed"|"approved";approvedBackends:BackendKind[];backends:HookBackendState[];
  publication:"published"|"unverified";activationAvailable:boolean};
export type HookAccessStatus={status:"locked"}|{status:"pending"|"granted";requestId:string;expiresAt:string};
export type HookCatalog={revision:string|null;canManage:boolean;items:ContextHook[];access?:HookAccessStatus;creationToken?:string|null};
export type HookSource={digest:string;rootToken?:string|null;files:Array<{name:string;bytes:number;text:string|null;revision?:string|null}>};
export type HookDefinitionInput={name:string;description:string;event:"PreToolUse"|"PostToolUse";command:"node"|"sh"|"bash";args:string[];backends:BackendKind[];timeoutSeconds:number};
export type HookCreateInput={rootToken:string;definition:HookDefinitionInput;script:string};
export type HookSourceEditInput={rootToken:string;expectedDigest:string;name:string;revision:string;text:string};
export type HookSourceMutation={id:string;current:HookCatalog};
export type HookPublishResult={outcomes:Record<string,{ok:boolean;detail:string}>;current:HookCatalog;supportsTargetedPublish?:boolean};
export interface ContextPrompt {
  name:string;
  scope:PromptScope;
  origin:"common"|"private_user"|"project";
  editable:boolean;
}
export interface PromptDetail {
  entry:ContextPrompt;
  content:string;
  revision:string;
  publication:"current"|"out_of_sync"|"unverified";
}
export interface PromptCatalog {items:ContextPrompt[];canCreate:boolean}
export type ContextDefinitionKind="prompt"|"subagent";
export type SubagentSandbox="read-only"|"workspace-write"|"danger-full-access";
export interface WorkerSettings {
  backend:BackendKind;
  model:string;
  reasoningEffort:ReasoningEffort|null;
  sandbox:SubagentSandbox;
}
export interface SubagentMetadata extends WorkerSettings {
  description:string;
}
export type SubagentDefinition=SubagentMetadata&{instructions:string};
export type SubagentProblem="invalid"|"conflict"|"unavailable";
export type SubagentAvailability="available"|"backend_unavailable"|"model_unavailable"|"effort_unavailable"|"unverified";
export interface ContextSubagent extends ContextPrompt {
  metadata:SubagentMetadata|null;
  description:string|null;
  problem:SubagentProblem|null;
}
export interface SubagentDetail {
  entry:ContextPrompt;
  content:string;
  revision:string;
  definition:SubagentDefinition|null;
  problem:SubagentProblem|null;
  availability:SubagentAvailability|null;
}
export interface SubagentCatalog {items:ContextSubagent[];canCreate:boolean}

export interface SkillPublication {
  published: boolean;
  runtime: Partial<Record<BackendKind, { status: SharedContextRuntimeStatus; detail: string }>>;
}
export type SkillPublicationState = "current" | "out_of_sync" | "excluded" | "unverified" | "conflict";
export interface SkillPackageInfo {
  deleteRevision: string | null;
  publication?: Partial<Record<BackendKind,SkillPublicationState>>;
}
export interface SkillPackageResult {
  name: string;
  packageId?:string;
  context?: SkillPublication;
}
export interface SkillCreation {
  name: string;
  description: string;
  instructions: string;
  rootToken: string;
}

export interface ProjectSkill {
  name: string;
  description: string | null;
  origin: SkillOrigin;
}

export type ExternalSkillSource = {kind:"git"|"local";location:string;directory:string};
export type ExternalSkillSelection = {name:string;path:string;digest:string};
export type InstalledSkillSource = {source:ExternalSkillSource;path:string;commit:string|null;digest:string};
export type ExternalSkillPreview = {source:ExternalSkillSource;commit:string|null;items:Array<ExternalSkillSelection&{description:string;bytes:number;files:number}>;rejected:string[]};
export type ExternalSkillApply = {source:ExternalSkillSource;commit:string|null;selections:ExternalSkillSelection[];expectedRevision:string;updateName?:string;confirm:true};
export type ExternalSkillResult = {names:string[];context:SkillPublication;current:SharedContextSettings};

export interface SharedSkill extends ProjectSkill {
  packageId:string;
  sourcePath:string;
  problem:"invalid_definition"|"name_conflict"|"system_conflict"|"unverified"|null;
  mode: SharedSkillMode;
  applicableBackends: BackendKind[];
  blockedByFeature?: string | null;
  installed?: InstalledSkillSource | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  iconPath?: string | null;
  /** Absent when requested with `view=summary`. */
  gitBranch?: string | null;
  /** Absent when requested with `view=summary`. */
  dirtyCount?: number;
  /** Host path; null when the folder is outside the parent folders opened to devices. */
  path: string | null;
  conversationCount: number;
  /** Threads that are not archived. Absent on Hosts older than this field. */
  activeConversationCount?: number;
  /** Absent on Hosts that cannot pin Projects. */
  pinned?: boolean;
  roots: ProjectRoot[];
  updatedAt: string;
}

export interface FileEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size: number;
  ext: string;
  mtimeMs: number;
  sensitivity?: "ordinary" | "sensitive";
}

export interface FileListResponse {
  rootId: string;
  path: string;
  breadcrumbs: Array<{ name: string; path: string }>;
  entries: FileEntry[];
  normallyHidden?: boolean;
  write?: FileWriteCapabilities;
}

export interface FileSearchMatch {
  path: string;
  lineNumber?: number;
  snippet?: string;
}

export interface FileSearchResponse {
  rootId: string;
  mode: "name" | "content";
  matches: FileSearchMatch[];
  truncated: boolean;
}

export interface FileContentResponse {
  rootId: string;
  path: string;
  revision: string;
  language: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  hasMore: boolean;
  isBinary: boolean;
  sizeBytes: number;
  lines: string[];
}

export interface GitStatusFile {
  path: string;
  status: "A" | "M" | "D" | "R" | "?" | "BIN";
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  oldPath?: string;
  isBinary: boolean;
}

export interface GitStatusResponse {
  rootId: string;
  isGitRepo: boolean;
  branch: string | null;
  headSha: string | null;
  fetchedAt: string;
  files: GitStatusFile[];
}

export interface GitDiffLine {
  type: "context" | "add" | "del";
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
}

export interface GitDiffFile {
  path: string;
  status: "A" | "M" | "D" | "R" | "?" | "BIN";
  additions: number;
  deletions: number;
  isBinary: boolean;
  hunks: GitDiffHunk[];
}

export interface GitDiffResponse {
  rootId: string;
  comparison: "working" | "staged" | "commit";
  branch: string | null;
  baseSha: string | null;
  fetchedAt: string;
  path: string | null;
  isBinary: boolean;
  truncated: boolean;
  revision: string;
  lineOffset: number;
  lineCount: number;
  totalLines: number;
  hasMore: boolean;
  files: GitDiffFile[];
}

export interface GitCommitSummary {
  sha: string;
  shortSha: string;
  subject: string;
  author: string | null;
  committedAt: string | null;
}

export interface GitCommitListResponse {
  rootId: string;
  commits: GitCommitSummary[];
}

export interface UsageWindow {
  label: string;
  quotaGroupId?: string | null;
  quotaGroupLabel?: string | null;
  bucketId?: string | null;
  durationMinutes?: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
  resetsText?: string;
}

export interface BackendUsageSummary {
  backend: BackendKind;
  configured?: boolean;
  accountScopeId?: string;
  available: boolean;
  windows: UsageWindow[];
  fetchedAt: string | null;
  error: string | null;
}

export interface ProviderManagementState {
  backend: BackendKind;
  configured: boolean;
  installation?: "installed" | "missing" | "unknown";
  installSupported?: boolean;
  enableSupported?: boolean;
  versionSupported?: boolean;
  configurationBlocker?: string | null;
  version: string | null;
  latestVersion: string | null;
  runtime: "running" | "idle" | "unknown";
  auth: "credential_available" | "authenticated" | "required" | "unknown";
  account: string | null;
  loginSupported: boolean;
  updateSupported: boolean;
  busy: boolean;
  updateState?: "unknown" | "up_to_date" | "available" | "updating" | "restart_required";
  maintenanceAction?: ProviderOperation["action"] | null;
  hostRestarting?: boolean;
}

export interface ProviderPermissionField {
  id: string;
  label: string;
  configured: string | null;
  effective: string | null;
  choices: string[];
  writable: boolean;
}

export interface ProviderPermissionView {
  backend: BackendKind;
  revision: string;
  fields: ProviderPermissionField[];
  note: string;
  restartRequired: boolean;
}

export interface OpencodeLoginOption { integrationId:string; methodId:string; type:"oauth"|"key"; label:string; integrationName:string }

export interface ProviderOperation {
  id: string;
  backend: BackendKind;
  action: "login" | "update" | "install" | "enable";
  state: "running" | "completed" | "failed" | "cancelled" | "restart_required";
  authUrl: string | null;
  instructions: string | null;
  acceptsCode: boolean;
  error: string | null;
}

export type ProviderOperationSummary = Pick<ProviderOperation,"id"|"backend"|"action"|"state">;

export interface UnifiedUsageResponse {
  fetchedAt: string;
  backends: BackendUsageSummary[];
}

export interface AuthenticatedBinary {
  bytes: Uint8Array;
  mimeType: string;
  sizeBytes: number;
  etag?: string;
}

export type RevalidatedBinaryResult =
  | { status: "not_modified"; etag?: string }
  | { status: "ok"; binary: AuthenticatedBinary };

export interface ArtifactUploadResponse {
  artifactId: string;
  conversationId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export type RegisteredProjectReference = { id: string; name: string };
export type ProjectFolderPage = {
  roots: string[];
  currentPath: string | null;
  parentPath: string | null;
  entries: Array<{ name: string; path: string; registered: RegisteredProjectReference | null }>;
  nextCursor: string | null;
  registered: RegisteredProjectReference | null;
  destinationExists: boolean | null;
};
export type HostPowerIntent={keepAwake:boolean;displayAwake:boolean;closedLid:boolean};
export type HostPowerStatus={
  config:HostPowerIntent&{revision:number;suspension:string|null};
  supported:boolean;status:string;closedLidStatus:string;closedLidSupported:boolean;
  effective:{idle:boolean;system:boolean;display:boolean;closedLid:boolean};
  external:{idle:boolean;display:boolean;closedLid:boolean};
  observation:{batteryPercent:number|null;onAC:boolean;laptop:boolean;thermal:number;at:string|null}|null;
};
export type HostUpdate={operationId:string;sourceRevision:string;targetRevision:string;state:"draining"|"building"|"restarting"|"completed"|"failed"|"interrupted";failureCode:string|null;startedAt:string;updatedAt:string};
export type HostManagement={
  serverId:string;serverVersion:string;startedAt:string;revision:string|null;builtAt:string|null;
  versionSource:"build"|"source_manifest";maintenanceBusy:boolean;
  restartSupported?:boolean;
  restart:{state:string;requestId:string|null;failureCode:string|null};
  updateSupported:boolean;checking:boolean;updateAvailability:string;availableRevision:string|null;
  updateReason:string|null;checkedAt:string|null;operation:HostUpdate|null;power:HostPowerStatus;
};
export type HostDevice={id:string;name:string;platform:string|null;createdAt:string;lastUsedAt:string|null;revokedAt:string|null};
export type HostDevices={currentDeviceId:string|null;devices:HostDevice[]};

export type ProjectRepositoryLookup = {
  remoteUrl: string;
  folderName: string;
  github?: { repository: string; visibility: "public" | "private" | "internal"; defaultBranch: string | null; url: string };
};
export type ProjectCreationRequest = {
  requestId: string;
  source: { kind: "new" } | { kind: "clone"; remoteUrl: string };
  parentPath: string;
  folderName: string;
};
export type ProjectCreationOperation = {
  id: string;
  status: "running" | "succeeded" | "failed" | "interrupted";
  stage: "preparing" | "initializing" | "cloning" | "registering";
  destination: string;
  retainedDirectory: boolean;
  error: string | null;
  project: RegisteredProjectReference | null;
};

/** A page is an `index.html` under a folder registered for its Project. The path is relative to the root. */
export interface PageLocation { projectId: string; rootId: string; path: string }
export interface PageFolder {
  rootId: string;
  /** Relative to the root; empty for the root itself. */
  path: string;
  name: string;
  /** False when the folder no longer exists on the host. */
  available: boolean;
  /** Newest first. */
  pages: { path: string; title: string; mtimeMs: number }[];
  /** The folder holds more than the host scans. */
  truncated: boolean;
}
export interface ProjectPages { projectId: string; projectName: string; folders: PageFolder[] }
export interface PageContent extends PageLocation {
  projectName: string;
  title: string;
  mtimeMs: number;
  /** Self-contained document. Show it only through `buildPageDocument` in a script-less viewer. */
  html: string;
  source: string;
  hasScripts: boolean;
  missingAssets: number;
  externalAssets: number;
}
