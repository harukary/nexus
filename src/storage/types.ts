import type { BackendKind } from "../backends/port.js";
import type { ApprovalMethod } from "../approval/types.js";
import type {SubagentTaskProvenance} from "../context/subagent-definitions.js";

export interface RuntimeSettings {
  model: string;
  approvalPolicy: string;
  webSearchMode: "disabled" | "cached" | "live";
  cwdPolicy: "restricted" | "unrestricted";
  updatedAt: string;
}

export interface EventLogEntry {
  id: number;
  workspaceId: string;
  source: "discord" | "ui" | "app-server" | "system";
  eventType: string;
  payloadJson: string;
  createdAt: string;
}

export interface PendingApprovalEntry {
  requestKey: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  backendKind: BackendKind;
  method: ApprovalMethod;
  payloadJson: string;
  status: "pending" | "timing_out" | "forwarding" | "accepted" | "declined" | "expired" | "orphaned" | "uncertain";
  attemptedDecision?: "accept" | "decline";
  createdAt: string;
  statusUpdatedAt: string;
  attemptCount: number;
  lastAttemptedAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  resolvedAt?: string;
}

export interface ConversationThreadEntry {
  conversationId: string;
  workspaceId: string;
  threadId: string;
  updatedAt: string;
}

export interface ConversationBackendSessionEntry {
  workspaceId: string;
  conversationId: string;
  backendKind: BackendKind;
  backendSessionId: string;
  backendSessionDirectory?: string | null;
  updatedAt: string;
}

export type ProjectRootAccess = "read_write" | "read_only";

export interface NexusProjectEntry {
  workspaceId: string;
  id: string;
  name: string;
  primaryRoot: string;
  iconPath: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRootEntry {
  workspaceId: string;
  projectId: string;
  path: string;
  access: ProjectRootAccess;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationProjectBindingEntry {
  workspaceId: string;
  conversationId: string;
  projectId: string;
  workingDir: string;
  checkoutRoot?: string;
  updatedAt: string;
}

export interface TaskEntry {
  id: string;
  workspaceId: string;
  conversationId: string;
  command: string[];
  commandDisplay: string;
  subagent?:SubagentTaskProvenance;
  automationRunId?:string;
  cwd: string;
  status: "queued" | "running" | "succeeded" | "failed";
  pid?: number;
  exitCode?: number;
  logPath: string;
  resultPath: string;
  startedAt?: string;
  finishedAt?: string;
  notifiedStartedAt?: string;
  notifiedFinishedAt?: string;
  finishNotificationAbandonedAt?:string;
  finishNotificationAbandonReason?:string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export type NexusGoalStatus = "active" | "waiting" | "paused" | "blocked" | "usage_limited" | "complete" | "cancelled";

export interface NexusGoalEntry {
  id: string;
  workspaceId: string;
  conversationId: string;
  generation: number;
  objective: string;
  status: NexusGoalStatus;
  createdBy: "user" | "agent" | "system";
  minUsageRemainingPercent?: number;
  usageResetAt?: number;
  usageLimitId?: string;
  blockedReason?: string;
  idleContinuationCount: number;
  continuationRequestedAt?: string;
  continuationRequestId?: string;
  continuationReason?: string;
  continuationSentAt?: string;
  continuationLastError?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  cancelledAt?: string;
}

export interface NexusGoalTaskAttachmentEntry {
  goalId: string;
  goalGeneration: number;
  taskId: string;
  role?: string;
  attachedAt: string;
  terminalAt?: string;
  resumeSentAt?: string;
  detachedAt?: string;
  detachReason?: string;
}

export type RestartRuntimeStateStatus = "idle" | "draining" | "restarting" | "failed";

export interface RestartRuntimeStateEntry {
  generation: number;
  state: RestartRuntimeStateStatus;
  requestId?: string;
  ownerPid?: number;
  ownerStartedAt?: string;
  startedAt?: string;
  deadlineAt?: string;
  failureReason?: string;
  updatedAt: string;
}

export interface CronScheduleAt {
  kind: "at";
  atMs: number;
}

export interface CronScheduleEvery {
  kind: "every";
  everySec: number;
}

export interface CronScheduleHourly {
  kind: "hourly";
  minute: number;
  timeZone: string;
}

export interface CronScheduleInterval {
  kind: "interval";
  everySec: number;
  hour: number;
  minute: number;
  timeZone: string;
}

export interface CronScheduleDaily {
  kind: "daily";
  hour: number;
  minute: number;
  timeZone: string;
}

export interface CronScheduleWeekly {
  kind: "weekly";
  weekday: number;
  hour: number;
  minute: number;
  timeZone: string;
}

export type CronJobSchedule =
  | CronScheduleAt
  | CronScheduleEvery
  | CronScheduleHourly
  | CronScheduleInterval
  | CronScheduleDaily
  | CronScheduleWeekly;



export type CronJobProbe =
  | {
      kind: "command";
      command: string;
      cwd?: string;
      timeoutSec?: number;
    };

export type CronJobCondition =
  | {
      kind: "always";
    }
  | {
      kind: "command_success";
    }
  | {
      kind: "command_exit_code";
      exitCode: number;
    }
  | {
      kind: "stdout_contains";
      value: string;
    }
  | {
      kind: "stdout_regex";
      pattern: string;
      flags?: string;
    }
  | {
      kind: "stdout_changed";
    };

/** Optional model judgment after the mechanical condition matched. */
export type CronJobDecision = { enabled: boolean; prompt: string };

export type CronJobTarget =
  | {
      kind: "conversation";
      conversationId: string;
    }
  | { kind: "dedicated" }
  | { kind: "new_each_run" }
  | { kind: "bot"; botId: string };

export type CronJobDisabledBy = "operator" | "bot";

/** Explicit root identity is resolved at registration and verified at execution. */
export type AutomationWorkTarget = {
  workTarget:{projectId:string;rootId:string;workingDirectory?:string};checkoutRoot:string;
};
export type AutomationTargetSelection = AutomationWorkTarget | {workTarget:"source";checkoutRoot?:never};
export type AutomationActionOptions =
  | ({kind:"agent";backend?:BackendKind|"inherit";model?:string;reasoningEffort?:import("../backends/contract.js").SessionTurnOverrides["reasoningEffort"]|"inherit";sourceContext?:"fork"}&Partial<AutomationTargetSelection>)
  | ({kind:"command";shell:"/bin/sh"|"/bin/bash";timeoutSec:number}&AutomationTargetSelection);

export const AUTOMATION_EVENTS=["thread.created","input.accepted","turn.started","turn.completed","turn.failed","turn.interrupted","thread.idle","task.completed"] as const;
export type AutomationEventType=typeof AUTOMATION_EVENTS[number];
export type AutomationEventTrigger={
  kind:"event";event:AutomationEventType;idleSeconds?:number;
  filter?:{conversationIds?:string[];projectIds?:string[];backends?:BackendKind[];origins?:("human"|"bot")[]};
};
export type AutomationEvent={
  id:string;type:AutomationEventType;workspaceId:string;occurredAtMs:number;taskId?:string;
  conversationId:string;generation:number;backend:BackendKind|null;backendSessionId:string|null;turnId:string|null;
  origin:string;automationRunId:string|null;inputMessageId:number|null;boundarySeq:number;
  model:string|null;requestedModel:string|null;reasoningEffort:string|null;
  workTarget:import("./conversation-repository.js").SourceWorkTarget|null;
};
/** Immutable attribution of the initiating execution, captured at launch. */
export type AutomationExecutionSource=Omit<AutomationEvent,"id"|"type"|"occurredAtMs"|"taskId">;
export type CronJobTiming={schedule:CronJobSchedule;eventTrigger?:never}|{eventTrigger:AutomationEventTrigger;schedule?:never};
export type CronJobEntry = CronJobTiming & {
  id: string;
  name: string;
  enabled: boolean;
  workspaceId: string;
  actionOptions?: AutomationActionOptions;
  /** Fixed Thread association; null for a new Thread per eligible run. */
  conversationId: string | null;
  target: CronJobTarget;
  probe?: CronJobProbe;
  condition?: CronJobCondition;
  decision?: CronJobDecision;
  message: string;
  deleteAfterRun: boolean;
  running: boolean;
  nextRunAtMs?: number;
  revisitAtMs?: number;
  lastRunAtMs?: number;
  lastStatus?: "ok" | "error" | "skipped";
  lastError?: string;
  lastDurationMs?: number;
  lastProbeHash?: string;
  lastProbeExcerpt?: string;
  disabledBy?: CronJobDisabledBy;
  createdAt: string;
  updatedAt: string;
}

export type CronDefinitionInput=CronJobTiming&Pick<CronJobEntry,"name"|"enabled"|"target"|"probe"|"condition"|"decision"|"message"|"deleteAfterRun"|"actionOptions">;
export type CronRunMode="scheduled"|"manual"|"event";
export type CronRunState="queued"|"preparing"|"dispatching"|"accepted"|"skipped"|"failed"|"uncertain"|"interrupted";
export type CronRunOutcome=Exclude<CronRunState,"queued"|"preparing"|"dispatching">;
export type CronJobClaim=CronJobEntry&{runId:string;runMode:CronRunMode;resetInterval?:boolean;claimedAtMs:number;requestKey:string;sourceEvent?:AutomationEvent};
export interface CronRunEntry {
  seq:number;
  id:string;
  workspaceId:string;
  jobId:string;
  taskId?:string|null;
  actionKind?:"agent"|"command";
  definitionRevision?:string|null;
  triggerIdentity?:string|null;
  triggerKind?:"schedule"|"event";
  queuedAtMs?:number|null;
  eventJson?:string|null;
  jobName:string;
  mode:CronRunMode;
  targetKind:CronJobTarget["kind"]|"fork";
  scheduledForMs:number|null;
  startedAtMs:number;
  finishedAtMs:number|null;
  state:CronRunState;
  reasonCode:string|null;
  conversationId:string|null;
  requestKey:string;
  generation:number|null;
  backendKind:BackendKind|null;
  backendSessionId:string|null;
  turnId:string|null;
  projectId:string|null;
  decisionStatus?:CronDecisionStatus|null;
  decisionReason?:string|null;
}
export type CronDecisionStatus="unconfigured"|"passed"|"filtered"|"error";
export interface CronFinishInput {
  id:string;
  runId:string;
  /** The caller's fallback. The persisted receipt wins inside the transaction. */
  outcome:CronRunOutcome;
  finishedAtMs:number;
  reasonCode?:string;
  error?:string;
  nextRunAtMs?:number;
  disable?:boolean;
  disabledBy?:CronJobDisabledBy|null;
  lastProbeHash?:string|null;
  lastProbeExcerpt?:string|null;
  /** Cleared atomically when an accepted run consumes this exact due revisitAtMs. */
  consumeRevisitAtMs?:number;
  remove?:boolean;
  /** The backend explicitly refused a scheduled send before submission. */
  deferBusy?:boolean;
  /** Timing from the claimed definition, not a later edit. Recovery omits this to pause. */
  reschedule?:Pick<CronJobClaim,"schedule"|"deleteAfterRun"|"resetInterval">;
}
export type CronFinishResult=
  | {updated:false;removed:false}
  | {updated:true;removed:boolean;outcome:CronRunOutcome};

export interface AutomationSettings {
  cronEnabled: boolean;
  cronTickSec: number;
  updatedAt: string;
}

export interface HeartbeatSettings {
  enabled: boolean;
  intervalHour: number;
  scheduleKind: "interval" | "daily";
  dailyHour?: number;
  dailyMinute?: number;
  timeZone?: string;
  workspaceId: string;
  conversationId: string;
  runOnStartup: boolean;
  updatedAt: string;
}

export type MonitoringBackend = BackendKind;
export type MonitoringTurnStatus = "running" | "waiting_input" | "succeeded" | "failed" | "abandoned";

export interface MonitoringFilters {
  workspaceId?: string;
  backend?: MonitoringBackend;
  model?: string;
  from?: string;
  to?: string;
}

export interface MonitoringTurnItem {
  backend: MonitoringBackend;
  workspaceId: string;
  conversationId: string;
  threadId: string;
  turnId: string;
  model: string | null;
  provider: string | null;
  reasoningEffort: string | null;
  turnStatus: MonitoringTurnStatus;
  turnLatencyMs: number | null;
  backendProcessingTimeMs: number | null;
  toolCalls: number | null;
  toolUnavailableReason: string | null;
  tokenInput: number | null;
  tokenOutput: number | null;
  tokenTotal: number | null;
  tokenUnavailableReason: string | null;
}

export interface MonitoringIncidentItem {
  eventType: string;
  backend: MonitoringBackend | null;
  count1h: number;
  count24h: number;
  latestAt: string | null;
}

export interface MonitoringBackendItem {
  backend: MonitoringBackend;
  turnCount: number;
  successRate: number;
  turnLatencyP50Ms: number | null;
  turnLatencyP95Ms: number | null;
  backendProcessingTimeP50Ms: number | null;
  backendProcessingTimeP95Ms: number | null;
  toolCallsAvg: number | null;
  toolCallsP95: number | null;
  tokenTotalSum: number | null;
  tokenTotalAvg: number | null;
  toolMetricsAvailable: boolean;
  tokenMetricsAvailable: boolean;
  toolMetricsReason: string | null;
  tokenMetricsReason: string | null;
}

export interface MonitoringModelItem {
  workspaceId: string;
  backend: MonitoringBackend;
  model: string | null;
  provider: string | null;
  reasoningEffort: string | null;
  turnCount: number;
  successRate: number;
  turnLatencyP50Ms: number | null;
  turnLatencyP95Ms: number | null;
  backendProcessingTimeP50Ms: number | null;
  backendProcessingTimeP95Ms: number | null;
  toolCallsAvg: number | null;
  toolCallsP95: number | null;
  tokenTotalSum: number | null;
  tokenTotalAvg: number | null;
  toolMetricsAvailable: boolean;
  tokenMetricsAvailable: boolean;
  toolMetricsReason: string | null;
  tokenMetricsReason: string | null;
}

export interface MonitoringOverview {
  generatedAt: string;
  window: { from: string | null; to: string | null };
  filters: { workspaceId: string | null; backend: MonitoringBackend | null };
  overview: {
    turnCount: number;
    turnSuccessRate: number;
    turnLatencyP50Ms: number | null;
    turnLatencyP95Ms: number | null;
    backendProcessingTimeP50Ms: number | null;
  };
  incidents: MonitoringIncidentItem[];
  backends: Array<Pick<MonitoringBackendItem, "backend" | "turnCount" | "successRate">>;
}

export interface CodexBackendEventEntry {
  id: number;
  workspaceId: string;
  conversationId?: string;
  threadId?: string;
  turnId?: string;
  requestId?: string;
  eventMethod: string;
  payloadJson: string;
  createdAt: string;
}

export interface MonitoringTurnDimensionEntry {
  id: number;
  workspaceId: string;
  conversationId: string;
  backend: MonitoringBackend;
  threadId: string;
  turnId: string;
  model?: string;
  provider?: string;
  reasoningEffort?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OpencodeBackendEventEntry {
  id: number;
  workspaceId: string;
  conversationId?: string;
  threadId?: string;
  turnId?: string;
  requestId?: string;
  eventType: string;
  payloadJson: string;
  createdAt: string;
}

export interface ClaudeBackendEventEntry {
  id: number;
  workspaceId: string;
  conversationId?: string;
  threadId?: string;
  turnId?: string;
  requestId?: string;
  eventType: string;
  payloadJson: string;
  createdAt: string;
}
