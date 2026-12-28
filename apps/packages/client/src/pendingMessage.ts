import type { ConversationInput, ConversationMessage, FileRef, InvocationRef } from "./types";
import type { TimelineEntry } from "./timeline";

export type PendingMessagePhase = "sending" | "uncertain" | "rejected" | "accepted";

export interface PendingMessageBubble extends ConversationInput {
  clientRequestId: string;
  phase: PendingMessagePhase;
  /** True only while the send request is actively in flight right now. */
  submitting: boolean;
  /** Last canonical messageId visible when sending started (null if unknown, e.g. restored after restart). */
  baselineLastMessageId?: number | null;
  /** Timeline latestSeq when sending started (null if unknown). */
  baselineLatestSeq?: number | null;
}

const normalizeText = (text: string) => text.replace(/\r\n/g, "\n").trim();

const fileRefKey = (ref: FileRef) =>
  JSON.stringify([ref.rootId, ref.path, ref.kind ?? "file", ref.startLine ?? null, ref.endLine ?? null]);

const invocationKey = (ref: InvocationRef) =>
  ref.kind === "subagent"
    ? JSON.stringify(
        ref.selection.kind === "named"
          ? ["subagent", "named", ref.selection.scope, ref.selection.name, ref.selection.revision]
          : [
              "subagent",
              "model",
              ref.selection.settings.backend,
              ref.selection.settings.model ?? null,
              ref.selection.settings.reasoningEffort ?? null
            ]
      )
    : JSON.stringify([ref.kind, ref.scope, ref.id, ref.name, ref.revision]);

const sameSortedStrings = (a: readonly string[], b: readonly string[]) => {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((value, index) => value === sb[index]);
};

export function hasPendingBubbleContent(input: ConversationInput): boolean {
  return (
    normalizeText(input.text).length > 0 ||
    input.artifactIds.length > 0 ||
    input.fileRefs.length > 0 ||
    Boolean(input.invocations?.length)
  );
}

/** Spinner runs strictly while a send is actively in flight. */
export function shouldShowPendingSpinner(bubble: PendingMessageBubble | null | undefined): boolean {
  return Boolean(bubble && bubble.phase === "sending" && bubble.submitting);
}

/** Match a canonical inbound user message created after the send baseline.
 * Without a known baseline (e.g. hydrated after restart), never suppress against older messages. */
export function matchesPendingMessage(msg: ConversationMessage, bubble: PendingMessageBubble): boolean {
  if (msg.direction !== "inbound" || msg.automated) return false;
  if (bubble.baselineLastMessageId == null) return false;
  if (msg.messageId <= bubble.baselineLastMessageId) return false;
  if (normalizeText(msg.text) !== normalizeText(bubble.text)) return false;
  if (!sameSortedStrings(msg.artifactIds, bubble.artifactIds)) return false;
  if (!sameSortedStrings(msg.fileRefs.map(fileRefKey), bubble.fileRefs.map(fileRefKey))) return false;
  const msgInvocations = msg.invocations ?? [];
  const bubbleInvocations = bubble.invocations ?? [];
  if (!sameSortedStrings(msgInvocations.map(invocationKey), bubbleInvocations.map(invocationKey))) return false;
  return true;
}

export function hasCanonicalPendingMessage(
  entries: readonly TimelineEntry[],
  bubble: PendingMessageBubble
): boolean {
  return entries.some((entry) => entry.kind === "user" && matchesPendingMessage(entry.msg, bubble));
}

/** Determine whether the pending bubble should be rendered at the tail of the timeline. */
export function shouldRenderPendingBubble(
  entries: readonly TimelineEntry[],
  bubble: PendingMessageBubble | null | undefined,
  viewingLatest: boolean
): boolean {
  if (!bubble || !viewingLatest || bubble.phase === "rejected") return false;
  if (!hasPendingBubbleContent(bubble)) return false;
  return !hasCanonicalPendingMessage(entries, bubble);
}

/** Suppress the separate bottom status bar only while the sending bubble + spinner are visible. */
export function shouldSuppressPendingBanner(
  bubble: PendingMessageBubble | null | undefined,
  entries: readonly TimelineEntry[],
  viewingLatest: boolean
): boolean {
  return shouldShowPendingSpinner(bubble) && shouldRenderPendingBubble(entries, bubble, viewingLatest);
}

/** Clear an accepted bridge bubble once the canonical message arrives or the refreshed timeline advances past baseline. */
export function shouldClearAcceptedBubble(
  entries: readonly TimelineEntry[],
  bubble: PendingMessageBubble | null | undefined,
  currentLatestSeq: number | null
): boolean {
  if (!bubble || bubble.phase !== "accepted") return false;
  if (hasCanonicalPendingMessage(entries, bubble)) return true;
  if (
    bubble.baselineLastMessageId != null &&
    bubble.baselineLatestSeq != null &&
    currentLatestSeq != null &&
    currentLatestSeq > bubble.baselineLatestSeq &&
    entries.some((entry) => entry.kind === "user" && entry.msg.messageId > bubble.baselineLastMessageId!)
  ) {
    return true;
  }
  return false;
}
