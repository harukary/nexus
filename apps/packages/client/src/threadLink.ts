/** In-app link to a Thread on the same Host: `nexus://thread/<conversationId>[?message=<messageId>]`.
 * Anything else, including other `nexus://` paths, is not a Thread link. */
export interface ThreadLink {
  conversationId: string;
  messageId?: number;
}

export type OpenThreadLink = (conversationId: string, messageId?: number) => void;

const THREAD_LINK_RE = /^nexus:\/\/thread\/(conv_[A-Za-z0-9_-]{1,128})(?:\?message=([1-9]\d{0,15}))?$/;

export function parseThreadLink(raw: string | undefined): ThreadLink | null {
  const match = typeof raw === "string" ? THREAD_LINK_RE.exec(raw) : null;
  if (!match) return null;
  if (match[2] === undefined) return { conversationId: match[1]! };
  const messageId = Number(match[2]);
  return Number.isSafeInteger(messageId) ? { conversationId: match[1]!, messageId } : null;
}
