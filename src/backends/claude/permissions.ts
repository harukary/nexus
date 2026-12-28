import {z} from "zod";

import type {ApprovalAction, ApprovalCapabilities} from "../../approval/capabilities.js";

const ruleSchema = z.object({toolName: z.string(), ruleContent: z.string().optional()}).passthrough();
const suggestionSchema = z.object({type: z.string(), destination: z.string().optional(),
  rules: z.array(ruleSchema).optional(), behavior: z.string().optional(), directories: z.array(z.string()).optional()}).passthrough();
type Suggestion = z.infer<typeof suggestionSchema>;

export const claudeControlRequestSchema = z.object({
  type: z.literal("control_request"),
  request_id: z.string().min(1),
  request: z.object({
    subtype: z.string(),
    tool_name: z.string().optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    tool_use_id: z.string().optional(),
    description: z.string().optional(),
    decision_reason: z.string().optional(),
    permission_suggestions: z.array(suggestionSchema).optional()
  }).passthrough()
});
type ControlRequest = z.infer<typeof claudeControlRequestSchema>["request"];

/** "Allow from now on" keeps to what Claude itself proposed: its allow rules, else the session directory grant.
 * A mode switch is never offered as a remembered answer. */
function rememberable(suggestions: Suggestion[]): Suggestion[] {
  const rules = suggestions.filter(item => item.type === "addRules" && item.behavior === "allow" && item.rules?.length);
  return rules.length ? rules : suggestions.filter(item => item.type === "addDirectories" && item.destination === "session");
}

export function claudeApproval(request: ControlRequest, cwd: string) {
  const tool = request.tool_name ?? "tool";
  const input = request.input ?? {};
  const text = (key: string) => typeof input[key] === "string" ? (input[key] as string).slice(0, 4000) : undefined;
  const remember = rememberable(request.permission_suggestions ?? []);
  const targets = remember.flatMap(item => item.rules
    ? item.rules.map(rule => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName)
    : item.directories ?? []);
  const command = text("command");
  const file = text("file_path") ?? text("notebook_path");
  const detail = command ? undefined
    : text("old_string") !== undefined ? `- ${text("old_string")}\n+ ${text("new_string") ?? ""}`
    : text("content") ?? JSON.stringify(input, null, 2).slice(0, 4000);
  const capabilities: ApprovalCapabilities = {
    actions: ["accept", ...(remember.length ? ["accept_always" as const] : []), "decline", "interrupt"],
    declineEffect: "continue",
    message: true,
    ...(remember.length ? {remember: {scope: remember.every(item => item.destination === "session") ? "session" : "local", targets}} : {})
  };
  return {
    method: command ? "command" as const : file ? "file_change" as const : "permission" as const,
    remember,
    payload: {
      itemId: request.tool_use_id, permission: tool, reason: request.decision_reason ?? request.description ?? tool,
      cwd, ...(command ? {command} : {}), ...(file ? {filePath: file} : {}), ...(detail ? {detail} : {}), capabilities
    }
  };
}

export function claudePermissionResult(
  input: {decision: "accept" | "decline"; action?: ApprovalAction; message?: string},
  pending: {input: Record<string, unknown>; remember: Suggestion[]}
): Record<string, unknown> {
  if (input.decision === "accept") {
    return {behavior: "allow", updatedInput: pending.input,
      ...(input.action === "accept_always" ? {updatedPermissions: pending.remember} : {})};
  }
  return {behavior: "deny", message: input.message ?? "The user declined this action.",
    ...(input.action === "interrupt" ? {interrupt: true} : {})};
}
