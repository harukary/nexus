import { botsEnabled } from "./botsEnabled";
import type { NavigationConversation, PageLocation } from "@nexus/client/types";
import type { ThreadLocation, WorkspaceScope } from "../shared/bridge";
import type { ActivityVisit } from "./ActivityView";
import type { ThreadRowAction } from "./ThreadSettings";
import type { HostKey, ProjectLocation } from "./Navigation";
import { initialPaneWidths, MAX_INSPECTOR_WIDTH } from "./PaneResize";

export type AutoOpenMode = "off" | "background-tab" | "split";
export const MAX_AUTO_OPEN_TABS = 12;
export const MIN_PANE_WIDTH = 440;
export const MIN_SPLIT_WIDTH = MIN_PANE_WIDTH * 2;

/** Width of the App Rail; panes and side bars share the rest of the window. */
export const RAIL_WIDTH = 76;

/** The App Rail's areas. The tab panes belong to Projects and are kept while another area shows. */
export const RAIL_SECTIONS = ["dashboard", "projects", "bots", "pages", "providers"] as const;
/** Settings opens from the title bar. */
export const SECTIONS = [...RAIL_SECTIONS, "settings"] as const;
export type AppSection = typeof SECTIONS[number];
export type SettingsPage = "hosts" | "context" | "appearance" | "automations";
export type ProvidersTab = "usage" | "management";

export function sectionAvailable(value: unknown): value is AppSection {
  return SECTIONS.includes(value as AppSection) && (value !== "bots" || botsEnabled);
}

/** Earlier builds kept Bots and Analytics as tabs; one that was in front selects the matching area. */
export function restoreSection(savedSection: unknown, savedLayout: unknown): AppSection {
  if (sectionAvailable(savedSection)) return savedSection;
  const layout = savedLayout as { activePaneId?: unknown; panes?: unknown } | null | undefined;
  const panes = Array.isArray(layout?.panes) ? layout.panes as ({ id?: unknown; activeTabId?: unknown; tabs?: unknown } | null)[] : [];
  const pane = panes.find(p => p?.id === layout?.activePaneId) ?? panes[0];
  const tabs = Array.isArray(pane?.tabs) ? pane.tabs as ({ id?: unknown; target?: { kind?: unknown } } | null)[] : [];
  const kind = (tabs.find(t => t?.id === pane?.activeTabId) ?? tabs[0])?.target?.kind;
  if (kind === "analytics") return "dashboard";
  return kind === "bots" && botsEnabled ? "bots" : "projects";
}

export type TabTarget =
  | ({ kind: "thread" } & ThreadLocation)
  | ({ kind: "project" } & ProjectLocation)
  | { kind: "file"; serverId: string; deviceId: string; scope: FileTabScope; path: string }
  | ({ kind: "page"; serverId: string; deviceId: string } & PageLocation);

export type FileTabScope = Extract<WorkspaceScope, { kind: "thread" | "project" }>;

export type TabMeta = {
  /** Where a file tab was last asked to start. */
  file?: { line: number; token: string };
  visit?: ActivityVisit;
  rowAction?: { kind: ThreadRowAction; token: string };
  /** A search result: show this message with its matches highlighted. */
  jump?: ThreadJump & { token: string };
};

export type ThreadJump = { messageId: number; query: string };

export type WorkspaceTab = {
  id: string;
  target: TabTarget;
  meta?: TabMeta;
};

export type PaneId = "primary" | "secondary";
export type WorkspacePane = {
  id: PaneId;
  tabs: WorkspaceTab[];
  activeTabId: string | null;
};

export type WorkspaceLayout = {
  panes: [WorkspacePane] | [WorkspacePane, WorkspacePane];
  activePaneId: PaneId;
  splitRatio: number;
};

export function emptyLayout(): WorkspaceLayout {
  return {
    panes: [{ id: "primary", tabs: [], activeTabId: null }],
    activePaneId: "primary",
    splitRatio: 0.5,
  };
}

export function tabTargetKey(target: TabTarget): string {
  if (target.kind === "file") return JSON.stringify(["file", target.serverId, target.deviceId, target.scope.kind, target.scope.kind === "thread" ? target.scope.threadId : target.scope.projectId, target.scope.rootId, target.path]);
  if (target.kind === "page") return JSON.stringify(["page", target.serverId, target.deviceId, target.projectId, target.rootId, target.path]);
  return target.kind === "thread"
    ? JSON.stringify(["thread", target.serverId, target.deviceId, target.threadId])
    : JSON.stringify(["project", target.serverId, target.deviceId, target.projectId]);
}

export function sameTarget(a: TabTarget, b: TabTarget): boolean {
  return tabTargetKey(a) === tabTargetKey(b);
}

export function activePane(layout: WorkspaceLayout): WorkspacePane {
  return layout.panes.find(p => p.id === layout.activePaneId) ?? layout.panes[0];
}

export function activeTabOf(pane: WorkspacePane): WorkspaceTab | null {
  if (!pane.activeTabId) return pane.tabs[0] ?? null;
  return pane.tabs.find(t => t.id === pane.activeTabId) ?? pane.tabs[0] ?? null;
}

export function allTabs(layout: WorkspaceLayout): WorkspaceTab[] {
  return layout.panes.flatMap(p => p.tabs);
}

export function isValidTarget(raw: unknown): raw is TabTarget {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.serverId !== "string" || typeof r.deviceId !== "string") return false;
  if (r.kind === "file") {
    const scope = r.scope as Record<string, unknown> | undefined;
    return typeof r.path === "string" && !!r.path && !!scope && typeof scope.rootId === "string" &&
      (scope.kind === "thread" && typeof scope.threadId === "string" || scope.kind === "project" && typeof scope.projectId === "string");
  }
  if (r.kind === "page") return typeof r.projectId === "string" && typeof r.rootId === "string" && typeof r.path === "string" && !!r.path;
  if (r.kind === "thread" && typeof r.threadId === "string") return true;
  if (r.kind === "project" && typeof r.projectId === "string") return true;
  return false;
}

export function sanitizeSavedLayout(raw: unknown): WorkspaceLayout {
  if (!raw || typeof raw !== "object") return emptyLayout();
  const obj = raw as Record<string, unknown>;
  const panesRaw = Array.isArray(obj.panes) ? obj.panes.slice(0, 2) : [];
  const parsed: WorkspacePane[] = [];
  for (const [idx, p] of panesRaw.entries()) {
    if (!p || typeof p !== "object") continue;
    const pr = p as Record<string, unknown>;
    const tabsRaw = Array.isArray(pr.tabs) ? pr.tabs : [];
    const seen = new Set<string>();
    const tabs: WorkspaceTab[] = [];
    for (const t of tabsRaw) {
      if (!t || typeof t !== "object") continue;
      const tr = t as Record<string, unknown>;
      if (!isValidTarget(tr.target)) continue;
      const key = tabTargetKey(tr.target);
      if (seen.has(key)) continue;
      seen.add(key);
      tabs.push({ id: typeof tr.id === "string" && tr.id ? tr.id : crypto.randomUUID(), target: tr.target });
    }
    const activeTabId = typeof pr.activeTabId === "string" && tabs.some(t => t.id === pr.activeTabId)
      ? pr.activeTabId
      : tabs[0]?.id ?? null;
    parsed.push({ id: idx === 0 ? "primary" : "secondary", tabs, activeTabId });
  }
  if (!parsed.length) return emptyLayout();
  // A pane emptied by dropping retired tabs gives its space to the other one.
  if (parsed.length === 2 && parsed.some(pane => !pane.tabs.length)) {
    const kept = parsed.find(pane => pane.tabs.length) ?? parsed[0]!;
    parsed.splice(0, 2, { ...kept, id: "primary" });
  }
  const ratio = typeof obj.splitRatio === "number" && Number.isFinite(obj.splitRatio)
    ? Math.max(0.25, Math.min(0.75, obj.splitRatio))
    : 0.5;
  const activePaneId: PaneId = parsed.length === 2 && obj.activePaneId === "secondary" ? "secondary" : "primary";
  return {
    panes: parsed.length === 2 ? [parsed[0]!, parsed[1]!] : [parsed[0]!],
    activePaneId,
    splitRatio: ratio,
  };
}

export function serializeLayout(layout: WorkspaceLayout) {
  return {
    panes: layout.panes.map(p => ({
      id: p.id,
      activeTabId: p.activeTabId,
      tabs: p.tabs.map(t => ({ id: t.id, target: t.target })),
    })),
    activePaneId: layout.activePaneId,
    splitRatio: layout.splitRatio,
  };
}

export type OpenPlacement = "active" | "new-tab" | "background-tab" | "split";

export function openTabInLayout(
  layout: WorkspaceLayout,
  target: TabTarget,
  placement: OpenPlacement = "active",
  options?: { meta?: TabMeta; targetPaneId?: PaneId; allowSplit?: boolean; createId?: () => string; move?: boolean }
): WorkspaceLayout {
  const createId = options?.createId ?? (() => crypto.randomUUID());
  const allowSplit = options?.allowSplit ?? true;
  const targetKey = tabTargetKey(target);

  // If splitting requested and allowed, target the opposite pane (creating secondary if needed).
  let paneId: PaneId = options?.targetPaneId ?? layout.activePaneId;
  let panes: WorkspacePane[] = layout.panes.map(p => ({ ...p, tabs: [...p.tabs] }));
  let nextActivePaneId: PaneId = layout.activePaneId;

  // Each file or page exists once per window: go to it wherever it is.
  if (!options?.move && (target.kind === "file" || target.kind === "page")) {
    const owner = panes.find(p => p.tabs.some(t => tabTargetKey(t.target) === targetKey));
    if (owner) {
      const found = owner.tabs.find(t => tabTargetKey(t.target) === targetKey)!;
      owner.activeTabId = found.id;
      if (options?.meta) owner.tabs = owner.tabs.map(t => (t.id === found.id ? { ...t, meta: { ...t.meta, ...options.meta } } : t));
      return { ...layout, panes: panes.length === 2 ? [panes[0]!, panes[1]!] : [panes[0]!], activePaneId: owner.id };
    }
  }

  if (placement === "split" && allowSplit) {
    if (panes.length === 1) {
      panes.push({ id: "secondary", tabs: [], activeTabId: null });
    }
    paneId = (options?.targetPaneId ?? layout.activePaneId) === "primary" ? "secondary" : "primary";
  } else if (placement === "split" && !allowSplit) {
    placement = "new-tab";
  }

  let pane = panes.find(p => p.id === paneId) ?? panes[0]!;
  const existingInPane = pane.tabs.find(t => tabTargetKey(t.target) === targetKey);
  if (existingInPane) {
    const updatedTab: WorkspaceTab = options?.meta
      ? { ...existingInPane, meta: { ...existingInPane.meta, ...options.meta } }
      : existingInPane;
    pane.tabs = pane.tabs.map(t => (t.id === existingInPane.id ? updatedTab : t));
    if (placement !== "background-tab") {
      pane.activeTabId = existingInPane.id;
      nextActivePaneId = pane.id;
    }
  } else {
    const newTab: WorkspaceTab = { id: createId(), target, ...(options?.meta ? { meta: options.meta } : {}) };
    pane.tabs.push(newTab);
    if (placement !== "background-tab") {
      pane.activeTabId = newTab.id;
      nextActivePaneId = pane.id;
    } else if (!pane.activeTabId) {
      pane.activeTabId = newTab.id;
    }
  }

  return {
    ...layout,
    panes: panes.length === 2 ? [panes[0]!, panes[1]!] : [panes[0]!],
    activePaneId: nextActivePaneId,
  };
}

export function selectTabInLayout(layout: WorkspaceLayout, paneId: PaneId, tabId: string): WorkspaceLayout {
  const pane = layout.panes.find(p => p.id === paneId);
  if (!pane || !pane.tabs.some(t => t.id === tabId)) return layout;
  const panes = layout.panes.map(p => (p.id === paneId ? { ...p, activeTabId: tabId } : p));
  return {
    ...layout,
    panes: panes.length === 2 ? [panes[0]!, panes[1]!] : [panes[0]!],
    activePaneId: paneId,
  };
}

export function focusPaneInLayout(layout: WorkspaceLayout, paneId: PaneId): WorkspaceLayout {
  if (layout.activePaneId === paneId || !layout.panes.some(p => p.id === paneId)) return layout;
  return { ...layout, activePaneId: paneId };
}

export function closeTabInLayout(layout: WorkspaceLayout, paneId: PaneId, tabId: string): WorkspaceLayout {
  const paneIndex = layout.panes.findIndex(p => p.id === paneId);
  if (paneIndex < 0) return layout;
  const pane = layout.panes[paneIndex]!;
  const tabIndex = pane.tabs.findIndex(t => t.id === tabId);
  if (tabIndex < 0) return layout;
  const remaining = pane.tabs.filter(t => t.id !== tabId);
  const nextActiveTabId = pane.activeTabId === tabId
    ? (remaining[tabIndex] ?? remaining[tabIndex - 1] ?? null)?.id ?? null
    : pane.activeTabId;

  if (!remaining.length && layout.panes.length === 2) {
    const surviving = layout.panes[paneIndex === 0 ? 1 : 0]!;
    return {
      ...layout,
      panes: [{ ...surviving, id: "primary" }],
      activePaneId: "primary",
    };
  }

  const panes = layout.panes.map((p, idx) =>
    idx === paneIndex ? { ...p, tabs: remaining, activeTabId: nextActiveTabId } : p
  );
  return {
    ...layout,
    panes: panes.length === 2 ? [panes[0]!, panes[1]!] : [panes[0]!],
  };
}

export function closeTabsByHost(layout: WorkspaceLayout, hosts: HostKey[]): WorkspaceLayout {
  const isValidHost = (target: TabTarget) => hosts.some(h => h.serverId === target.serverId && h.deviceId === target.deviceId);
  const kept: WorkspacePane[] = [];
  for (const pane of layout.panes) {
    const tabs = pane.tabs.filter(t => isValidHost(t.target));
    if (tabs.length || layout.panes.length === 1) {
      const activeTabId = tabs.some(t => t.id === pane.activeTabId) ? pane.activeTabId : tabs[0]?.id ?? null;
      kept.push({ id: kept.length === 0 ? "primary" : "secondary", tabs, activeTabId });
    }
  }
  if (!kept.length) return emptyLayout();
  const activePaneId: PaneId = kept.length === 2 && layout.activePaneId === "secondary" ? "secondary" : "primary";
  return {
    ...layout,
    panes: kept.length === 2 ? [kept[0]!, kept[1]!] : [kept[0]!],
    activePaneId,
  };
}

export function closeTabsMatchingTarget(layout: WorkspaceLayout, target: TabTarget): WorkspaceLayout {
  let next = layout;
  for (const pane of layout.panes) {
    for (const tab of pane.tabs) {
      if (sameTarget(tab.target, target)) {
        next = closeTabInLayout(next, pane.id, tab.id);
      }
    }
  }
  return next;
}

/** A removed thread takes the files opened from it along. */
export function closeThreadFileTabs(layout: WorkspaceLayout, host: HostKey, threadId: string): WorkspaceLayout {
  let next = layout;
  for (const tab of allTabs(layout)) {
    const target = tab.target;
    if (target.kind === "file" && target.scope.kind === "thread" && target.scope.threadId === threadId && target.serverId === host.serverId && target.deviceId === host.deviceId)
      next = closeTabsMatchingTarget(next, target);
  }
  return next;
}

export function consumeTabRowAction(layout: WorkspaceLayout, paneId: PaneId, tabId: string, token: string): WorkspaceLayout {
  const panes = layout.panes.map(p => {
    if (p.id !== paneId) return p;
    return {
      ...p,
      tabs: p.tabs.map(t => {
        if (t.id !== tabId || t.meta?.rowAction?.token !== token) return t;
        const { rowAction, ...restMeta } = t.meta;
        return { ...t, meta: Object.keys(restMeta).length ? restMeta : undefined };
      }),
    };
  });
  return { ...layout, panes: panes.length === 2 ? [panes[0]!, panes[1]!] : [panes[0]!] };
}

export function moveTabToOtherPane(layout: WorkspaceLayout, fromPaneId: PaneId, tabId: string): WorkspaceLayout {
  const from = layout.panes.find(p => p.id === fromPaneId);
  const tab = from?.tabs.find(t => t.id === tabId);
  if (!from || !tab) return layout;
  const withTab = openTabInLayout(layout, tab.target, "split", { meta: tab.meta, targetPaneId: fromPaneId, allowSplit: true, createId: () => tab.id, move: true });
  return from.tabs.length > 1 ? closeTabInLayout(withTab, fromPaneId, tabId) : withTab;
}

export function computeShellWidths(
  viewport: number,
  sidebarPreferredOpen: boolean,
  inspectorPreferredOpen: boolean,
  wantsSplit: boolean,
  preferred: typeof initialPaneWidths
): {
  sidebarOpen: boolean;
  inspectorOpen: boolean;
  splitActive: boolean;
  sidebarWidth: number;
  inspectorWidth: number;
} {
  let sidebarOpen = sidebarPreferredOpen;
  let inspectorOpen = inspectorPreferredOpen;
  let splitActive = wantsSplit;

  const leftPref = Math.min(440, Math.max(200, preferred.sidebar));
  const rightPref = Math.min(MAX_INSPECTOR_WIDTH, Math.max(240, preferred.inspector));

  if (splitActive) {
    const neededFor = (s: boolean, i: boolean) => MIN_SPLIT_WIDTH + (s ? 200 + 6 : 0) + (i ? 240 + 6 : 0) + 6;
    if (viewport < neededFor(sidebarOpen, inspectorOpen)) {
      if (inspectorOpen) inspectorOpen = false;
      if (viewport < neededFor(sidebarOpen, inspectorOpen) && sidebarOpen) sidebarOpen = false;
      if (viewport < neededFor(sidebarOpen, inspectorOpen)) splitActive = false;
    }
  }

  // The inspector was asked for, so a window too narrow for both side bars gives up the navigator.
  if (!splitActive && sidebarOpen && inspectorOpen && viewport < MIN_PANE_WIDTH + 200 + 240 + 12) sidebarOpen = false;

  const centerMin = splitActive ? MIN_SPLIT_WIDTH + 6 : MIN_PANE_WIDTH;
  const available = Math.max(0, viewport - centerMin - (sidebarOpen ? 6 : 0) - (inspectorOpen ? 6 : 0));
  const sidebarWidth = sidebarOpen ? Math.min(440, Math.max(200, Math.min(leftPref, available - (inspectorOpen ? 240 : 0)))) : 0;
  const inspectorWidth = inspectorOpen ? Math.min(MAX_INSPECTOR_WIDTH, Math.max(240, Math.min(rightPref, available - sidebarWidth))) : 0;
  return { sidebarOpen, inspectorOpen, splitActive, sidebarWidth, inspectorWidth };
}

export type AutoOpenBaseline = {
  seenIds: Set<string>;
  cursor?: number;
};

/** Detect newly appeared child threads whose parentConversationId is currently open.
 * Initial load, reconnect, and cursor rollback establish a baseline without auto-opening. */
export function findAutoOpenCandidates(
  previous: AutoOpenBaseline | undefined,
  rows: NavigationConversation[],
  cursor: number | undefined,
  openThreadIds: Set<string>,
  dismissedIds: Set<string>,
  remainingSlots: number
): { next: AutoOpenBaseline; openIds: NavigationConversation[] } {
  const seenIds = new Set<string>(previous?.seenIds);
  const rolledBack = cursor !== undefined && previous?.cursor !== undefined && cursor < previous.cursor;
  const isBaseline = !previous || rolledBack;
  const next: AutoOpenBaseline = { seenIds: rolledBack ? new Set() : seenIds, cursor };
  const openIds: NavigationConversation[] = [];

  for (const row of rows) {
    if (row.archivedAt || row.conversationId.startsWith("system:")) continue;
    const isNew = !next.seenIds.has(row.conversationId);
    next.seenIds.add(row.conversationId);
    if (isBaseline || !isNew) continue;
    if (dismissedIds.has(row.conversationId) || openThreadIds.has(row.conversationId)) continue;
    if (!row.parentConversationId || !openThreadIds.has(row.parentConversationId)) continue;
    if (openIds.length >= remainingSlots) continue;
    openIds.push(row);
  }
  return { next, openIds };
}

/** Drag and drop: place a tab before `beforeTabId` (null appends) in either pane. */
export function moveTab(layout: WorkspaceLayout, fromPaneId: PaneId, tabId: string, toPaneId: PaneId, beforeTabId: string | null): WorkspaceLayout {
  const from = layout.panes.find(p => p.id === fromPaneId), to = layout.panes.find(p => p.id === toPaneId);
  const tab = from?.tabs.find(t => t.id === tabId);
  if (!from || !to || !tab || beforeTabId === tabId) return layout;
  // The destination may already show the same target; keep that one.
  const twin = fromPaneId === toPaneId ? undefined : to.tabs.find(t => sameTarget(t.target, tab.target));
  const panes = layout.panes.map(p => {
    let tabs = p.id === fromPaneId ? p.tabs.filter(t => t.id !== tabId) : p.tabs;
    let activeTabId = p.activeTabId;
    if (p.id === toPaneId) {
      if (!twin) {
        const at = tabs.findIndex(t => t.id === beforeTabId);
        tabs = [...tabs];
        tabs.splice(at < 0 ? tabs.length : at, 0, tab);
      }
      activeTabId = twin?.id ?? tab.id;
    } else if (activeTabId === tabId) {
      const index = p.tabs.findIndex(t => t.id === tabId);
      activeTabId = (tabs[index] ?? tabs[index - 1])?.id ?? null;
    }
    return { ...p, tabs, activeTabId };
  });
  const kept = panes.filter(p => p.tabs.length);
  if (kept.length < panes.length) return { ...layout, panes: [{ ...kept[0]!, id: "primary" }], activePaneId: "primary" };
  return { ...layout, panes: panes.length === 2 ? [panes[0]!, panes[1]!] : [panes[0]!], activePaneId: toPaneId };
}

export function consumeTabJump(layout: WorkspaceLayout, paneId: PaneId, tabId: string, token: string): WorkspaceLayout {
  const panes = layout.panes.map(p => p.id !== paneId ? p : {
    ...p,
    tabs: p.tabs.map(t => {
      if (t.id !== tabId || t.meta?.jump?.token !== token) return t;
      const { jump, ...rest } = t.meta;
      return { ...t, meta: Object.keys(rest).length ? rest : undefined };
    }),
  });
  return { ...layout, panes: panes.length === 2 ? [panes[0]!, panes[1]!] : [panes[0]!] };
}
