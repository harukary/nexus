import { projectPageControl } from "@nexus/client/projectOrder";
import type { NavigationConversation } from "@nexus/client/types";

export type ProjectListPageControl = ReturnType<typeof projectPageControl>;

export type ProjectListItem =
  | {
      kind: "host";
      key: string;
      serverId: string;
    }
  | {
      kind: "project";
      key: string;
      groupKey: string;
      parentKey: string | null;
      depth: number;
    }
  | {
      kind: "unassigned";
      key: string;
      groupKey: string;
    }
  | {
      kind: "conversation";
      key: string;
      groupKey: string;
      serverId: string;
      projectId: string | null;
      conversation: NavigationConversation;
      offline: boolean;
      depth: number;
    }
  | {
      kind: "load-more";
      key: string;
      groupKey: string;
      scopeKey: string;
      offline: boolean;
      control: Exclude<ProjectListPageControl, null>;
    }
  | {
      kind: "search-more";
      key: string;
      serverId: string;
      scopeKey: string;
      offline: boolean;
      control: Exclude<ProjectListPageControl, null>;
    };

export type ProjectListHostInput = {
  serverId: string;
  deviceId: string;
  showHeader: boolean;
  projects: Array<{
    key: string;
    parentKey: string | null;
    depth: number;
    serverId: string;
    projectId: string;
    scopeKey: string;
    offline: boolean;
    expanded: boolean;
    conversations: NavigationConversation[];
    pageControl: ProjectListPageControl;
  }>;
  unassigned: Array<{
    key: string;
    serverId: string;
    scopeKey: string;
    offline: boolean;
    expanded: boolean;
    conversations: NavigationConversation[];
    pageControl: ProjectListPageControl;
  }>;
  searchScopes: Array<{
    scopeKey: string;
    serverId: string;
    offline: boolean;
    pageControl: ProjectListPageControl;
  }>;
};

/**
 * Flattens hosts, projects, expanded conversation rows, unassigned sections, and
 * pagination controls into individual FlatList items with stable, unique keys.
 * Keeping one visual row per FlatList cell avoids mutating the height of a
 * nested container cell when threads are archived or collapsed on Android Fabric.
 */
export function buildProjectListItems(
  hosts: readonly ProjectListHostInput[],
  { searchMode }: { searchMode: boolean },
): ProjectListItem[] {
  const items: ProjectListItem[] = [];
  for (const host of hosts) {
    if (host.showHeader) {
      items.push({
        kind: "host",
        key: JSON.stringify(["host", host.serverId, host.deviceId]),
        serverId: host.serverId,
      });
    }
    for (const project of host.projects) {
      items.push({
        kind: "project",
        key: JSON.stringify(["project", project.key]),
        groupKey: project.key,
        parentKey: project.parentKey,
        depth: project.depth,
      });
      if (project.expanded) {
        for (const conversation of project.conversations) {
          items.push({
            kind: "conversation",
            key: JSON.stringify(["conversation", project.key, conversation.conversationId]),
            groupKey: project.key,
            serverId: project.serverId,
            projectId: project.projectId,
            conversation,
            offline: project.offline,
            depth: project.depth,
          });
        }
        if (!searchMode && project.pageControl) {
          items.push({
            kind: "load-more",
            key: JSON.stringify(["load-more", project.key, project.scopeKey]),
            groupKey: project.key,
            scopeKey: project.scopeKey,
            offline: project.offline,
            control: project.pageControl,
          });
        }
      }
    }
    for (const group of host.unassigned) {
      items.push({
        kind: "unassigned",
        key: JSON.stringify(["unassigned", group.key]),
        groupKey: group.key,
      });
      if (group.expanded) {
        for (const conversation of group.conversations) {
          items.push({
            kind: "conversation",
            key: JSON.stringify(["conversation", group.key, conversation.conversationId]),
            groupKey: group.key,
            serverId: group.serverId,
            projectId: null,
            conversation,
            offline: group.offline,
            depth: 0,
          });
        }
        if (!searchMode && group.pageControl) {
          items.push({
            kind: "load-more",
            key: JSON.stringify(["load-more", group.key, group.scopeKey]),
            groupKey: group.key,
            scopeKey: group.scopeKey,
            offline: group.offline,
            control: group.pageControl,
          });
        }
      }
    }
    if (searchMode) {
      for (const scope of host.searchScopes) {
        if (scope.pageControl) {
          items.push({
            kind: "search-more",
            key: JSON.stringify(["search-more", scope.scopeKey]),
            serverId: scope.serverId,
            scopeKey: scope.scopeKey,
            offline: scope.offline,
            control: scope.pageControl,
          });
        }
      }
    }
  }
  return items;
}

/**
 * Extracts deduplicated owning groupKeys from FlatList viewable items so that
 * lazy scope loading stays active whether the section header, one of its child
 * conversation rows, or its load-more row is currently in the viewport.
 */
export function visibleGroupKeysFromViewableItems(
  viewableItems: ReadonlyArray<{ item?: ProjectListItem | null }>,
): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const token of viewableItems) {
    const item = token.item;
    if (!item) continue;
    if (
      item.kind === "project" ||
      item.kind === "unassigned" ||
      item.kind === "conversation" ||
      item.kind === "load-more"
    ) {
      if (!seen.has(item.groupKey)) {
        seen.add(item.groupKey);
        keys.push(item.groupKey);
      }
    }
  }
  return keys;
}
