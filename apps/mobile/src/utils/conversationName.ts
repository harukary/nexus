/** Matches the server's limit for `title`. */
export const CONVERSATION_NAME_MAX_LENGTH = 200;

/**
 * Conversations started outside the app may have no title. Their IDs share long prefixes
 * so only the tail tells them apart.
 */
export function conversationDisplayName(
  conversation: { title: string | null; conversationId: string; firstUserMessagePreview?: string | null },
  untitledLabel: string
): string {
  const title = conversation.title?.trim();
  const first = conversation.firstUserMessagePreview?.replace(/\s+/g, " ").trim();
  return title || (first ? first.slice(0, 72) : `${untitledLabel} · ${conversation.conversationId.slice(-6)}`);
}
