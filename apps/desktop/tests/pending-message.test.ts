import { describe, expect, it } from "vitest";
import {
  hasCanonicalPendingMessage,
  shouldClearAcceptedBubble,
  shouldRenderPendingBubble,
  shouldShowPendingSpinner,
  shouldSuppressPendingBanner,
  type PendingMessageBubble
} from "@nexus/client/pendingMessage";
import type { TimelineEntry } from "@nexus/client/timeline";
import type { ConversationMessage } from "@nexus/client/types";

function makeMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    messageId: 20,
    conversationId: "thread-1",
    inContext: true,
    turnId: "turn-2",
    direction: "inbound",
    kind: "user",
    phase: "final",
    text: "Desktop message",
    fileRefs: [],
    artifactIds: [],
    mediaUrls: [],
    sourceConversationId: null,
    sourceMessageId: null,
    committedSeq: 20,
    revision: 1,
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides
  };
}

function userEntry(msg: ConversationMessage): TimelineEntry {
  return { kind: "user", msg, firstId: msg.messageId, lastId: msg.messageId, running: false };
}

describe("pending user message bubble (Desktop)", () => {
  it("transitions cleanly from sending to accepted without duplicate bubbles or lingering spinner", () => {
    const baseline = [userEntry(makeMessage({ messageId: 20, text: "Previous" }))];
    const sending: PendingMessageBubble = {
      clientRequestId: "req-1",
      phase: "sending",
      submitting: true,
      text: "Desktop message",
      fileRefs: [],
      artifactIds: ["art-1"],
      baselineLastMessageId: 20,
      baselineLatestSeq: 20
    };

    expect(shouldRenderPendingBubble(baseline, sending, true)).toBe(true);
    expect(shouldShowPendingSpinner(sending)).toBe(true);
    expect(shouldSuppressPendingBanner(sending, baseline, true)).toBe(true);

    // Accepted before timeline refresh finishes: bubble remains, spinner immediately stops.
    const accepted: PendingMessageBubble = { ...sending, phase: "accepted", submitting: false };
    expect(shouldRenderPendingBubble(baseline, accepted, true)).toBe(true);
    expect(shouldShowPendingSpinner(accepted)).toBe(false);
    expect(shouldClearAcceptedBubble(baseline, accepted, 20)).toBe(false);

    // Canonical user message arrives: pending bubble disappears with no duplication.
    const refreshed = [
      ...baseline,
      userEntry(makeMessage({ messageId: 21, text: "Desktop message", artifactIds: ["art-1"] }))
    ];
    expect(hasCanonicalPendingMessage(refreshed, accepted)).toBe(true);
    expect(shouldRenderPendingBubble(refreshed, accepted, true)).toBe(false);
    expect(shouldClearAcceptedBubble(refreshed, accepted, 21)).toBe(true);
  });

  it("stops the spinner and restores the pending warning banner on uncertain delivery", () => {
    const baseline = [userEntry(makeMessage({ messageId: 20, text: "Desktop uncertain fixture" }))];
    const uncertain: PendingMessageBubble = {
      clientRequestId: "req-2",
      phase: "uncertain",
      submitting: false,
      text: "Desktop uncertain fixture",
      fileRefs: [],
      artifactIds: [],
      baselineLastMessageId: 20,
      baselineLatestSeq: 20
    };

    expect(shouldShowPendingSpinner(uncertain)).toBe(false);
    expect(shouldSuppressPendingBanner(uncertain, baseline, true)).toBe(false);
    expect(shouldRenderPendingBubble(baseline, uncertain, true)).toBe(true);

    // When the host records an unconfirmed canonical message, suppress the duplicate bubble.
    const withUnconfirmed = [
      ...baseline,
      userEntry(makeMessage({ messageId: 21, text: "Desktop uncertain fixture", phase: "unconfirmed" }))
    ];
    expect(shouldRenderPendingBubble(withUnconfirmed, uncertain, true)).toBe(false);
    expect(shouldSuppressPendingBanner(uncertain, withUnconfirmed, true)).toBe(false);
  });

  it("hides the pending bubble on rejection and renders attachment-only bubbles cleanly", () => {
    const rejected: PendingMessageBubble = {
      clientRequestId: "req-3",
      phase: "rejected",
      submitting: false,
      text: "Rejected text",
      fileRefs: [],
      artifactIds: []
    };
    expect(shouldRenderPendingBubble([], rejected, true)).toBe(false);
    expect(shouldShowPendingSpinner(rejected)).toBe(false);

    const attachmentOnly: PendingMessageBubble = {
      clientRequestId: "req-4",
      phase: "sending",
      submitting: true,
      text: "",
      fileRefs: [],
      artifactIds: ["art-img"],
      baselineLastMessageId: 0,
      baselineLatestSeq: 0
    };
    expect(shouldRenderPendingBubble([], attachmentOnly, true)).toBe(true);
    expect(shouldShowPendingSpinner(attachmentOnly)).toBe(true);
    expect(shouldSuppressPendingBanner(attachmentOnly, [], true)).toBe(true);

    // Empty thread with historical anchor disabled still suppresses bubble if not viewing latest.
    expect(shouldRenderPendingBubble([], attachmentOnly, false)).toBe(false);
    expect(shouldSuppressPendingBanner(attachmentOnly, [], false)).toBe(false);
  });
});
