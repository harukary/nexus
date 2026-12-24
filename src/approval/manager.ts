import type { ApprovalMethod } from "./types.js";
import type { BackendKind } from "../backends/port.js";
import { SqliteStore } from "../storage/sqlite.js";

export class ApprovalManager {
  constructor(private readonly store: SqliteStore) {}

  registerPending(input: {
    requestKey: string;
    workspaceId: string;
    threadId: string;
    turnId: string;
    backendKind: BackendKind;
    method: ApprovalMethod;
    payloadJson: string;
  }): boolean {
    return this.store.addPendingApproval(input);
  }

  hasDeclinedInSameTurn(input: {
    workspaceId: string;
    threadId: string;
    turnId: string;
    method: ApprovalMethod;
  }): boolean {
    return this.store.hasDeclinedApprovalInSameTurn(input);
  }

  hasPending(requestKey: string): boolean {
    return this.store.hasPendingApproval(requestKey);
  }

  accept(requestKey: string): boolean {
    return this.store.resolveApproval(requestKey, "accepted");
  }

  decline(requestKey: string): boolean {
    return this.store.resolveApproval(requestKey, "declined");
  }

  orphan(requestKey: string): boolean {
    return this.store.resolveApproval(requestKey, "orphaned");
  }

  beginForwarding(requestKey: string, decision: "accept" | "decline"): boolean {
    return this.store.beginApprovalForwarding(requestKey, decision);
  }

  finishForwarding(requestKey: string, decision: "accept" | "decline"): boolean {
    return this.store.finishApprovalForwarding(requestKey, decision === "accept" ? "accepted" : "declined");
  }

  failForwarding(requestKey: string, status: "orphaned" | "uncertain"): boolean {
    return this.store.finishApprovalForwarding(requestKey, status);
  }
}
