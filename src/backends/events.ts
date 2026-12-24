import type { BackendKind } from "./contract.js";
import type { TurnMetadataFact } from "../conversations/turn-metadata.js";
import { parseJsonObject, pickString, pickNestedString, getNestedRecord } from "../core/payload.js";
import { extractAssistantStreamOutputFromRawEvent, extractAssistantStreamOutputFromStoredEvent } from "../stream/assistant-output.js";
import { decodeTurnMetadata } from "./turn-metadata.js";
import { codexToolPreview, formatWorkPreview, readToolPreview } from "./work-preview.js";

export interface RawBackendEvent {
  backend: BackendKind;
  method: string;
  payloadJson: string;
}

export interface WorkItemFact {
  id: string;
  kind: "tool" | "compaction" | "subagent" | "plan";
  text: string;
  phase: "streaming" | "final";
}

/** Native protocol data stops here. Only facts tied to an exact execution may enter a Thread. */
export interface BackendEvent {
  backend: BackendKind;
  workspaceId?: string;
  conversationId?: string;
  sessionId: string;
  turnId: string;
  output?: { itemId?: string; text: string; mediaUrls: string[]; phase: "streaming" | "intermediate" | "final" | "partial" };
  work?: WorkItemFact;
  lifecycle?: "running" | "completed" | "failed" | "interrupted" | "unknown";
  errorText?: string;
  compaction?: "started" | "completed" | "failed";
  metadata?: TurnMetadataFact;
}

const CODEX_WORK_TYPES: Record<string, {kind: WorkItemFact["kind"]; label: string}> = {
  commandExecution: {kind:"tool",label:"Command execution"},
  fileChange: {kind:"tool",label:"File change"},
  mcpToolCall: {kind:"tool",label:"MCP tool"},
  dynamicToolCall: {kind:"tool",label:"Tool call"},
  webSearch: {kind:"tool",label:"Web search"},
  collabAgentToolCall: {kind:"subagent",label:"Subagent"},
  contextCompaction: {kind:"compaction",label:"Context compaction"},
  plan: {kind:"plan",label:"Plan"}
};
const WORK_STATUS = {
  pending: ["Pending", "streaming"], in_progress: ["Running", "streaming"],
  completed: ["Completed", "final"], failed: ["Failed", "final"]
} as const;

function workItem(backend: BackendKind, method: string, payload: Record<string, unknown>): WorkItemFact | undefined {
  const item = getNestedRecord(payload, "item");
  const id = pickString(item, ["id"]);
  if (backend === "antigravity" && method === "backend.antigravity.plan") {
    if (!Array.isArray(payload.entries) || !payload.entries.length || payload.entries.length > 1000) return;
    const statuses = payload.entries.map(entry => entry && typeof entry === "object" ? (entry as Record<string, unknown>).status : null);
    if (statuses.some(status => status !== "pending" && status !== "in_progress" && status !== "completed")) return;
    const completed = statuses.filter(status => status === "completed").length;
    return {id:"plan",kind:"plan",text:`Plan · ${completed}/${statuses.length} completed`,phase:completed === statuses.length ? "final" : "streaming"};
  }
  if (!id || id.length > 512) return;
  if (backend === "codex" && ["item/started","item/completed","item/failed"].includes(method)) {
    const type = pickString(item, ["type"]);
    const definition = type && Object.hasOwn(CODEX_WORK_TYPES, type) ? CODEX_WORK_TYPES[type] : undefined;
    if (!definition) return;
    const status = pickString(item, ["status"]);
    const failed = method === "item/failed" || status === "failed" || status === "declined";
    return {id,kind:definition.kind,text:formatWorkPreview(definition.label, failed?"Failed":method==="item/started"?"Running":"Completed", codexToolPreview(item)),phase:method==="item/started"&&!failed?"streaming":"final"};
  }
  const isAcpTool = backend === "antigravity" && /^backend\.antigravity\.tool_call(?:_update)?$/.test(method);
  const isWork = (backend === "claude" || backend === "opencode") && method === `backend.${backend}.work_item`;
  if (!isAcpTool && !isWork) return;
  const status = pickString(item, ["status"]);
  if (!status || !Object.hasOwn(WORK_STATUS, status)) return;
  const [label, phase] = WORK_STATUS[status as keyof typeof WORK_STATUS];
  const kind = isWork && item?.kind === "subagent" ? "subagent" : "tool";
  const acpLabels: Record<string, string> = {read:"Read file",edit:"Edit file",delete:"Delete",move:"Move",search:"Search",execute:"Run command",think:"Think",fetch:"Fetch",switch_mode:"Switch mode"};
  const fallback = kind === "subagent" ? "Subagent" : isAcpTool && typeof item?.kind === "string" && Object.hasOwn(acpLabels, item.kind) ? acpLabels[item.kind]! : "Tool";
  return {id,kind,text:formatWorkPreview(fallback, label, readToolPreview(item?.preview)),phase};
}

function lifecycle(backend: BackendKind, method: string, payload: Record<string, unknown>): BackendEvent["lifecycle"] {
  if (backend === "claude" || backend === "opencode") {
    const prefix = `backend.${backend}.turn_`;
    if (!method.startsWith(prefix)) return;
    switch (method.slice(prefix.length)) {
      case "started": return "running";
      case "completed": return "completed";
      case "failed": return "failed";
      case "interrupted": return "interrupted";
    }
    return;
  }
  if (method === "turn/started") return "running";
  if (method === "turn/failed") return "failed";
  if (backend === "codex" && method === "codex/event/turn_aborted") return "interrupted";
  if (method !== "turn/completed") return;
  const status = pickNestedString(payload, "turn", ["status"]) ?? pickString(payload, ["status"]);
  switch (status) {
    case "interrupted": case "cancelled": return "interrupted";
    case "failed": return "failed";
    case "completed": case null: return "completed";
    default: return "unknown";
  }
}

function compaction(backend: BackendKind, method: string, payload: Record<string, unknown>): BackendEvent["compaction"] {
  if (backend === "codex") {
    if (method === "thread/compacted") return "completed";
    if (pickNestedString(payload, "item", ["type"]) !== "contextCompaction") return;
    if (method === "item/started") return "started";
    if (method === "item/completed") return "completed";
    if (method === "item/failed") return "failed";
    return;
  }
  if (backend === "claude" || backend === "opencode") {
    const prefix = `backend.${backend}.compaction_`;
    if (method === prefix + "started") return "started";
    if (method === prefix + "completed") return "completed";
    if (method === prefix + "failed") return "failed";
  }
}

/** Shared decoding boundary for live callbacks and retained diagnostic replay. */
export function decodeBackendEvent(event: RawBackendEvent, resolutionRoot: string): BackendEvent | null {
  const payload = parseJsonObject(event.payloadJson);
  if (!payload) return null;
  const sessionId = pickString(payload, ["threadId","thread_id","sessionId","session_id","sessionID"]);
  const turnId = pickString(payload, ["turnId","turn_id"]) ?? pickNestedString(payload,"turn",["id"]);
  if (!sessionId || !turnId) return null;
  const workspaceId = pickString(payload, ["workspaceId","workspace_id"]);
  const conversationId = pickString(payload, ["conversationId","conversation_id"]);
  const base = {backend:event.backend,sessionId,turnId,...(workspaceId?{workspaceId}:{}),...(conversationId?{conversationId}:{})};
  const decoded = pickNestedString(payload,"item",["type"]) === "agentMessage"
    ? extractAssistantStreamOutputFromRawEvent({...event,resolutionRoot}) ??
      (event.method === "assistant.output_completed" || event.method === "backend.opencode.assistant_output_completed"
        ? extractAssistantStreamOutputFromStoredEvent({backend:event.backend,eventType:event.method,payloadJson:event.payloadJson,resolutionRoot})
        : null)
    : null;
  const output = decoded?.kind === "assistant" &&
    (decoded.stage === "completed" || (decoded.stage === "snapshot" && decoded.itemId)) &&
    (decoded.text.trim() || decoded.mediaUrls.length) ? {
      ...(decoded.itemId ? {itemId:decoded.itemId} : {}),text:decoded.text,mediaUrls:decoded.mediaUrls,
      phase:decoded.stage === "completed" ? decoded.phase ?? "final" : "streaming" as const
    } : undefined;
  const work = workItem(event.backend,event.method,payload);
  const turnStatus = lifecycle(event.backend,event.method,payload);
  const compact = compaction(event.backend,event.method,payload);
  const metadata = decodeTurnMetadata(event.backend,event.method,payload);
  if (!output && !work && !turnStatus && !compact && !metadata) return null;
  // Codex terminal notifications use turn.error.message; normalized adapter
  // failures carry errorMessage. Keep only the user-facing message, not the
  // native error object's diagnostic fields or transient retry notifications.
  const errorText = turnStatus === "failed"
    ? pickString(payload,["errorMessage"]) ?? (event.backend==="codex"
      ? pickNestedString(getNestedRecord(payload,"turn"),"error",["message"]) ?? pickNestedString(payload,"error",["message"])
      : null)
    : null;
  return {...base,...(output?{output}:{}),...(work?{work}:{}),...(turnStatus?{lifecycle:turnStatus}:{}),
    ...(compact?{compaction:compact}:{}),...(metadata?{metadata}:{}),...(errorText?{errorText}:{})};
}
