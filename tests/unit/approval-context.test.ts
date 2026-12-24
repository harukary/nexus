import { describe, expect, it } from "vitest";

import { approvalDedupeKey, buildApprovalContext } from "../../src/approval/context.js";

describe("approval context", () => {
  it("builds command context and summary", () => {
    const ctx = buildApprovalContext({
      requestKey: "s:srv-approval-1",
      workspaceId: "default",
      threadId: "thread-1",
      turnId: "turn-1",
      method: "command",
      payloadJson: JSON.stringify({
        itemId: "item-1",
        reason: "network access required",
        command: "curl https://example.com",
        cwd: "/tmp/repo"
      })
    });

    expect(ctx.approvable).toBe(true);
    expect(ctx.commandText).toBe("curl https://example.com");
    expect(ctx.cwd).toBe("/tmp/repo");
    expect(ctx.requestIdType).toBe("v2-id-string");
    expect(ctx.summaryText).toContain("Command: curl https://example.com");
    expect(approvalDedupeKey(ctx)).toContain("thread-1|turn-1|command|network access required|item-1");
  });

  it("marks approval non-approvable when required fields are missing", () => {
    const ctx = buildApprovalContext({
      requestKey: "n:42",
      workspaceId: "default",
      threadId: "thread-2",
      turnId: "turn-2",
      method: "command",
      payloadJson: JSON.stringify({
        reason: "needs approval"
      })
    });

    expect(ctx.approvable).toBe(false);
    expect(ctx.missingFields).toContain("command");
    expect(ctx.missingFields).toContain("itemId");
    expect(ctx.summaryText).toContain("cannot be approved");
    expect(ctx.requestIdType).toBe("v2-id-number");
  });

  it("supports legacy v1 command array format", () => {
    const ctx = buildApprovalContext({
      requestKey: "appr-v1-1",
      workspaceId: "default",
      threadId: "thread-v1-1",
      turnId: "call-v1-1",
      method: "command",
      payloadJson: JSON.stringify({
        command: ["/bin/zsh", "-lc", "echo hello"],
        cwd: "/tmp/repo"
      })
    });

    expect(ctx.commandText).toBe("/bin/zsh -lc echo hello");
    expect(ctx.requestIdType).toBe("v1-legacy");
  });

  it("allows external_directory approvals without command when path metadata is present", () => {
    const ctx = buildApprovalContext({
      requestKey: "s:ext-dir-1",
      workspaceId: "default",
      threadId: "thread-ext-1",
      turnId: "turn-ext-1",
      method: "command",
      payloadJson: JSON.stringify({
        itemId: "tool-1",
        reason: "external_directory",
        filepath: "/Users/example/.nexus/artifacts/generated/example.png",
        parentDir: "/Users/example/.nexus/artifacts/generated",
        patterns: ["/Users/example/.nexus/artifacts/generated/*"],
        cwd: "/workspace/project-a"
      })
    });

    expect(ctx.approvable).toBe(true);
    expect(ctx.missingFields).not.toContain("command");
    expect(ctx.filepath).toBe("/Users/example/.nexus/artifacts/generated/example.png");
    expect(ctx.parentDir).toBe("/Users/example/.nexus/artifacts/generated");
    expect(ctx.patterns).toEqual(["/Users/example/.nexus/artifacts/generated/*"]);
    expect(ctx.summaryText).toContain("Target: /Users/example/.nexus/artifacts/generated/example.png");
  });

  it("builds permission approval context", () => {
    const ctx = buildApprovalContext({
      requestKey: "s:srv-permission-1",
      workspaceId: "default",
      threadId: "thread-3",
      turnId: "turn-3",
      method: "permission",
      payloadJson: JSON.stringify({
        itemId: "item-permission-1",
        reason: "needs broader access",
        permission: "danger-full-access"
      })
    });

    expect(ctx.approvable).toBe(true);
    expect(ctx.permission).toBe("danger-full-access");
    expect(ctx.summaryText).toContain("Permission: danger-full-access");
    expect(approvalDedupeKey(ctx)).toContain("thread-3|turn-3|permission|needs broader access|item-permission-1");
  });

  it("dedupe key distinguishes external-directory approvals with different targets", () => {
    const a = buildApprovalContext({
      requestKey: "s:a",
      workspaceId: "ws",
      threadId: "thread-1",
      turnId: "turn-1",
      method: "command",
      payloadJson: JSON.stringify({
        itemId: "item-1",
        reason: "external_directory",
        cwd: "/tmp",
        filepath: "/tmp/a.txt",
        parentDir: "/tmp",
        patterns: ["*.txt"]
      })
    });
    const b = buildApprovalContext({
      requestKey: "s:b",
      workspaceId: "ws",
      threadId: "thread-1",
      turnId: "turn-1",
      method: "command",
      payloadJson: JSON.stringify({
        itemId: "item-1",
        reason: "external_directory",
        cwd: "/tmp",
        filepath: "/tmp/b.txt",
        parentDir: "/tmp",
        patterns: ["*.txt"]
      })
    });

    expect(approvalDedupeKey(a)).not.toBe(approvalDedupeKey(b));
  });
});
