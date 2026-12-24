import { describe, expect, it } from "vitest";
import type { NavigationConversation } from "@nexus/client/types";
import {
  closeTabInLayout,
  closeThreadFileTabs,
  computeShellWidths,
  emptyLayout,
  findAutoOpenCandidates,
  moveTab,
  moveTabToOtherPane,
  openTabInLayout,
  sanitizeSavedLayout,
  selectTabInLayout,
  serializeLayout,
} from "../src/renderer/workspaceLayout";

const host = { serverId: "srv-1", deviceId: "dev-1" };
const thread = (threadId: string) => ({ kind: "thread" as const, ...host, threadId });
const project = (projectId: string) => ({ kind: "project" as const, ...host, projectId });

describe("workspaceLayout", () => {
  it("deduplicates tabs in the same pane and opens mixed project/thread tabs", () => {
    let seq = 0;
    const createId = () => `t${++seq}`;
    let layout = openTabInLayout(emptyLayout(), thread("a"), "active", { createId });
    layout = openTabInLayout(layout, project("p1"), "new-tab", { createId });
    expect(layout.panes[0].tabs).toHaveLength(2);
    expect(layout.panes[0].activeTabId).toBe("t2");

    // Re-opening thread a focuses existing tab without duplicating
    layout = openTabInLayout(layout, thread("a"), "active", { createId });
    expect(layout.panes[0].tabs).toHaveLength(2);
    expect(layout.panes[0].activeTabId).toBe("t1");
  });

  it("opens background tab without stealing focus", () => {
    let seq = 0;
    const createId = () => `t${++seq}`;
    let layout = openTabInLayout(emptyLayout(), thread("a"), "active", { createId });
    layout = openTabInLayout(layout, thread("b"), "background-tab", { createId });
    expect(layout.panes[0].tabs).toHaveLength(2);
    expect(layout.panes[0].activeTabId).toBe("t1");
  });

  it("splits and promotes surviving pane when secondary closes", () => {
    let seq = 0;
    const createId = () => `t${++seq}`;
    let layout = openTabInLayout(emptyLayout(), thread("a"), "active", { createId });
    layout = openTabInLayout(layout, thread("b"), "split", { createId, allowSplit: true });
    expect(layout.panes).toHaveLength(2);
    expect(layout.activePaneId).toBe("secondary");

    layout = closeTabInLayout(layout, "primary", "t1");
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].id).toBe("primary");
    expect(layout.panes[0].tabs[0]?.id).toBe("t2");
  });

  it("moves tab to other pane and round-trips serialization", () => {
    let seq = 0;
    const createId = () => `t${++seq}`;
    let layout = openTabInLayout(emptyLayout(), thread("a"), "active", { createId });
    layout = openTabInLayout(layout, thread("b"), "new-tab", { createId });
    layout = moveTabToOtherPane(layout, "primary", "t2");
    expect(layout.panes).toHaveLength(2);
    expect(layout.panes[0].tabs.map(t => t.id)).toEqual(["t1"]);
    expect(layout.panes[1]?.tabs.map(t => t.id)).toEqual(["t2"]);

    const restored = sanitizeSavedLayout(serializeLayout(layout));
    expect(restored.panes).toHaveLength(2);
    expect(restored.activePaneId).toBe("secondary");
    expect(selectTabInLayout(restored, "primary", "t1").activePaneId).toBe("primary");
  });

  it("auto-collapses inspector then sidebar before falling back to single pane", () => {
    const preferred = { sidebar: 260, inspector: 360 };
    const wide = computeShellWidths(1440, true, true, true, preferred);
    expect(wide.splitActive).toBe(true);
    expect(wide.sidebarOpen).toBe(true);
    expect(wide.inspectorOpen).toBe(true);

    const medium = computeShellWidths(1120, true, true, true, preferred);
    expect(medium.splitActive).toBe(true);
    expect(medium.inspectorOpen).toBe(false);
    expect(medium.sidebarOpen).toBe(true);

    const tight = computeShellWidths(920, true, true, true, preferred);
    expect(tight.splitActive).toBe(true);
    expect(tight.inspectorOpen).toBe(false);
    expect(tight.sidebarOpen).toBe(false);

    const tiny = computeShellWidths(760, true, true, true, preferred);
    expect(tiny.splitActive).toBe(false);
  });

  it("detects only new child threads with open parent, ignoring baseline, rollback, and dismissed", () => {
    const makeRow = (conversationId: string, parentConversationId: string | null): NavigationConversation => ({
      conversationId,
      parentConversationId,
      title: conversationId,
      createdAt: "2026-12-21T00:00:00.000Z",
      project: null,
      archivedAt: null,
      activityBucket: "running",
    });

    const open = new Set(["parent-1"]);
    const dismissed = new Set(["child-dismissed"]);

    // Initial load establishes baseline only
    const step1 = findAutoOpenCandidates(undefined, [makeRow("parent-1", null), makeRow("child-old", "parent-1")], 10, open, dismissed, 5);
    expect(step1.openIds).toEqual([]);

    // Next poll detects child-new, ignores root-new and child-dismissed
    const step2 = findAutoOpenCandidates(
      step1.next,
      [
        makeRow("parent-1", null),
        makeRow("child-old", "parent-1"),
        makeRow("child-new", "parent-1"),
        makeRow("child-dismissed", "parent-1"),
        makeRow("root-new", null),
      ],
      15,
      open,
      dismissed,
      5
    );
    expect(step2.openIds.map(r => r.conversationId)).toEqual(["child-new"]);

    // Cursor rollback resets baseline without auto-opening
    const step3 = findAutoOpenCandidates(step2.next, [makeRow("child-after-rollback", "parent-1")], 5, open, dismissed, 5);
    expect(step3.openIds).toEqual([]);
  });
});

describe("file and activity tabs", () => {
  const file = (path: string) => ({ kind: "file" as const, ...host, scope: { kind: "thread" as const, threadId: "a", rootId: "primary" }, path });

  it("keeps one tab per file and focuses it from the other pane", () => {
    let layout = openTabInLayout(emptyLayout(), thread("a"));
    layout = openTabInLayout(layout, file("a.ts"), "split", { meta: { file: { line: 1, token: "1" } } });
    layout = openTabInLayout(layout, file("a.ts"), "active", { targetPaneId: "primary", meta: { file: { line: 9, token: "2" } } });
    expect(layout.panes.flatMap(p => p.tabs).filter(t => t.target.kind === "file")).toHaveLength(1);
    expect(layout.activePaneId).toBe("secondary");
    expect(layout.panes[1]!.tabs[0]!.meta?.file?.line).toBe(9);
  });

  it("moves them to the other pane without losing the tab", () => {
    for (const target of [file("a.ts"), { kind: "activity" as const, serverId: "" as const, deviceId: "" as const }]) {
      let layout = openTabInLayout(emptyLayout(), thread("a"));
      layout = openTabInLayout(layout, target, "new-tab");
      const moved = moveTabToOtherPane(layout, "primary", layout.panes[0].activeTabId!);
      expect(moved.panes.map(p => p.tabs.map(t => t.target.kind))).toEqual([["thread"], [target.kind]]);
    }
  });

  it("survives a saved layout round trip and closes with its thread", () => {
    let layout = openTabInLayout(emptyLayout(), thread("a"));
    layout = openTabInLayout(layout, file("a.ts"), "new-tab");
    layout = sanitizeSavedLayout(JSON.parse(JSON.stringify(serializeLayout(layout))));
    expect(layout.panes[0].tabs.map(t => t.target.kind)).toEqual(["thread", "file"]);
    expect(closeThreadFileTabs(layout, host, "a").panes[0].tabs.map(t => t.target.kind)).toEqual(["thread"]);
  });
});

describe("moveTab", () => {
  const open = (...ids: string[]) => ids.reduce((layout, id) => openTabInLayout(layout, thread(id), "new-tab", { createId: () => id }), emptyLayout());
  const ids = (layout: ReturnType<typeof emptyLayout>) => layout.panes.map(pane => pane.tabs.map(tab => tab.id));

  it("reorders within a pane", () => {
    const layout = open("a", "b", "c");
    expect(ids(moveTab(layout, "primary", "c", "primary", "a"))).toEqual([["c", "a", "b"]]);
    expect(ids(moveTab(layout, "primary", "a", "primary", null))).toEqual([["b", "c", "a"]]);
    expect(moveTab(layout, "primary", "a", "primary", "a")).toBe(layout);
  });
  it("moves across panes and collapses a pane that becomes empty", () => {
    const split = moveTabToOtherPane(open("a", "b", "c"), "primary", "c");
    const moved = moveTab(split, "primary", "a", "secondary", "c");
    expect(ids(moved)).toEqual([["b"], ["a", "c"]]);
    expect(moved.activePaneId).toBe("secondary");
    expect(moved.panes[1]!.activeTabId).toBe("a");
    expect(ids(moveTab(moved, "primary", "b", "secondary", null))).toEqual([["a", "c", "b"]]);
  });
});
