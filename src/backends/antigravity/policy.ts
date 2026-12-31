import { resolveAntigravityHome } from "../../config/paths.js";
import { BackendMessageNotSentError } from "../send-error.js";
import type { BackendKind, BackendLocalAttachment, SessionTurnOverrides } from "../contract.js";

export type ResolveAutomationBackend = (input: { workspaceId: string; conversationId: string }) => BackendKind;

export type InputOrigin = "human" | "bot" | "task" | "system" | "cron" | "heartbeat" | "goal" | "command";
type DirectInput = { workspaceId: string; conversationId: string; message: string };
type VerifiedInput = DirectInput & { attachments: readonly BackendLocalAttachment[] };

export const ANTIGRAVITY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const ANTIGRAVITY_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

const messages = {
  attachment_type: "Antigravity accepts only PNG, JPEG, and WebP image attachments. Switch to a backend that supports other attachment types.",
  attachment_size: "Antigravity accepts up to 10 images, 5 MiB in total. Make the images smaller and send again.",
  attachment_download: "The image for Antigravity could not be fetched. Check the image and send again.",
  image_unsupported: "The current Antigravity ACP does not support image input. Switch to a backend that does.",
  fork: "Conversations cannot be forked with Antigravity. Create a new conversation.",
  busy: "Antigravity is responding. Wait for it to finish, or stop it in the native screen before sending.",
  auth: "Antigravity needs authentication. Start it from the Providers screen, or see the Antigravity login command in the backend setup guide.",
  login_in_progress: "Antigravity sign-in is in progress. Wait for it to finish, or cancel it on the Providers screen.",
  permissions: "Per-turn approval and sandbox settings cannot be changed with Antigravity.",
  approval_policy: "Antigravity supports only the approval settings never and on-request.",
  sandbox: "The Antigravity terminal sandbox setting could not be confirmed.",
  cwd: "An Antigravity session needs its original working directory. Create a new conversation to change the working location.",
  model: "The models and reasoning settings available in Antigravity could not be confirmed. Check them on the AI settings screen.",
  resume: "The Antigravity session could not be resumed. Sign in again if required; if the session cannot be recovered, create a new conversation.",
  unavailable: "Could not connect to Antigravity ACP. Check the agy settings on the execution host."
} as const;

export type AntigravityReason = keyof typeof messages;
export class AntigravityPolicyError extends BackendMessageNotSentError {
  readonly code = "antigravity_execution_blocked";
  constructor(readonly reason: AntigravityReason) {
    super(messages[reason]);
    this.name = "AntigravityPolicyError";
  }
}

export function assertAntigravityExecution(backend: BackendKind, reason: AntigravityReason): void {
  if (backend === "antigravity") throw new AntigravityPolicyError(reason);
}

export function assertAntigravityInput(input: DirectInput & {
  localAttachments?: readonly BackendLocalAttachment[];
  origin?: InputOrigin;
  overrides?: SessionTurnOverrides;
}): VerifiedInput {
  const { overrides } = input;
  // Only the conversation service resolves authenticated artifact IDs into local paths.
  const attachments = (input.localAttachments ?? []).filter((attachment) => attachment.mimeType.startsWith("image/"));
  const verified = { workspaceId: input.workspaceId, conversationId: input.conversationId, message: input.message, attachments };
  if (overrides?.approvalPolicy !== undefined || overrides?.sandboxMode !== undefined) {
    throw new AntigravityPolicyError("permissions");
  }
  if (verified.attachments.some((attachment) => !ANTIGRAVITY_IMAGE_TYPES.has(attachment.mimeType))) {
    throw new AntigravityPolicyError("attachment_type");
  }
  if (verified.attachments.length > 10 || verified.attachments.reduce((size, attachment) => size + attachment.sizeBytes, 0) > ANTIGRAVITY_IMAGE_MAX_BYTES) {
    throw new AntigravityPolicyError("attachment_size");
  }
  return verified;
}

export function antigravityAcpArgs(nexusHome: string): string[] {
  return ["acp", "--gemini-dir", resolveAntigravityHome(nexusHome)];
}

export function antigravityLaunchArgs(nexusHome: string, approval: string, terminalSandbox: boolean | undefined): string[] {
  if (typeof terminalSandbox !== "boolean") throw new AntigravityPolicyError("sandbox");
  if (approval !== "never" && approval !== "on-request") throw new AntigravityPolicyError("approval_policy");
  // Without per-session workers, agy merges every open session's workspace Skills, rules and MCP servers.
  return [...antigravityAcpArgs(nexusHome), "--process-per-session", ...(terminalSandbox ? ["--sandbox"] : []),
    ...(approval === "never" ? ["--dangerously-skip-permissions"] : [])];
}

export function antigravityErrorBody(error: AntigravityPolicyError) {
  return { error: error.code, reason: error.reason, message: error.message };
}

export function readAntigravityPolicyError(body: unknown): AntigravityPolicyError | undefined {
  if (!body || typeof body !== "object" || !("error" in body) || body.error !== "antigravity_execution_blocked" ||
      !("reason" in body) || typeof body.reason !== "string" || !Object.hasOwn(messages, body.reason)) return;
  return new AntigravityPolicyError(body.reason as AntigravityReason);
}

export class AntigravityUncertainError extends Error {
  readonly code = "antigravity_prompt_uncertain";
  constructor() {
    super("The Antigravity response could not be confirmed. Check the conversation and the work before sending again.");
  }
}
