import { describe, expect, it } from "vitest";
import type { NavigationConversation } from "@nexus/client/types";
import {
  buildProjectListItems,
  visibleGroupKeysFromViewableItems,
  type ProjectListHostInput,
} from "../src/utils/projectListItems";

const conv = (conversationId: string): NavigationConversation => ({
  conversationId,
  title: `Thread ${conversationId}`,
  createdAt: "2026-01-01T00:00:00.000Z",
  project: null,
  archivedAt: null,
});

const groupKey = (serverId: string, deviceId: string, projectId: string | null) =>
  JSON.stringify([serverId, deviceId, projectId]);

const scopeKey = (serverId: string, deviceId: string, scope: string, q = "") =>
  JSON.stringify([serverId, deviceId, scope, q]);

describe("buildProjectListItems", () => {
  it("flattens expanded projects, nested projects, unassigned rows, and pagination into separate cells", () => {
    const host: ProjectListHostInput = {
      serverId: "srv-1",
      deviceId: "dev-1",
      showHeader: false,
      projects: [
        {
          key: groupKey("srv-1", "dev-1", "parent"),
          parentKey: null,
          depth: 0,
          serverId: "srv-1",
          projectId: "parent",
          scopeKey: scopeKey("srv-1", "dev-1", "project:parent"),
          offline: false,
          expanded: true,
          conversations: [conv("c1"), conv("c2")],
          pageControl: "more",
        },
        {
          key: groupKey("srv-1", "dev-1", "child"),
          parentKey: groupKey("srv-1", "dev-1", "parent"),
          depth: 1,
          serverId: "srv-1",
          projectId: "child",
          scopeKey: scopeKey("srv-1", "dev-1", "project:child"),
          offline: false,
          expanded: false,
          conversations: [conv("c3")],
          pageControl: "more",
        },
      ],
      unassigned: [
        {
          key: groupKey("srv-1", "dev-1", null),
          serverId: "srv-1",
          scopeKey: scopeKey("srv-1", "dev-1", "unassigned"),
          offline: false,
          expanded: true,
          conversations: [conv("u1")],
          pageControl: "retry",
        },
      ],
      searchScopes: [],
    };

    const items = buildProjectListItems([host], { searchMode: false });

    expect(items.map((item) => item.kind)).toEqual([
      "project",
      "conversation",
      "conversation",
      "load-more",
      "project",
      "unassigned",
      "conversation",
      "load-more",
    ]);
    expect(new Set(items.map((item) => item.key)).size).toBe(items.length);
  });

  it("keeps keys unique when identical projectId and conversationId exist across hosts and devices", () => {
    const hosts: ProjectListHostInput[] = [
      { serverId: "srv-1", deviceId: "dev-1" },
      { serverId: "srv-2", deviceId: "dev-1" },
      { serverId: "srv-1", deviceId: "dev-2" },
    ].map(({ serverId, deviceId }) => ({
      serverId,
      deviceId,
      showHeader: true,
      projects: [
        {
          key: groupKey(serverId, deviceId, "same-project"),
          parentKey: null,
          depth: 0,
          serverId,
          projectId: "same-project",
          scopeKey: scopeKey(serverId, deviceId, "project:same-project"),
          offline: false,
          expanded: true,
          conversations: [conv("same-thread")],
          pageControl: "more",
        },
      ],
      unassigned: [
        {
          key: groupKey(serverId, deviceId, null),
          serverId,
          scopeKey: scopeKey(serverId, deviceId, "unassigned"),
          offline: false,
          expanded: true,
          conversations: [conv("same-thread")],
          pageControl: null,
        },
      ],
      searchScopes: [],
    }));

    const items = buildProjectListItems(hosts, { searchMode: false });
    const keys = items.map((item) => item.key);

    expect(items).toHaveLength(18);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("removes only the archived conversation cell without changing surviving row keys", () => {
    const buildWith = (conversationIds: string[]) =>
      buildProjectListItems(
        [
          {
            serverId: "srv-1",
            deviceId: "dev-1",
            showHeader: false,
            projects: [
              {
                key: groupKey("srv-1", "dev-1", "p1"),
                parentKey: null,
                depth: 0,
                serverId: "srv-1",
                projectId: "p1",
                scopeKey: scopeKey("srv-1", "dev-1", "project:p1"),
                offline: false,
                expanded: true,
                conversations: conversationIds.map(conv),
                pageControl: null,
              },
            ],
            unassigned: [],
            searchScopes: [],
          },
        ],
        { searchMode: false },
      );

    const before = buildWith(["c1", "c2", "c3"]);
    const after = buildWith(["c1", "c3"]);

    expect(after).toEqual(
      before.filter((item) => !(item.kind === "conversation" && item.conversation.conversationId === "c2")),
    );
  });

  it("suppresses per-group load-more rows and emits search-more rows in search mode", () => {
    const items = buildProjectListItems(
      [
        {
          serverId: "srv-1",
          deviceId: "dev-1",
          showHeader: true,
          projects: [
            {
              key: groupKey("srv-1", "dev-1", "p1"),
              parentKey: null,
              depth: 0,
              serverId: "srv-1",
              projectId: "p1",
              scopeKey: scopeKey("srv-1", "dev-1", "project:p1"),
              offline: false,
              expanded: true,
              conversations: [conv("c1")],
              pageControl: "more",
            },
          ],
          unassigned: [
            {
              key: groupKey("srv-1", "dev-1", null),
              serverId: "srv-1",
              scopeKey: scopeKey("srv-1", "dev-1", "unassigned"),
              offline: false,
              expanded: true,
              conversations: [conv("u1")],
              pageControl: "loading",
            },
          ],
          searchScopes: [
            {
              scopeKey: scopeKey("srv-1", "dev-1", "search", "foo"),
              serverId: "srv-1",
              offline: false,
              pageControl: "more",
            },
            {
              scopeKey: scopeKey("srv-1", "dev-1", "search-host", "bar"),
              serverId: "srv-1",
              offline: false,
              pageControl: null,
            },
          ],
        },
      ],
      { searchMode: true },
    );

    expect(items.map((item) => item.kind)).toEqual([
      "host",
      "project",
      "conversation",
      "unassigned",
      "conversation",
      "search-more",
    ]);
  });

  it("maps visible conversation, load-more, project, and unassigned items back to unique groupKeys", () => {
    const p1 = groupKey("srv-1", "dev-1", "p1");
    const p2 = groupKey("srv-1", "dev-1", "p2");
    const u = groupKey("srv-1", "dev-1", null);
    const items = buildProjectListItems(
      [
        {
          serverId: "srv-1",
          deviceId: "dev-1",
          showHeader: true,
          projects: [
            {
              key: p1,
              parentKey: null,
              depth: 0,
              serverId: "srv-1",
              projectId: "p1",
              scopeKey: scopeKey("srv-1", "dev-1", "project:p1"),
              offline: false,
              expanded: true,
              conversations: [conv("c1"), conv("c2")],
              pageControl: "more",
            },
            {
              key: p2,
              parentKey: null,
              depth: 0,
              serverId: "srv-1",
              projectId: "p2",
              scopeKey: scopeKey("srv-1", "dev-1", "project:p2"),
              offline: false,
              expanded: true,
              conversations: [conv("c3")],
              pageControl: null,
            },
          ],
          unassigned: [
            {
              key: u,
              serverId: "srv-1",
              scopeKey: scopeKey("srv-1", "dev-1", "unassigned"),
              offline: false,
              expanded: true,
              conversations: [conv("u1")],
              pageControl: null,
            },
          ],
          searchScopes: [],
        },
      ],
      { searchMode: false },
    );

    // Header for p1 scrolled off screen, only its conversation & load-more rows remain visible.
    const visibleSlice = items.filter((item) => item.kind !== "project" || item.groupKey !== p1);
    expect(
      visibleGroupKeysFromViewableItems(visibleSlice.map((item) => ({ item }))),
    ).toEqual([p1, p2, u]);

    // Host and search-more items do not emit groupKeys.
    expect(
      visibleGroupKeysFromViewableItems([
        { item: items[0] },
        {
          item: {
            kind: "search-more",
            key: "search-more:s1",
            serverId: "srv-1",
            scopeKey: "s1",
            offline: false,
            control: "more",
          },
        },
        { item: null },
      ]),
    ).toEqual([]);
  });
});
