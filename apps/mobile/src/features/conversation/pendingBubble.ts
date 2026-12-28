import type { PendingMessageBubble } from "@nexus/client/pendingMessage";
import type { PendingSendRecord } from "../../state/localStore";

/** Resolve the timeline bubble state from durable pendingSend + ephemeral submitting state.
 * Queue, fork, and fresh-thread operations keep their dedicated status bars. */
export function resolveMobilePendingBubble(
  pendingSend: PendingSendRecord | null,
  activeBubble: PendingMessageBubble | null,
  isSubmitting: boolean
): PendingMessageBubble | null {
  if (pendingSend && !pendingSend.queue && !pendingSend.fork && pendingSend.freshThreadRevision === undefined) {
    if (pendingSend.status === "rejected") return null;
    if (activeBubble && activeBubble.clientRequestId === pendingSend.clientRequestId) {
      return {
        ...activeBubble,
        phase: pendingSend.status === "uncertain" ? "uncertain" : "sending",
        submitting: pendingSend.status === "reserved" && isSubmitting
      };
    }
    return {
      clientRequestId: pendingSend.clientRequestId,
      phase: pendingSend.status === "uncertain" ? "uncertain" : "sending",
      submitting: false,
      text: pendingSend.text,
      fileRefs: pendingSend.fileRefs,
      artifactIds: pendingSend.artifactIds,
      ...(pendingSend.invocations?.length ? { invocations: pendingSend.invocations } : {}),
      baselineLastMessageId: null,
      baselineLatestSeq: null
    };
  }
  if (activeBubble && activeBubble.phase === "accepted" && !pendingSend) return activeBubble;
  return null;
}
