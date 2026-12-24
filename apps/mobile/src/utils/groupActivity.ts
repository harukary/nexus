import type { ActivityResponse, ConversationSummary } from "@nexus/client/types";

export type ActivityKind = "attention" | "running" | "unread";

export interface ProjectActivity {
  id: string | null;
  name: string | null;
  rows: Array<{ conversation: ConversationSummary; kind: ActivityKind }>;
}

/** Keep each conversation once, preferring actions that need attention to running and unread. */
export function groupActivity(pages: ActivityResponse[], getReadSeq: (id: string) => number): ProjectActivity[] {
  const priority: Record<ActivityKind, number> = { attention: 0, running: 1, unread: 2 };
  const groups = new Map<string | null, ProjectActivity>();
  const seen = new Set<string>();
  const buckets: Array<{ kind: ActivityKind; get: (page: ActivityResponse) => ConversationSummary[] }> = [
    { kind: "attention", get: (p) => p.activity.needsAttention },
    { kind: "running", get: (p) => p.activity.running },
    { kind: "unread", get: (p) => p.activity.unread }
  ];

  for (const { kind, get } of buckets) {
    for (const page of pages) {
      for (const conversation of get(page)) {
        if (seen.has(conversation.conversationId)) continue;
        if (kind === "unread" && conversation.latestSeq <= getReadSeq(conversation.conversationId)) continue;
        seen.add(conversation.conversationId);
        const id = conversation.project?.id ?? null;
        let group = groups.get(id);
        if (!group) {
          group = { id, name: conversation.project?.name ?? null, rows: [] };
          groups.set(id, group);
        }
        group.rows.push({ conversation, kind });
      }
    }
  }

  const compareRows = (a: ProjectActivity["rows"][number], b: ProjectActivity["rows"][number]) =>
    priority[a.kind] - priority[b.kind] || b.conversation.updatedAt.localeCompare(a.conversation.updatedAt);
  const result = [...groups.values()];
  for (const group of result) group.rows.sort(compareRows);
  return result.sort((a, b) => compareRows(a.rows[0], b.rows[0]));
}
