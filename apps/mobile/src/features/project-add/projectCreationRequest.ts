import { NexusApiError, type NexusApiClient } from "@nexus/client/client";
import type { ProjectCreationRequest } from "@nexus/client/types";

export type PendingProjectCreation = {
  serverId: string;
  deviceId: string;
  request: ProjectCreationRequest;
  savedAt: number;
  acknowledged: boolean;
};

const RESUBMISSION_WINDOW_MS = 24 * 60 * 60_000;

export async function reconcileProjectCreation(
  client: Pick<NexusApiClient, "getProjectCreation" | "submitProjectCreation">,
  pending: PendingProjectCreation,
  signal: AbortSignal
) {
  try {
    return await client.getProjectCreation(pending.request.requestId, signal);
  } catch (error) {
    if (!(error instanceof NexusApiError) || error.code !== "project_creation_not_found" ||
        pending.acknowledged || Date.now() - pending.savedAt > RESUBMISSION_WINDOW_MS || signal.aborted) throw error;
    return client.submitProjectCreation(pending.request, signal);
  }
}
