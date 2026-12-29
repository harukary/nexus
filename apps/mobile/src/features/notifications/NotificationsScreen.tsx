import { BackendIcon } from "../../components/BackendIcon";
import { ProjectIcon } from "../../components/ProjectIcon";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, SectionList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter, useLocalSearchParams } from "expo-router";
import { useInfiniteQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bell, Bot, Clock, Flag, MessageSquare, Monitor, Server, Settings, Terminal } from "lucide-react-native";
import { ConnectSettingsScreen } from "./ConnectSettingsScreen";
import { resolveNotificationRoute } from "./pushNavigation";
import { dismissReadNotifications } from "./dismissRead";
import {
  groupSectionNotifications,
  isActionNotification,
  monogramToneIndex,
  projectMonogram,
  resolveNotificationPresentation,
  type CachedConversationInfo,
  type NotificationInboxFilter,
  type NotificationPresentation,
  type NotificationSeverity
} from "./notificationPresentation";
import {
  isCloudAccessDenied,
  notificationTargetKind,
  type CloudNotification,
  type CloudNotificationsClient
} from "@nexus/client/cloudNotifications";
import { BACKEND_LABELS, type BackendKind, type ProjectSummary, type ScheduledRun, type TaskExecution } from "@nexus/client/types";
import type { BotSummary } from "@nexus/client/bots";
import { useCloudAccount } from "../../state/cloudAccount";
import { useAuth, type HostConnection } from "../../state/authStore";
import { useScreenActive } from "../../state/screenActivity";
import { useI18n } from "../../i18n/I18nProvider";
import { TABULAR_NUMS, useTheme } from "../../theme";
import { activityDay } from "@nexus/client/homeActivity";
import { conversationRouteParams } from "../../utils/conversationNavigation";
import { ScheduledRunsSheet } from "../tabs/ScheduledRunsSheet";
import { TaskExecutionSheet } from "../tabs/TaskExecutionSheet";
import { botKey } from "../tabs/botQueryKeys";
import { botsEnabled } from "../tabs/botsEnabled";

const backendNames: Record<string, string> = {
  codex: BACKEND_LABELS.codex.full,
  claude: BACKEND_LABELS.claude.full,
  opencode: BACKEND_LABELS.opencode.full,
  antigravity: BACKEND_LABELS.antigravity.full
};

const MONOGRAM_TONES = {
  light: [
    { bg: "#E3EFE9", fg: "#16543C" },
    { bg: "#E4ECFA", fg: "#1D4ED8" },
    { bg: "#F4E9F9", fg: "#7E22CE" },
    { bg: "#FBEAD8", fg: "#9A3412" },
    { bg: "#E3F2F4", fg: "#0F766E" },
    { bg: "#FCE7EE", fg: "#BE123C" }
  ],
  dark: [
    { bg: "#173327", fg: "#6EE7B7" },
    { bg: "#172744", fg: "#93C5FD" },
    { bg: "#2B1B38", fg: "#D8B4FE" },
    { bg: "#372115", fg: "#FDBA74" },
    { bg: "#153237", fg: "#5EEAD4" },
    { bg: "#381824", fg: "#FDA4AF" }
  ]
} as const;

type Detail = { serverId: string; deviceId: string; epoch: number } & (
  | { kind: "automation"; run: ScheduledRun }
  | { kind: "task"; task: TaskExecution }
);

type DisplayRow = {
  item: CloudNotification;
  repeatCount: number;
  isExpandedHead: boolean;
  isExpandedChild: boolean;
  headId: number;
};

export function NotificationsScreen({ embedded = false }: { embedded?: boolean } = {}) {
  const { client, plusActive, queryScope, accountId } = useCloudAccount();
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const router = useRouter(), insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ notificationId?: string }>();
  const candidate = Number(params.notificationId);
  const selectedId = Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null;
  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);
  if (!client || !plusActive) return <ConnectSettingsScreen embedded={embedded} />;
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg.canvas, paddingTop: embedded ? 0 : insets.top, paddingBottom: embedded ? insets.bottom : 0 }}>
      <View style={[styles.header, { borderColor: colors.border.subtle }]}>
        <Pressable
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace("/(tabs)");
          }}
          accessibilityRole="button"
          accessibilityLabel={L("戻る", "Back")}
          style={styles.iconButton}
        >
          <ArrowLeft size={22} color={colors.fg.primary} />
        </Pressable>
        <Text accessibilityRole="header" style={{ flex: 1, color: colors.fg.primary, fontSize: 19, fontWeight: "700" }}>
          {L("通知", "Notifications")}
        </Text>
        <Pressable onPress={() => router.push("/connect")} accessibilityRole="button" accessibilityLabel={L("通知設定", "Notification settings")} style={styles.iconButton}>
          <Settings size={21} color={colors.fg.primary} />
        </Pressable>
      </View>
      <Inbox key={JSON.stringify(queryScope)} client={client} accountId={accountId} scope={queryScope} selectedId={selectedId} />
    </View>
  );
}

function NotificationSourceIcon({
  presentation,
  host,
  rowBg
}: {
  presentation: NotificationPresentation;
  host: HostConnection | undefined;
  rowBg: string;
}) {
  const { theme: { colors, colorScheme } } = useTheme();
  const { source, severity, statusLabel } = presentation;
  const badgeText =
    severity === "danger" ? "×" : presentation.source.kind === "bot" && severity === "action" ? "?" : severity === "action" || severity === "attention" ? "!" : null;
  const badgeBg = severity === "danger" ? colors.status.danger : colors.status.attention;

  const renderTile = () => {
    if (source.kind === "project") {
      const tone = MONOGRAM_TONES[colorScheme][monogramToneIndex(source.projectName, MONOGRAM_TONES[colorScheme].length)];
      const monogram = (
        <View style={[styles.sourceTile, { backgroundColor: tone.bg }]}>
          <Text style={[styles.monogramText, { color: tone.fg }]}>{projectMonogram(source.projectName)}</Text>
        </View>
      );
      if (source.project?.iconPath && host) {
        const rootId = source.project.roots.find((r) => r.isPrimary)?.rootId ?? source.project.roots[0]?.rootId;
        return (
          <ProjectIcon
            client={host.client}
            scope={{ serverId: host.profile.serverId, deviceId: host.profile.deviceId }}
            projectId={source.project.id}
            rootId={rootId}
            iconPath={source.project.iconPath}
            size={38}
            fallback={monogram}
          />
        );
      }
      return monogram;
    }
    if (source.kind === "bot") {
      return (
        <View style={[styles.sourceTile, { backgroundColor: colors.accent.soft }]}>
          <Bot size={20} color={colors.accent.text} />
        </View>
      );
    }
    if (source.kind === "backend") {
      const known = Boolean(BACKEND_LABELS[source.backend as BackendKind]);
      return (
        <View style={[styles.sourceTile, { backgroundColor: colors.bg.raised, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border.subtle }]}>
          {known ? <BackendIcon backend={source.backend as BackendKind} size={22} decorative /> : <Server size={18} color={colors.fg.secondary} />}
        </View>
      );
    }
    const NeutralIcon =
      source.kind === "host"
        ? Monitor
        : source.kind === "automation"
          ? Clock
          : source.kind === "task"
            ? Terminal
            : source.kind === "goal"
              ? Flag
              : MessageSquare;
    return (
      <View style={[styles.sourceTile, { backgroundColor: colors.status.neutralBg }]}>
        <NeutralIcon size={19} color={colors.status.neutral} />
      </View>
    );
  };

  const badgeChar =
    severity === "action" && (statusLabel.includes("回答") || statusLabel.includes("Question")) ? "?" : badgeText;

  return (
    <View style={styles.avatarWrap}>
      {renderTile()}
      {badgeChar ? (
        <View style={[styles.statusBadge, { backgroundColor: badgeBg, borderColor: rowBg }]}>
          <Text style={styles.statusBadgeText}>{badgeChar}</Text>
        </View>
      ) : null}
    </View>
  );
}

function Inbox({
  client,
  accountId,
  scope,
  selectedId
}: {
  client: CloudNotificationsClient;
  accountId: string | null;
  scope: readonly unknown[];
  selectedId: number | null;
}) {
  const { theme: { colors, radius } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const { hosts } = useAuth();
  const router = useRouter();
  const screenActive = useScreenActive();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<NotificationInboxFilter>("all");
  const [expandedGroups, setExpandedGroups] = useState<Set<number>>(() => new Set());
  const [working, setWorking] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const pullLock = useRef(false);
  const [actionError, setActionError] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  const lock = useRef(false);
  const alive = useRef(true);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current?.abort();
    };
  }, []);

  const apiFilter = filter === "unread" ? "unread" : "all";
  const page = useInfiniteQuery({
    queryKey: [...scope, "inbox", apiFilter],
    queryFn: ({ signal, pageParam }) => client.getInbox(apiFilter, pageParam, signal),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    enabled: screenActive,
    staleTime: 15_000,
    retry: false
  });
  const projectsQueries = useQueries({
    queries: hosts.map((h) => ({
      queryKey: ["projects", h.profile.serverId, h.profile.deviceId],
      enabled: Boolean(h.client && screenActive),
      queryFn: ({ signal }: { signal: AbortSignal }) => h.client!.listProjects(signal),
      staleTime: 60_000,
      retry: false
    }))
  });
  const botsQueries = useQueries({
    queries: hosts.map((h) => ({
      queryKey: [...botKey(h), "list"],
      enabled: Boolean(botsEnabled && h.client && screenActive),
      queryFn: ({ signal }: { signal: AbortSignal }) => h.client!.listBots(signal),
      staleTime: 60_000,
      retry: false
    }))
  });

  const denied = isCloudAccessDenied(page.error);
  useEffect(() => {
    if (denied) void queryClient.invalidateQueries({ queryKey: [...scope, "me"] });
  }, [denied, queryClient, scope]);

  const unfilteredRows = Array.from(
    new Map((denied ? [] : page.data?.pages.flatMap((p) => p.items) ?? []).map((item) => [item.id, item])).values()
  ).sort((a, b) => b.id - a.id);

  const actionCount = unfilteredRows.filter((item) => isActionNotification(item.eventType) && item.readAt === null).length;
  const rows = filter === "action" ? unfilteredRows.filter((item) => isActionNotification(item.eventType)) : unfilteredRows;

  const projectsByServer = useMemo(() => {
    const map = new Map<string, readonly ProjectSummary[]>();
    hosts.forEach((h, i) => {
      const list = projectsQueries[i]?.data?.projects;
      if (list) map.set(h.profile.serverId, list);
    });
    return map;
  }, [hosts, projectsQueries]);

  const botsByServer = useMemo(() => {
    const map = new Map<string, readonly BotSummary[]>();
    hosts.forEach((h, i) => {
      const list = botsQueries[i]?.data?.bots;
      if (list) map.set(h.profile.serverId, list);
    });
    return map;
  }, [hosts, botsQueries]);

  const conversationsByServer = useMemo(() => {
    const map = new Map<string, Map<string, CachedConversationInfo>>();
    for (const h of hosts) {
      const convMap = new Map<string, CachedConversationInfo>();
      const cached = queryClient.getQueriesData<{ conversations?: Array<{ conversationId?: string; title?: string | null; project?: { id: string; name: string } | null }> }>({
        queryKey: ["conversations", h.profile.serverId]
      });
      for (const [, data] of cached) {
        if (!data || !Array.isArray(data.conversations)) continue;
        for (const c of data.conversations) {
          if (typeof c.conversationId === "string" && !convMap.has(c.conversationId)) {
            convMap.set(c.conversationId, { title: c.title, project: c.project });
          }
        }
      }
      map.set(h.profile.serverId, convMap);
    }
    return map;
  }, [hosts, queryClient, unfilteredRows]);

  const dayBuckets: { title: string; items: CloudNotification[] }[] = [];
  for (const item of rows) {
    const title = activityDay(item.receivedAt);
    const last = dayBuckets.at(-1);
    if (last?.title === title) last.items.push(item);
    else dayBuckets.push({ title, items: [item] });
  }
  const sections: { title: string; data: DisplayRow[] }[] = dayBuckets.map((bucket) => {
    const groups = groupSectionNotifications(bucket.items);
    const data: DisplayRow[] = [];
    for (const group of groups) {
      const expanded = group.repeats.length > 0 && expandedGroups.has(group.head.id);
      data.push({
        item: group.head,
        repeatCount: expanded ? 0 : group.repeats.length,
        isExpandedHead: expanded,
        isExpandedChild: false,
        headId: group.head.id
      });
      if (expanded) {
        for (const repeat of group.repeats) {
          data.push({
            item: repeat,
            repeatCount: 0,
            isExpandedHead: false,
            isExpandedChild: true,
            headId: group.head.id
          });
        }
      }
    }
    return { title: bucket.title, data };
  });

  const toggleGroup = (headId: number) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(headId)) next.delete(headId);
      else next.add(headId);
      return next;
    });
  };

  const refresh = () => {
    if (pullLock.current) return;
    pullLock.current = true;
    setPullRefreshing(true);
    void Promise.allSettled([page.refetch(), queryClient.invalidateQueries({ queryKey: [...scope, "unread"] })]).finally(() => {
      pullLock.current = false;
      if (alive.current) setPullRefreshing(false);
    });
  };
  const newest = unfilteredRows[0]?.id;
  const unread = page.data?.pages[0]?.unreadCount ?? 0;
  const setReadCount = async (count: number) => {
    if (!alive.current) return;
    queryClient.setQueryData([...scope, "unread"], count);
    if (accountId) void dismissReadNotifications(client, accountId);
    await queryClient.invalidateQueries({ queryKey: [...scope, "inbox"] });
    void queryClient.invalidateQueries({ queryKey: [...scope, "unread"] });
  };
  const execute = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setWorking(true);
    setActionError(false);
    try {
      await action();
    } catch (error) {
      if (alive.current) {
        setActionError(true);
        if (isCloudAccessDenied(error)) {
          void queryClient.invalidateQueries({ queryKey: [...scope, "me"] });
          void queryClient.invalidateQueries({ queryKey: [...scope, "inbox"] });
        }
      }
    } finally {
      lock.current = false;
      if (alive.current) setWorking(false);
    }
  };
  const openConversation = (serverId: string, id: string, anchorMessageId?: number) => {
    if (!alive.current) return;
    setDetail(null);
    router.push({ pathname: "/conversation/[id]", params: conversationRouteParams({ serverId, conversationId: id, anchorMessageId }) });
  };
  const open = async (item: CloudNotification) => {
    if (item.readAt === null) await setReadCount(await client.markRead(item.id));
    if (!alive.current) return;
    const target = notificationTargetKind(item.eventType);
    if (target === "inbox") return;
    const host = hosts.find((h) => h.profile.serverId === item.serverId);
    if (!host?.client) {
      Alert.alert(
        L("ホストが利用できません", "Host unavailable"),
        L("履歴は引き続き確認できます。対象のホストに接続してください。", "The notification remains in your inbox. Pair or reconnect to its Host.")
      );
      return;
    }
    if (target === "thread") {
      const decision = await resolveNotificationRoute(queryClient, hosts, item);
      if (!alive.current) return;
      if (decision.kind === "bot") {
        router.navigate({ pathname: "/(tabs)/bots", params: { serverId: decision.serverId, botId: decision.botId } });
      } else if (decision.kind === "thread") {
        openConversation(decision.serverId, decision.conversationId);
      }
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const identity = { serverId: host.profile.serverId, deviceId: host.profile.deviceId, epoch: host.epoch };
    try {
      const next: Detail =
        target === "task"
          ? { ...identity, kind: "task", task: await host.client.getTaskExecution(item.targetId, controller.signal) }
          : { ...identity, kind: "automation", run: await host.client.getScheduledRun(item.targetId, controller.signal) };
      if (alive.current && !controller.signal.aborted) setDetail(next);
    } catch {
      if (alive.current && !controller.signal.aborted)
        Alert.alert(
          L("実行の詳細を取得できません", "Execution unavailable"),
          L("ホストへの接続と実行履歴を確認してください。", "Reconnect to the Host or check whether the run is still retained.")
        );
    } finally {
      if (request.current === controller) request.current = null;
    }
  };
  const handledSelection = useRef<number | null>(null);
  useEffect(() => {
    if (selectedId === null || handledSelection.current === selectedId || working || !screenActive) return;
    handledSelection.current = selectedId;
    router.setParams({ notificationId: undefined });
    void execute(async () => open(await client.getNotification(selectedId)));
  }, [selectedId, working, screenActive]);

  const labels: Record<CloudNotification["eventType"], string> = {
    "approval.requested": L("承認が必要です", "Approval required"),
    "question.requested": L("回答が必要です", "Question pending"),
    "turn.completed": L("応答が完了しました", "Turn completed"),
    "turn.failed": L("応答に失敗しました", "Turn failed"),
    "automation.completed": L("Automationが完了しました", "Automation completed"),
    "automation.failed": L("Automationに失敗しました", "Automation failed"),
    "task.completed": L("Taskが完了しました", "Task completed"),
    "task.failed": L("Taskに失敗しました", "Task failed"),
    "turn.interrupted": L("応答が中断されました", "Turn interrupted"),
    "queue.paused": L("送信待ちの指示が止まっています", "Queued messages are paused"),
    "goal.completed": L("Goalが完了しました", "Goal completed"),
    "goal.stopped": L("Goalが停止しました", "Goal stopped"),
    "automation.stopped": L("Automationが停止しました", "Automation stopped"),
    "host.started": L("ホストが起動しました", "Host started"),
    "host.restart_completed": L("ホストの再起動が完了しました", "Host restart completed"),
    "host.restart_failed": L("ホストの再起動に失敗しました", "Host restart failed"),
    "host.update_completed": L("ホストの更新が完了しました", "Host update completed"),
    "host.update_failed": L("ホストの更新に失敗しました", "Host update failed"),
    "backend.unavailable": L("バックエンドが利用できません", "Backend unavailable"),
    "usage.low": L("利用上限が近づいています", "Usage limit is near"),
    "usage.exhausted": L("利用上限に達しました", "Usage limit reached"),
    "usage.recovered": L("利用上限が回復しました", "Usage limit recovered")
  };
  const botLabels: Partial<Record<CloudNotification["eventType"], string>> = {
    "turn.completed": L("Bot からの報告", "Update from Bot"),
    "question.requested": L("Bot からの確認", "Question from Bot")
  };

  const severityTextColor = (severity: NotificationSeverity) =>
    severity === "action" || severity === "attention"
      ? colors.status.attention
      : severity === "danger"
        ? colors.status.danger
        : colors.fg.secondary;

  const detailHost = detail && hosts.find((h) => h.profile.serverId === detail.serverId && h.profile.deviceId === detail.deviceId && h.epoch === detail.epoch);
  const filterItems: { value: NotificationInboxFilter; label: string; dot?: boolean }[] = [
    { value: "all", label: L("すべて", "All") },
    { value: "unread", label: unread > 0 ? `${L("未読", "Unread")} ${unread > 99 ? "99+" : unread}` : L("未読", "Unread") },
    { value: "action", label: actionCount > 0 ? `${L("要対応", "Action")} ${actionCount}` : L("要対応", "Action"), dot: actionCount > 0 }
  ];

  return (
    <>
      <View style={[styles.toolbar, { borderColor: colors.border.subtle }]}>
        <View style={{ flexDirection: "row", gap: 4, flexShrink: 1 }}>
          {filterItems.map((entry) => (
            <Pressable
              key={entry.value}
              accessibilityRole="button"
              accessibilityState={{ selected: filter === entry.value }}
              onPress={() => {
                setFilter(entry.value);
                setActionError(false);
              }}
              style={[
                styles.filter,
                { borderRadius: radius.pill, backgroundColor: filter === entry.value ? colors.accent.soft : colors.bg.canvas }
              ]}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                {entry.dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.status.attention }} /> : null}
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: filter === entry.value ? "600" : "400",
                    color: filter === entry.value ? colors.accent.text : colors.fg.secondary,
                    fontVariant: [...TABULAR_NUMS]
                  }}
                >
                  {entry.label}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={working || page.isError || !newest || unread === 0}
          onPress={() => void execute(async () => { if (newest) await setReadCount(await client.markAllRead(newest)); })}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 6, opacity: working || page.isError || !newest || unread === 0 ? 0.45 : 1 }}
        >
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accent.text }}>{L("すべて既読", "Mark all read")}</Text>
        </Pressable>
      </View>

      {page.isError && unfilteredRows.length > 0 ? (
        <Text accessibilityLiveRegion="polite" style={{ color: colors.status.attention, paddingHorizontal: 16, paddingTop: 8, fontSize: 12 }}>
          {L("取得できませんでした。最終取得値を表示中です。下に引いて再試行。", "Refresh failed. Showing last known notifications. Pull down to retry.")}
        </Text>
      ) : null}
      {actionError ? (
        <Text style={{ color: colors.status.danger, paddingHorizontal: 16, paddingTop: 8, fontSize: 13 }}>
          {L("通知の更新を確認できませんでした。再試行してください。", "Could not confirm the update. Please retry.")}
        </Text>
      ) : null}

      <SectionList
        sections={sections}
        keyExtractor={(entry) => String(entry.item.id)}
        stickySectionHeadersEnabled={false}
        // Android's default removeClippedSubviews=true can detach/overlap rows
        // when filtering, marking read, or expanding/collapsing grouped alerts.
        removeClippedSubviews={false}
        refreshControl={<RefreshControl refreshing={pullRefreshing} onRefresh={refresh} tintColor={colors.fg.secondary} />}
        renderSectionHeader={({ section }) => (
          <Text style={{ color: colors.fg.muted, fontSize: 12, fontWeight: "600", paddingHorizontal: 16, paddingVertical: 9 }}>{section.title}</Text>
        )}
        renderItem={({ item: entry }) => {
          const { item, repeatCount, isExpandedHead, isExpandedChild, headId } = entry;
          const host = hosts.find((h) => h.profile.serverId === item.serverId);
          const presentation = resolveNotificationPresentation({
            item,
            hostName: host?.profile.displayName ?? null,
            showHostLabel: hosts.length > 1 || !host,
            projects: projectsByServer.get(item.serverId) ?? [],
            bots: botsByServer.get(item.serverId) ?? [],
            conversations: conversationsByServer.get(item.serverId) ?? new Map(),
            labels,
            botLabels,
            unpairedHostLabel: L("未登録のホスト", "Unpaired Host"),
            backendLabels: backendNames,
            tagLabels: {
              bot: "Bot",
              host: L("ホスト", "Host"),
              usage: L("利用枠", "Usage"),
              backend: L("バックエンド", "Backend")
            }
          });
          const isUrgentUnread = presentation.severity === "action" && item.readAt === null;
          const baseRowBg = isUrgentUnread ? colors.status.attentionBg : item.readAt === null ? colors.bg.subtle : colors.bg.canvas;
          const time = new Date(item.receivedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          const showStatusInSub = presentation.title !== presentation.statusLabel;
          const trailingParts = [presentation.projectName, presentation.hostLabel].filter(Boolean);
          const repeatLabel =
            repeatCount > 0
              ? L(`他${repeatCount}件`, `+${repeatCount} earlier`)
              : isExpandedHead
                ? L("折りたたむ", "Collapse")
                : null;
          const accessibilityParts = [
            presentation.title,
            presentation.kindTag,
            showStatusInSub ? presentation.statusLabel : null,
            ...trailingParts,
            repeatCount > 0 ? L(`他${repeatCount}件`, `${repeatCount} earlier`) : null,
            item.readAt === null ? L("未読", "Unread") : null
          ].filter(Boolean);

          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={accessibilityParts.join(", ")}
              disabled={working}
              onPress={() => void execute(() => open(item))}
              style={({ pressed }) => [
                styles.row,
                isExpandedChild ? styles.expandedChildRow : null,
                {
                  borderColor: colors.border.subtle,
                  backgroundColor: pressed ? colors.bg.pressed : baseRowBg
                }
              ]}
            >
              {isUrgentUnread ? <View style={[styles.urgentBar, { backgroundColor: colors.status.attention }]} /> : null}
              <View style={isExpandedChild ? { opacity: 0.72 } : undefined}>
                <NotificationSourceIcon presentation={presentation} host={host} rowBg={baseRowBg} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <View style={styles.rowTop}>
                  <View style={styles.titleGroup}>
                    <Text
                      numberOfLines={1}
                      style={{
                        flexShrink: 1,
                        fontSize: 15,
                        fontWeight: item.readAt === null || presentation.severity === "action" ? "600" : "500",
                        color: colors.fg.primary
                      }}
                    >
                      {presentation.title}
                    </Text>
                    {presentation.kindTag ? (
                      <View
                        style={[
                          styles.kindTag,
                          {
                            backgroundColor: presentation.source.kind === "bot" ? colors.accent.soft : colors.status.neutralBg
                          }
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: "600",
                            color: presentation.source.kind === "bot" ? colors.accent.text : colors.status.neutral
                          }}
                        >
                          {presentation.kindTag}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <View style={styles.timeCol}>
                    <Text style={{ fontSize: 11, color: colors.fg.muted, fontVariant: [...TABULAR_NUMS] }}>{time}</Text>
                    {item.readAt === null ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent.solid }} /> : null}
                  </View>
                </View>

                {showStatusInSub || trailingParts.length > 0 || repeatLabel ? (
                  <View style={styles.subRow}>
                    <Text numberOfLines={2} style={{ flexShrink: 1, fontSize: 13, lineHeight: 18, color: colors.fg.secondary }}>
                      {showStatusInSub ? (
                        <Text
                          style={{
                            color: severityTextColor(presentation.severity),
                            fontWeight: presentation.severity === "normal" ? "400" : "600"
                          }}
                        >
                          {presentation.statusLabel}
                        </Text>
                      ) : null}
                      {showStatusInSub && trailingParts.length > 0 ? " · " : null}
                      {trailingParts.join(" · ")}
                    </Text>
                    {repeatLabel ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={
                          repeatCount > 0 ? L(`過去の通知${repeatCount}件を表示`, `Show ${repeatCount} earlier notifications`) : L("折りたたむ", "Collapse group")
                        }
                        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        onPress={() => toggleGroup(headId)}
                        style={[styles.repeatPill, { backgroundColor: colors.bg.raised, borderColor: colors.border.subtle }]}
                      >
                        <Text style={{ fontSize: 11, fontWeight: "600", color: colors.fg.secondary }}>{repeatLabel}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </Pressable>
          );
        }}
        ListEmptyComponent={
          page.isLoading ? (
            <ActivityIndicator style={{ padding: 28 }} color={colors.fg.secondary} />
          ) : page.isError ? (
            <Pressable accessibilityRole="button" onPress={() => void page.refetch()} style={{ padding: 16 }}>
              <Text style={{ color: colors.status.danger }}>{L("通知を取得できません。タップして再試行。", "Notifications unavailable. Tap to retry.")}</Text>
            </Pressable>
          ) : page.isSuccess ? (
            <View style={styles.empty}>
              <Bell size={28} color={colors.fg.muted} />
              <Text style={{ color: colors.fg.primary, fontSize: 16, fontWeight: "600" }}>
                {filter === "unread"
                  ? L("未読の通知はありません", "No unread notifications")
                  : filter === "action"
                    ? L("要対応の通知はありません", "No notifications require action")
                    : L("通知はありません", "No notifications yet")}
              </Text>
              {filter === "all" ? (
                <>
                  <Text style={{ color: colors.fg.secondary, textAlign: "center", lineHeight: 20, paddingHorizontal: 20 }}>
                    {L("まだHostの通知を有効にしていない場合は、通知設定から登録してください。", "If you have not enabled notifications for a Host, link it in notification settings.")}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => router.push({ pathname: "/connect/[section]", params: { section: "hosts" } })}
                    style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 12 }}
                  >
                    <Text style={{ color: colors.accent.text, fontWeight: "600" }}>{L("Hostごとの通知設定", "Host notifications")}</Text>
                  </Pressable>
                </>
              ) : null}
            </View>
          ) : undefined
        }
        ListFooterComponent={
          page.hasNextPage ? (
            <Pressable
              onPress={() => void page.fetchNextPage()}
              disabled={page.isFetching}
              accessibilityRole="button"
              style={{ padding: 16, alignItems: "center" }}
            >
              <Text style={{ color: colors.accent.text }}>{page.isFetchingNextPage ? L("読み込み中", "Loading…") : L("さらに読み込む", "Load older notifications")}</Text>
            </Pressable>
          ) : undefined
        }
        contentContainerStyle={{ paddingBottom: 20 }}
      />
      {detail && detailHost?.client && detail.kind === "automation" ? (
        <ScheduledRunsSheet
          key={detail.run.id}
          client={detailHost.client}
          serverId={detail.serverId}
          deviceId={detail.deviceId}
          hostName={detailHost.profile.displayName}
          jobId={detail.run.jobId}
          initialRun={detail.run}
          onClose={() => setDetail(null)}
          onOpenConversation={(id, anchor) => openConversation(detail.serverId, id, anchor)}
          onOpenTask={(task) => setDetail({ ...detail, kind: "task", task })}
        />
      ) : null}
      {detail && detailHost?.client && detail.kind === "task" ? (
        <TaskExecutionSheet
          key={detail.task.id}
          client={detailHost.client}
          serverId={detail.serverId}
          deviceId={detail.deviceId}
          hostName={detailHost.profile.displayName}
          task={detail.task}
          onClose={() => setDetail(null)}
          onOpenConversation={(id, anchor) => openConversation(detail.serverId, id, anchor)}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  header: { height: 48, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth, paddingRight: 12 },
  iconButton: { width: 48, height: 44, justifyContent: "center", alignItems: "center" },
  toolbar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  filter: { minHeight: 36, paddingHorizontal: 13, alignItems: "center", justifyContent: "center" },
  row: {
    minHeight: 66,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    position: "relative"
  },
  expandedChildRow: {
    paddingLeft: 28
  },
  urgentBar: {
    position: "absolute",
    left: 0,
    top: 6,
    bottom: 6,
    width: 3,
    borderTopRightRadius: 3,
    borderBottomRightRadius: 3
  },
  avatarWrap: {
    position: "relative",
    width: 38,
    height: 38,
    marginTop: 1,
    flexShrink: 0
  },
  sourceTile: {
    width: 38,
    height: 38,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden"
  },
  monogramText: {
    fontSize: 15,
    fontWeight: "700"
  },
  statusBadge: {
    position: "absolute",
    right: -3,
    bottom: -3,
    width: 17,
    height: 17,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center"
  },
  statusBadgeText: {
    color: "#FFFFFF",
    fontSize: 10,
    fontWeight: "800",
    lineHeight: 12
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0
  },
  kindTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    flexShrink: 0
  },
  timeCol: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0
  },
  subRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap"
  },
  repeatPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth
  },
  empty: { paddingVertical: 44, paddingHorizontal: 24, alignItems: "center", gap: 12 }
});
