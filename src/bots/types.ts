export type BotStatus = "provisioning" | "active" | "deleted";
export type BotRole = "home" | "work";
export type BotWakeState = "pending" | "claimed" | "dispatching" | "accepted" | "uncertain" | "cancelled";
export type BotNoticeKind = "notify" | "ask";
export type BotNoticeScope = "once" | "rule_candidate";
export type BotHomeToolProfilePreset = "standard" | "orchestrator";

export interface BotToolFilter {
  allow?: string[];
  deny?: string[];
}

export interface BotHomeToolProfile {
  profile: BotHomeToolProfilePreset;
  mcp?: BotToolFilter;
  skills?: BotToolFilter;
}

export type BotHomeMcpControlLevel = "full" | "per_server" | "shared_only" | "partial" | "unsupported";
export type BotHomeSkillControlLevel = "full" | "partial" | "disable_all" | "unsupported";

export interface BotHomeToolBackendCapability {
  backend: "codex" | "claude" | "opencode" | "antigravity";
  mcpControl: BotHomeMcpControlLevel;
  skillControl: BotHomeSkillControlLevel;
  appliesOn: "next_turn" | "next_session";
  note: string;
}

export interface BotHomeToolCapabilities {
  homeBackend: "codex" | "claude" | "opencode" | "antigravity" | null;
  backends: Record<"codex" | "claude" | "opencode" | "antigravity", BotHomeToolBackendCapability>;
}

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
  homeToolProfile: BotHomeToolProfile;
  projectIds: string[] | null;
  pausedAt: string | null;
  pinnedAt: string | null;
  mutedAt: string | null;
  /** Newest Home timeline message the person has read. Null until the first visit records it. */
  lastReadMessageId: number | null;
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

export const botWakeActor = (botId: string) => `bot-wake:${botId}`;
