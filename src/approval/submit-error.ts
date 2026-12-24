import { ApprovalContextMissingError } from "../backends/send-error.js";

/** Only an explicit adapter fact establishes lost context. A transport failure is not a rejected decision. */
export function classifyApprovalSubmitError(error: unknown): {
  status: "orphaned" | "uncertain";
  errorCode: string;
} {
  return error instanceof ApprovalContextMissingError
    ? { status: "orphaned", errorCode: "approval_context_lost" }
    : { status: "uncertain", errorCode: "approval_resolution_uncertain" };
}
