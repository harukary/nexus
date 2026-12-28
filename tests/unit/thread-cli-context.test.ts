import { describe, expect, it } from "vitest";
import { threadCliContext } from "../../src/backends/thread-cli-context.js";

describe("threadCliContext", () => {
  it("omits default workspace and unused backend kind when conversation ID is supplied", () => {
    const text = threadCliContext("antigravity", { workspaceId: "default", conversationId: "conv_123" });
    expect(text).toContain("NEXUS_CONVERSATION_ID='conv_123'");
    expect(text).not.toContain("NEXUS_WORKSPACE_ID=");
    expect(text).not.toContain("NEXUS_BACKEND_KIND=");
    expect(text).toContain("not the shared provider process environment");
  });

  it("includes NEXUS_WORKSPACE_ID for non-default workspaces and escapes single quotes", () => {
    const text = threadCliContext("antigravity", { workspaceId: "team-a", conversationId: "conv'123" });
    expect(text).toContain("NEXUS_CONVERSATION_ID='conv'\\''123'");
    expect(text).toContain("NEXUS_WORKSPACE_ID='team-a'");
    expect(text).not.toContain("NEXUS_BACKEND_KIND=");
  });
});
