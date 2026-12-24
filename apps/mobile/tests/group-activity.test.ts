import { describe, expect, it } from "vitest";
import { groupActivity } from "../src/utils/groupActivity";
import type { ActivityResponse, ConversationSummary } from "@nexus/client/types";

const chat = (id: string, project: string | null, updatedAt: string, latestSeq = 4) =>
  ({ conversationId: id, project: project ? { id: project, name: project } : null, updatedAt, latestSeq }) as ConversationSummary;
const page = (needsAttention: ConversationSummary[], running: ConversationSummary[], unread: ConversationSummary[]): ActivityResponse =>
  ({ conversations: [], nextCursor: null, activity: { needsAttention, running, unread } });

describe("groupActivity", () => {
  it("groups each project once, prioritizes attention, deduplicates across pages and filters locally read items", () => {
    const a = chat("a", "nexus", "2026-12-03T00:00:00Z");
    const b = chat("b", "nexus", "2026-12-03T01:00:00Z");
    const c = chat("c", "daiz", "2026-12-03T02:00:00Z");
    const d = chat("d", null, "2026-12-03T03:00:00Z");
    const e = chat("e", "daiz", "2026-12-03T04:00:00Z");
    const result = groupActivity([page([a], [b], [c, e]), page([a], [], [a, d])], id => id === "e" ? 4 : 0);
    expect(result.map(g => [g.id, g.rows.map(row => [row.conversation.conversationId, row.kind])])).toEqual([
      ["nexus", [["a", "attention"], ["b", "running"]]],
      [null, [["d", "unread"]]],
      ["daiz", [["c", "unread"]]]
    ]);
  });
});
