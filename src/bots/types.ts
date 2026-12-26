export type BotStatus = "provisioning" | "active" | "deleted";
export type BotRole = "home" | "work";
export type BotWakeState = "pending" | "claimed" | "dispatching" | "accepted" | "uncertain" | "cancelled";
export type BotAskScope = "once" | "rule_candidate";

export interface BotHomeSeed {
  previousConversationId: string;
  createdAt: string;
  overview: string;
  excerpts: Array<{ role: "user" | "assistant"; text: string; at?: string }>;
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

export interface BotCheckRecord {
  id: string;
  botId: string;
  automationId: string | null;
  name: string;
  mechanicalRuleJson: string | null;
  decisionRules: string | null;
  lastObservationHash: string | null;
  lastObservationText: string | null;
  lastCheckedAt: string | null;
  lastStatus: string | null;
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

export interface BotAskRecord {
  id: string;
  botId: string;
  threadId: string | null;
  text: string;
  optionsJson: string | null;
  scope: BotAskScope;
  answerJson: string | null;
  answeredAt: string | null;
  deliveredToHomeAt: string | null;
  expiresAt: string | null;
  state: string;
  createdAt: string;
  updatedAt: string;
}
