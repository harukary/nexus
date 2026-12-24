import { describe, expect, it, vi } from "vitest";

import { NexusApiError } from "@nexus/client/client";
import type { ProjectCreationOperation } from "@nexus/client/types";
import { reconcileProjectCreation, type PendingProjectCreation } from "../src/features/project-add/projectCreationRequest";

const request = {
  serverId: "host-a", deviceId: "device-a", acknowledged: false,
  request: { requestId: "pending-operation-uuid", source: { kind: "new" } as const, parentPath: "/tmp/projects", folderName: "new-project" }
};
const operation: ProjectCreationOperation = {
  id: request.request.requestId, status: "running", stage: "initializing",
  destination: "/tmp/projects/new-project", project: null, error: null, retainedDirectory: false
};

function clientForMissingOperation() {
  return {
    getProjectCreation: vi.fn().mockRejectedValue(new NexusApiError("not_found", "missing", 404, "project_creation_not_found")),
    submitProjectCreation: vi.fn().mockResolvedValue(operation)
  };
}

describe("mobile project creation reconciliation", () => {
  it("recovers a lost response by checking status before resending", async () => {
    const client = clientForMissingOperation();
    client.getProjectCreation.mockResolvedValueOnce(operation);
    const signal = new AbortController().signal;
    expect(await reconcileProjectCreation(client, { ...request, savedAt: Date.now() }, signal)).toBe(operation);
    expect(client.getProjectCreation).toHaveBeenCalledWith(request.request.requestId, signal);
    expect(client.submitProjectCreation).not.toHaveBeenCalled();
  });

  it("resends only the original saved payload when there is no record of a recent unacknowledged request", async () => {
    const client = clientForMissingOperation();
    const signal = new AbortController().signal;
    expect(await reconcileProjectCreation(client, { ...request, savedAt: Date.now() }, signal)).toBe(operation);
    expect(client.submitProjectCreation).toHaveBeenCalledExactlyOnceWith(request.request, signal);
  });

  it.each([
    { acknowledged: true, age: 100, abort: false },
    { acknowledged: false, age: 48 * 60 * 60_000, abort: false },
    { acknowledged: false, age: 100, abort: true }
  ])("does not restart an acknowledged, stale or abandoned operation", async ({ acknowledged, age, abort }) => {
    const client = clientForMissingOperation();
    const controller = new AbortController();
    if (abort) controller.abort();
    const pending: PendingProjectCreation = { ...request, acknowledged, savedAt: Date.now() - age };
    await expect(reconcileProjectCreation(client, pending, controller.signal)).rejects.toHaveProperty("code", "project_creation_not_found");
    expect(client.submitProjectCreation).not.toHaveBeenCalled();
  });
});
