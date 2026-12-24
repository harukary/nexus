import {z} from "zod";

/** What one native approval request can be answered with. Adapters publish it
 * with the request; the host validates against it and clients render from it. */
export const approvalActionSchema = z.enum(["accept", "accept_always", "decline", "interrupt"]);
export type ApprovalAction = z.infer<typeof approvalActionSchema>;

const capabilitiesSchema = z.object({
  actions: z.array(approvalActionSchema).min(1),
  /** What a plain decline does to the running turn. */
  declineEffect: z.enum(["continue", "interrupt", "unknown"]),
  /** A decline may carry instructions, after which the turn continues. */
  message: z.boolean(),
  remember: z.object({scope: z.enum(["project", "session", "local"]), targets: z.array(z.string())}).optional(),
  /** Requests sharing a group are declined together by the provider. */
  group: z.string().optional()
});
export type ApprovalCapabilities = z.infer<typeof capabilitiesSchema>;

export function readApprovalCapabilities(payloadJson: string): ApprovalCapabilities {
  try {
    const parsed = capabilitiesSchema.safeParse((JSON.parse(payloadJson) as {capabilities?: unknown}).capabilities);
    if (parsed.success) return parsed.data;
  } catch {
    // Rows recorded before capabilities existed offer the two universal answers.
  }
  return {actions: ["accept", "decline"], declineEffect: "unknown", message: false};
}

export function decisionOf(action: ApprovalAction): "accept" | "decline" {
  return action === "accept" || action === "accept_always" ? "accept" : "decline";
}

/** The answer handed to an adapter. `decision` is what gets persisted. */
export interface ApprovalSubmission {
  requestKey: string;
  decision: "accept" | "decline";
  action?: ApprovalAction;
  message?: string;
}
