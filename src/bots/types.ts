export type BotStatus = "provisioning" | "active" | "deleted";
export type BotRole = "home" | "work";
export type BotWakeState = "pending" | "claimed" | "dispatching" | "accepted" | "uncertain" | "cancelled";
export type BotNoticeKind = "notify" | "ask";
export type BotNoticeScope = "once" | "rule_candidate";

/** When the person last looked, and whether clock-only scheduled work is resting. */
export interface BotAttention {
  seenAt: string;
  unseen: number;
  quiet: boolean;
}

export interface BotHomeSeed {
  previousConversationId: string;
  createdAt: string;
  overview: string;
  excerpts: Array<{ role: "user" | "assistant"; text: string; at?: string }>;
  /** Set when the Host replaced the Home because its context grew too large. */
  automatic?: boolean;
}

export interface BotRecord {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  icon: string | null;
  isLeader: boolean;
  status: BotStatus;
  createRequestId: string | null;
  homeConversationId: string | null;
  homeSeed: BotHomeSeed | null;
  projectIds: string[] | null;
  dailyWakeLimit: number;
  pausedAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface BotWakeRecord {
  id: string;
  botId: string;
  reason: string;
  sourceKey: string;
  payloadJson: string | null;
  batchId: string | null;
  batchPrompt: string | null;
  state: BotWakeState;
  sendRequestId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Something a Bot told the person: a notification, or a question with options. */
export interface BotNoticeRecord {
  id: string;
  botId: string;
  kind: BotNoticeKind;
  topicKey: string;
  threadId: string | null;
  text: string;
  optionsJson: string | null;
  scope: BotNoticeScope;
  turnId: string | null;
  answerJson: string | null;
  answeredAt: string | null;
  deliveredToHomeAt: string | null;
  state: "open" | "answered" | "dismissed" | "withdrawn" | "cancelled";
  createdAt: string;
  updatedAt: string;
}
