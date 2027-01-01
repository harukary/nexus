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

export type BotHomeItemKind = "instructions" | "skill" | "mcp";
export type BotHomeItemSource = "shared" | "bot" | "project" | "builtin" | "external";
/** Why an item cannot be turned on or off from Bot settings. */
export type BotHomeItemLock =
  | "instructions" | "bot_skill" | "plugin" | "project" | "unfilterable"
  | "host_disabled" | "codex_apps" | "name_unsupported" | "shadowed" | "unobserved";
export type BotHomeItemNote = "first_input" | "connectors_not_listable" | "definitions_may_remain";
export type BotHomeApplies = "next_turn" | "next_session";

export interface BotHomeItem {
  kind: BotHomeItemKind;
  /** Null stands for a group the Host cannot enumerate. */
  name: string | null;
  source: BotHomeItemSource;
  /** Null when the Host cannot tell whether it is loaded. */
  enabled: boolean | null;
  canTurnOff: boolean;
  lock?: BotHomeItemLock;
  note?: BotHomeItemNote;
}

export interface BotHomeContents {
  homeBackend: "codex" | "claude" | "opencode" | "antigravity" | null;
  /** When a toggle takes effect. Null without a Home backend. */
  appliesOn: { skill: BotHomeApplies; mcp: BotHomeApplies } | null;
  /** False while an allowlist is in effect: items added later start off. */
  newItemsEnabled: { skill: boolean; mcp: boolean };
  items: BotHomeItem[];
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
