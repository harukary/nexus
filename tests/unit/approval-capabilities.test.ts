import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { readApprovalCapabilities } from "../../src/approval/capabilities.js";
import { ClaudeCliClient } from "../../src/backends/claude/client.js";
import { OpencodeClient } from "../../src/backends/opencode/client.js";

function opencode() {
  const receipts = vi.fn(), approvals: Array<{ requestKey: string; payloadJson: string }> = [];
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp", env: {},
    resolveSessionBinding: () => null, resolveSessionDirectory: () => "/tmp", rememberSessionBinding: () => {},
    forgetSessionBinding: () => {}, onApprovalRequest: (event) => approvals.push(event), onInteractionReceipt: receipts });
  const internal = client as any;
  internal.ensureStarted = vi.fn(async () => {});
  internal.request = vi.fn(async () => ({}));
  const event = (type: string, data: unknown) => internal.handleSseFrame(`data: ${JSON.stringify({ type, data })}\n\n`);
  const ask = (id: string, messageID: string) => event("permission.asked", { id, sessionID: "session", action: "external_directory",
    resources: ["/other/*"], save: ["/other/*"], source: { type: "tool", messageID, id: "call-" + id } });
  return { client, internal, receipts, approvals, event, ask };
}

describe("OpenCode approvals", () => {
  it("settles only the siblings its own rejection cascades to", async () => {
    const f = opencode();
    f.ask("first", "message-1"); f.ask("sibling", "message-1"); f.ask("later", "message-2");
    expect(readApprovalCapabilities(f.approvals[0]!.payloadJson)).toMatchObject({
      actions: ["accept", "accept_always", "decline"], declineEffect: "interrupt", group: "session:message-1" });
    await f.client.submitApproval({ requestKey: "opencode:permission:first", decision: "decline" });
    f.event("permission.replied", { requestID: "sibling", sessionID: "session", reply: "reject" });
    f.event("permission.replied", { requestID: "later", sessionID: "session", reply: "reject" });
    expect(f.receipts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestId: "opencode:permission:sibling", decision: "decline", observed: true }));
    await f.client.close();
  });

  it("sends instructions and the remembered grant in the provider's vocabulary", async () => {
    const f = opencode();
    f.ask("first", "message-1"); f.ask("second", "message-2");
    await f.client.submitApproval({ requestKey: "opencode:permission:first", decision: "decline", message: "use docs" });
    await f.client.submitApproval({ requestKey: "opencode:permission:second", decision: "accept", action: "accept_always" });
    expect(f.internal.request.mock.calls.map((call: any[]) => call[1].json)).toEqual([
      { decision: "reject", message: "use docs" }, { decision: "always" }]);
    await f.client.close();
  });
});

describe("Claude approvals", () => {
  it.each([
    [{ decision: "accept" as const }, { behavior: "allow", updatedInput: { command: "touch a.txt" } }],
    [{ decision: "accept" as const, action: "accept_always" as const }, { behavior: "allow", updatedInput: { command: "touch a.txt" },
      updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "touch a.txt" }], behavior: "allow", destination: "localSettings" }] }],
    [{ decision: "decline" as const, message: "not that" }, { behavior: "deny", message: "not that" }]
  ])("round-trips a native permission prompt: %j", async (answer, expected) => {
    const approvals: Array<{ requestKey: string; method: string; payloadJson: string }> = [], streams: string[] = [];
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(),
      onApprovalRequest: (event) => approvals.push(event), onStreamEvent: (event) => streams.push(event.payloadJson) });
    const buildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-permission-cli.mjs"), ...buildArgs(input)];
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "approval", message: "go" });
      await vi.waitFor(() => expect(approvals).toHaveLength(1));
      expect(approvals[0]!.method).toBe("command");
      expect(readApprovalCapabilities(approvals[0]!.payloadJson)).toMatchObject({
        actions: ["accept", "accept_always", "decline", "interrupt"], remember: { scope: "local", targets: ["Bash(touch a.txt)"] } });
      await client.submitApproval({ requestKey: approvals[0]!.requestKey, ...answer });
      await client.waitUntilThreadIdle({ threadId: sent.threadId });
      const reply = streams.map((raw) => JSON.parse(raw).item).find((item) => item.type === "agentMessage");
      expect(JSON.parse(reply.text)).toEqual(expected);
      await expect(client.submitApproval({ requestKey: approvals[0]!.requestKey, ...answer })).rejects.toThrow();
    } finally { await client.close(); }
  });

  it("ends a turn the user stops from the prompt as interrupted, not failed", async () => {
    const approvals: Array<{ requestKey: string }> = [], lifecycle: string[] = [];
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(),
      onApprovalRequest: (event) => approvals.push(event), onLifecycleEvent: (event) => lifecycle.push(event.eventType) });
    const buildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-permission-cli.mjs"), ...buildArgs(input)];
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "approval", message: "go" });
      await vi.waitFor(() => expect(approvals).toHaveLength(1));
      await client.submitApproval({ requestKey: approvals[0]!.requestKey, decision: "decline", action: "interrupt" });
      await client.waitUntilThreadIdle({ threadId: sent.threadId });
      await vi.waitFor(() => expect(lifecycle).toContain("backend.claude.turn_interrupted"));
      expect(lifecycle).not.toContain("backend.claude.turn_failed");
    } finally { await client.close(); }
  });
});
