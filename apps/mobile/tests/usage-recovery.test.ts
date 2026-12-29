import { describe, expect, it } from "vitest";
import type { ConversationMessage, ConversationTurn } from "@nexus/client/types";
import { snapshotMerges, timelinePage } from "../../packages/client/test-fixtures/thread-contract";
import { findThreadQuotaStop, lastReportedQuotaWork, quotaRecoveryWorkCursor } from "../../packages/client/src/usageRecovery";

const failed = {
  conversationId: "thread", current: true, backendKind: "codex", backendSessionId: "native",
  turnId: "stopped", status: "failed", updatedAt: "2026-12-29T05:00:00Z", requestedModel: "gpt-5-codex"
} satisfies ConversationTurn;
const completed: ConversationTurn = { ...failed, turnId: "prior", status: "completed", updatedAt: "2026-12-29T04:00:00Z" };
const snapshot = { ...snapshotMerges[0]!.current, turns: [failed, completed] };
const failure = {
  conversationId: "thread", messageId: 3, inContext: true, direction: "outbound", kind: "assistant", phase: "final",
  turnId: "stopped", execution: { backendKind: "codex", backendSessionId: "native", turnId: "stopped", itemId: "failure" },
  text: "codex error: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.",
  sourceConversationId: null, sourceMessageId: null, committedSeq: 3, fileRefs: [], artifactIds: [], mediaUrls: [],
  revision: 1, createdAt: failed.updatedAt, updatedAt: failed.updatedAt
} satisfies ConversationMessage;

function timeline(message: ConversationMessage = failure) {
  const page = timelinePage(1, 1);
  return { ...page, blocks: [{ ...page.blocks[0]!, lastId: message.messageId, parts: [{ kind: "message" as const, message }] }] };
}

describe("quota stop recovery in the thread UI", () => {
  it("recognizes the persisted terminal Codex provider failure", () => {
    expect(findThreadQuotaStop(snapshot, timeline())).toMatchObject({
      backend: "codex", model: "gpt-5-codex", failureMessageId: 3, lastCompletedAt: completed.updatedAt, resetAt: null
    });
  });

  it("recognizes turn lifecycle error rows and shows only a dated reset from the matching failure", () => {
    const error = { ...failure, kind: "error", execution: { ...failure.execution, itemId: null } };
    const report = "You've hit your usage limit. Try again at ";
    expect(findThreadQuotaStop(snapshot, timeline({ ...error, text: report + "2026-12-29T12:30:00+09:00." }))?.resetAt)
      .toBe("2026-12-29T12:30:00+09:00");
    expect(findThreadQuotaStop(snapshot, timeline({ ...error, text: report + "12:30." }))?.resetAt).toBeNull();
  });

  it.each([
    { ...failure, direction: "inbound" },
    { ...failure, execution: { ...failure.execution, itemId: "normal-reply" } },
    { ...failure, execution: { ...failure.execution, backendSessionId: "different-session" } },
    { ...failure, execution: { ...failure.execution, turnId: "prior" } },
    { ...failure, execution: { ...failure.execution, backendKind: "claude" } },
    { ...failure, conversationId: "another-thread" },
    { ...failure, phase: "streaming" },
    { ...failure, text: "codex error: 429 Too Many Requests" },
    { ...failure, text: "codex error: app-server process exited (code=1, signal=null)" }
  ] satisfies ConversationMessage[])("ignores unrelated or nonterminal timeline rows %#", message => {
    expect(findThreadQuotaStop(snapshot, timeline(message))).toBeNull();
  });

  it("requires Claude's adapter failure marker even if a reply quotes the same limit notice", () => {
    const claude = { ...snapshot, turns: [{ ...failed, backendKind: "claude" as const }] };
    const error = { ...failure, text: "claude error: You've hit your limit · resets 9pm", execution: { ...failure.execution, backendKind: "claude" as const } };
    expect(findThreadQuotaStop(claude, timeline(error))).toMatchObject({ backend: "claude", resetAt: null });
    expect(findThreadQuotaStop(claude, timeline({ ...error, execution: { ...error.execution, itemId: "assistant-17" } }))).toBeNull();
  });

  it("recognizes OpenCode free-tier exhaustion only on a terminal adapter failure", () => {
    const opencode = { ...snapshot, turns: [{ ...failed, backendKind: "opencode" as const }] };
    const error = { ...failure, text: "opencode error: Free usage exceeded, subscribe to Go",
      execution: { ...failure.execution, backendKind: "opencode" as const } };
    expect(findThreadQuotaStop(opencode, timeline(error))).toMatchObject({ backend: "opencode", resetAt: null });
    expect(findThreadQuotaStop(opencode, timeline({ ...error, execution: { ...error.execution, itemId: "reply" } }))).toBeNull();
    expect(findThreadQuotaStop(opencode, timeline({ ...error, text: "opencode error: Model not found" }))).toBeNull();
  });

  it("ignores recovery prompts on archived Threads", () => {
    expect(findThreadQuotaStop({...snapshot,conversation:{...snapshot.conversation,archivedAt:failed.updatedAt}},timeline())).toBeNull();
  });

  it("ignores a stale stop after another turn starts or finishes", () => {
    for (const status of ["running", "completed", "failed"] as const) {
      const later = { ...failed, turnId: "new", status, updatedAt: "2026-12-29T05:15:00Z" };
      expect(findThreadQuotaStop({ ...snapshot, turns: [completed, later, failed] }, timeline())).toBeNull();
    }
    expect(findThreadQuotaStop({ ...snapshot, turns: [{ ...failed, current: false }] }, timeline())).toBeNull();
  });

  it("separates individual provider-reported work completion from unfinished and unrelated work", () => {
    const stop = findThreadQuotaStop(snapshot, timeline())!;
    const tool: ConversationMessage = { ...failure, kind: "tool", text: "Edit file · Completed\npath.ts" };
    expect(lastReportedQuotaWork(stop, [
      tool,
      { ...tool, text: "External action · Failed" },
      { ...tool, text: "External action · Running", phase: "streaming" },
      { ...tool, text: "Unrelated · Completed", execution: { ...failure.execution, turnId: "prior" } }
    ])).toBe("Edit file · Completed");
    expect(quotaRecoveryWorkCursor({ kind: "work", firstId: 10, lastId: 73, count: 52, activeCount: 0, revision: 1 }))
      .toEqual({ first: 10, last: 73, after: 23 });
  });

  it("does not present regular thread recovery in Bot threads", () => {
    expect(findThreadQuotaStop({ ...snapshot, conversation: { ...snapshot.conversation, botId: "bot" } }, timeline())).toBeNull();
  });
});
