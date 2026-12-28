import { describe, expect, it, vi } from "vitest";
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

import {
  hasCanonicalPendingMessage,
  matchesPendingMessage,
  shouldClearAcceptedBubble,
  shouldRenderPendingBubble,
  shouldShowPendingSpinner,
  shouldSuppressPendingBanner,
  type PendingMessageBubble
} from "@nexus/client/pendingMessage";
import type { TimelineEntry } from "@nexus/client/timeline";
import type { ConversationMessage } from "@nexus/client/types";
import { createPendingFork, createPendingSend, transitionPendingSend } from "../src/state/localStore";
import { resolveMobilePendingBubble } from "../src/features/conversation/pendingBubble";

function makeMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    messageId: 10,
    conversationId: "conv-1",
    inContext: true,
    turnId: "turn-1",
    direction: "inbound",
    kind: "user",
    phase: "final",
    text: "Hello world",
    fileRefs: [],
    artifactIds: [],
    mediaUrls: [],
    sourceConversationId: null,
    sourceMessageId: null,
    committedSeq: 10,
    revision: 1,
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides
  };
}

function userEntry(msg: ConversationMessage): TimelineEntry {
  return { kind: "user", msg, firstId: msg.messageId, lastId: msg.messageId, running: false };
}

function makeBubble(overrides: Partial<PendingMessageBubble> = {}): PendingMessageBubble {
  return {
    clientRequestId: "mob_1",
    phase: "sending",
    submitting: true,
    text: "Hello world",
    fileRefs: [],
    artifactIds: [],
    baselineLastMessageId: 10,
    baselineLatestSeq: 10,
    ...overrides
  };
}

describe("pending user message bubble (Mobile)", () => {
  it("shows the spinner only while sending is actively in flight", () => {
    expect(shouldShowPendingSpinner(makeBubble({ phase: "sending", submitting: true }))).toBe(true);
    expect(shouldShowPendingSpinner(makeBubble({ phase: "sending", submitting: false }))).toBe(false);
    expect(shouldShowPendingSpinner(makeBubble({ phase: "uncertain", submitting: false }))).toBe(false);
    expect(shouldShowPendingSpinner(makeBubble({ phase: "uncertain", submitting: true }))).toBe(false);
    expect(shouldShowPendingSpinner(makeBubble({ phase: "accepted", submitting: false }))).toBe(false);
    expect(shouldShowPendingSpinner(makeBubble({ phase: "rejected", submitting: false }))).toBe(false);
    expect(shouldShowPendingSpinner(null)).toBe(false);
  });

  it("integrates the sending bar into the timeline bubble only during active in-flight send at latest", () => {
    const entries = [userEntry(makeMessage({ messageId: 10, text: "Earlier" }))];
    const sending = makeBubble({ phase: "sending", submitting: true });
    expect(shouldRenderPendingBubble(entries, sending, true)).toBe(true);
    expect(shouldSuppressPendingBanner(sending, entries, true)).toBe(true);

    // When scrolled into historical context, do not hide the banner or append after old messages.
    expect(shouldRenderPendingBubble(entries, sending, false)).toBe(false);
    expect(shouldSuppressPendingBanner(sending, entries, false)).toBe(false);

    // Uncertain / rejected / non-submitting reserved keep the warning bar visible with no spinner.
    const uncertain = makeBubble({ phase: "uncertain", submitting: false });
    expect(shouldRenderPendingBubble(entries, uncertain, true)).toBe(true);
    expect(shouldSuppressPendingBanner(uncertain, entries, true)).toBe(false);

    const reopenedReserved = makeBubble({ phase: "sending", submitting: false });
    expect(shouldRenderPendingBubble(entries, reopenedReserved, true)).toBe(true);
    expect(shouldSuppressPendingBanner(reopenedReserved, entries, true)).toBe(false);

    const rejected = makeBubble({ phase: "rejected", submitting: false });
    expect(shouldRenderPendingBubble(entries, rejected, true)).toBe(false);
    expect(shouldSuppressPendingBanner(rejected, entries, true)).toBe(false);
  });

  it("deduplicates against canonical messages created after baseline without hiding repeated older text", () => {
    const bubble = makeBubble({ text: "ok", baselineLastMessageId: 10 });
    const earlierSame = [userEntry(makeMessage({ messageId: 10, text: "ok" }))];
    expect(hasCanonicalPendingMessage(earlierSame, bubble)).toBe(false);
    expect(shouldRenderPendingBubble(earlierSame, bubble, true)).toBe(true);

    const arrivedCanonical = [
      ...earlierSame,
      userEntry(makeMessage({ messageId: 11, text: " ok \r\n" }))
    ];
    expect(hasCanonicalPendingMessage(arrivedCanonical, bubble)).toBe(true);
    expect(shouldRenderPendingBubble(arrivedCanonical, bubble, true)).toBe(false);
    expect(shouldSuppressPendingBanner(bubble, arrivedCanonical, true)).toBe(false);

    // Unknown baseline (e.g. hydrated after restart) never suppresses against older messages.
    const unknownBaseline = makeBubble({ text: "ok", baselineLastMessageId: null });
    expect(matchesPendingMessage(makeMessage({ messageId: 99, text: "ok" }), unknownBaseline)).toBe(false);
  });

  it("supports attachment-only messages and matches artifact/file metadata order-independently", () => {
    const bubble = makeBubble({
      text: "",
      artifactIds: ["art-2", "art-1"],
      fileRefs: [{ rootId: "primary", path: "src/a.ts", kind: "file", startLine: 10 }],
      baselineLastMessageId: 5
    });
    expect(shouldRenderPendingBubble([], bubble, true)).toBe(true);

    const mismatched = makeMessage({ messageId: 6, text: "", artifactIds: ["art-1"], fileRefs: bubble.fileRefs });
    expect(matchesPendingMessage(mismatched, bubble)).toBe(false);

    const matched = makeMessage({
      messageId: 6,
      text: "",
      artifactIds: ["art-1", "art-2"],
      fileRefs: [{ rootId: "primary", path: "src/a.ts", startLine: 10 }]
    });
    expect(matchesPendingMessage(matched, bubble)).toBe(true);
    expect(shouldRenderPendingBubble([userEntry(matched)], bubble, true)).toBe(false);
  });

  it("keeps an accepted bridge bubble without spinner until the canonical message arrives or timeline advances", () => {
    const accepted = makeBubble({ phase: "accepted", submitting: false, baselineLastMessageId: 10, baselineLatestSeq: 10 });
    const oldEntries = [userEntry(makeMessage({ messageId: 10, text: "Earlier" }))];
    expect(shouldShowPendingSpinner(accepted)).toBe(false);
    expect(shouldRenderPendingBubble(oldEntries, accepted, true)).toBe(true);
    expect(shouldClearAcceptedBubble(oldEntries, accepted, 10)).toBe(false);

    // Exact canonical message appears even before seq check advances.
    const withCanonical = [...oldEntries, userEntry(makeMessage({ messageId: 11, text: "Hello world" }))];
    expect(shouldRenderPendingBubble(withCanonical, accepted, true)).toBe(false);
    expect(shouldClearAcceptedBubble(withCanonical, accepted, 10)).toBe(true);

    // Or refreshed timeline advances past baseline with a newer user message.
    const normalized = [...oldEntries, userEntry(makeMessage({ messageId: 11, text: "Normalized text" }))];
    expect(shouldClearAcceptedBubble(normalized, accepted, 12)).toBe(true);
  });

  it("does not suppress pending user bubbles against automated or assistant messages", () => {
    const bubble = makeBubble({ text: "Same text", baselineLastMessageId: 10 });
    const automated: TimelineEntry = {
      kind: "automated",
      msg: makeMessage({ messageId: 11, text: "Same text", automated: "automation" }),
      firstId: 11,
      lastId: 11,
      running: false
    };
    const assistant: TimelineEntry = {
      kind: "assistant",
      msg: makeMessage({ messageId: 12, text: "Same text", direction: "outbound", kind: "assistant" }),
      firstId: 12,
      lastId: 12,
      running: false
    };
    expect(hasCanonicalPendingMessage([automated, assistant], bubble)).toBe(false);
  });

  it("resolves Mobile pendingSend states across sending, uncertain, rejected, accepted, and non-send ops", () => {
    const reserved = createPendingSend({
      clientRequestId: "mob_1",
      text: "Hello world",
      artifactIds: ["art-1"]
    });
    const active = makeBubble({ clientRequestId: "mob_1", artifactIds: ["art-1"] });

    // In-flight send shows bubble with spinner.
    expect(resolveMobilePendingBubble(reserved, active, true)).toMatchObject({
      clientRequestId: "mob_1",
      phase: "sending",
      submitting: true
    });

    // Hydrated reserved send after restart has no active submitting spinner.
    expect(resolveMobilePendingBubble(reserved, null, false)).toMatchObject({
      clientRequestId: "mob_1",
      phase: "sending",
      submitting: false,
      baselineLastMessageId: null
    });

    // Uncertain stops spinner immediately.
    const uncertain = transitionPendingSend(reserved, "uncertain", "timeout");
    expect(resolveMobilePendingBubble(uncertain, active, true)).toMatchObject({
      clientRequestId: "mob_1",
      phase: "uncertain",
      submitting: false
    });

    // Rejected hides the pending bubble.
    const rejected = transitionPendingSend(reserved, "rejected", "invalid");
    expect(resolveMobilePendingBubble(rejected, active, false)).toBeNull();

    // Accepted bridge remains visible without spinner after pendingSend is cleared.
    const accepted = makeBubble({ clientRequestId: "mob_1", phase: "accepted", submitting: false });
    expect(resolveMobilePendingBubble(null, accepted, false)).toMatchObject({
      clientRequestId: "mob_1",
      phase: "accepted",
      submitting: false
    });

    // Queue, fork, and fresh-thread never render as user timeline bubbles.
    const queueSend = createPendingSend({
      clientRequestId: "mob_q",
      text: "Queued",
      queue: {
        deviceId: "dev",
        draftUpdatedAt: 1,
        expectedSettings: { backend: "codex", model: null, reasoningEffort: null, revision: 1 }
      }
    });
    expect(resolveMobilePendingBubble(queueSend, null, true)).toBeNull();

    const forkSend = createPendingFork(
      { clientRequestId: "mob_f", boundary: { kind: "latest", expectedSeq: 1 }, intent: { kind: "fork" } },
      "dev"
    );
    expect(resolveMobilePendingBubble(forkSend, null, true)).toBeNull();

    const freshSend = { ...reserved, clientRequestId: "mob_n", freshThreadRevision: 1 };
    expect(resolveMobilePendingBubble(freshSend, null, true)).toBeNull();
  });
});
