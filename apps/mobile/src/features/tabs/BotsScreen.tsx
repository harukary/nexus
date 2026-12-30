import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useRouter } from "expo-router";
import { ActivityIndicator, Alert, Keyboard, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bell, BellOff, Bot, Check, ChevronDown, MoreHorizontal, ChevronRight, ChevronUp, CircleAlert, Pause, Pin, PinOff, Play, Plus, X } from "lucide-react-native";
import {
  BOT_NEEDS_YOU_LABELS, botHomeToolControlLabel, botHomeToolProfilePreset, botNeedsYouText, botNoticeText, botListTime, currentBotSummary, type BotListRow,
  type BotDetail, type BotHomeToolBackend, type BotHomeToolProfilePreset, type BotNeedsYouItem, type BotPreferences, type BotSummary, type BotWorkRow
} from "@nexus/client/bots";
import { NexusApiError } from "@nexus/client/client";
import { HostScope, useAuth, type HostConnection } from "../../state/authStore";
import { useLocalStore } from "../../state/localStore";
import { useAndroidBack } from "../../utils/useAndroidBack";
import type { SseConnectionState } from "@nexus/client/sse";
import { useScreenActive } from "../../state/screenActivity";
import {BOT_HOME_DETAIL_POLL_MS,BOT_OPEN_DETAIL_POLL_MS,BOT_WORK_FALLBACK_POLL_MS,BOT_WORK_THREADS_POLL_MS} from "../../utils/pollingPolicy";
import { useTheme } from "../../theme";
import { useKeyboardVisible } from "../../components/keyboard";
import { useI18n } from "../../i18n/I18nProvider";
import { ScreenTabs } from "../../components/ScreenTabs";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { MarkdownContent } from "../../components/MarkdownContent";
import type { TimelineEntry } from "@nexus/client/timeline";
import type { ConversationTarget } from "../../utils/conversationNavigation";
import { useBotNeedsYou } from "./botQueries";
import { TabHeader } from "./TabHeader";
import { botKey } from "./botQueryKeys";
import { ConversationShell } from "../conversation/ConversationShell";
import { scheduleLabel } from "@nexus/client/scheduledTasks";
import { ScheduledTasksSheet } from "./ScheduledTasksSheet";
import {
  assignedWorkRows, automationStatus, botAttention, creationDraft, botHomeStatus, isSetAside, lastPersonInputAt, nextAsk, workTime,
  parseBotView, restoredBot, type BotView, type BotAskItem
} from "./botPresentation";

type Segment = "work" | "setup";
type Localize = (ja: string, en: string) => string;
type Open = (target: ConversationTarget) => void;

function useL(): Localize {
  const { locale } = useI18n();
  return (ja, en) => locale === "ja" ? ja : en;
}

const BOT_ERRORS: Record<string, [string, string]> = {
  bot_home_busy: ["Botが応答中です。完了してからやり直してください。", "The Bot is replying. Try again after it finishes."],
  memory_undo_conflict: ["その後MEMORY.mdが変更されたため、戻していません。", "MEMORY.md changed after that edit, so it was not restored."],
  memory_undo_unavailable: ["戻せる記憶の変更はありません。", "There is no memory edit to undo."],
  bot_revision_conflict: ["設定が別の場所で更新されました。内容を確認してやり直してください。", "The Bot changed elsewhere. Review it and try again."],
  bot_file_too_large: ["ファイルが大きすぎます。", "The file is too large."],
  bot_ask_closed: ["この質問はすでに終了しています。", "This question is already closed."]
};

function failureText(error: unknown, L: Localize): string {
  const known = error instanceof NexusApiError && error.code ? BOT_ERRORS[error.code] : undefined;
  return known ? L(known[0], known[1]) : error instanceof Error ? error.message : String(error);
}

/** Runs one Bot mutation at a time and refreshes every Bot projection of the host afterwards. */
function useBotAction(serverId: string, homeId?: string | null) {
  const cache = useQueryClient(), L = useL();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = async (operation: () => Promise<unknown>): Promise<boolean> => {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    try {
      await operation();
      return true;
    } catch (error) {
      Alert.alert(L("操作できませんでした", "Could not complete"), failureText(error, L));
      return false;
    } finally {
      if (homeId) void cache.invalidateQueries({ queryKey: ["snapshot", serverId, homeId] });
      void cache.invalidateQueries({ queryKey: ["conversations", serverId] });
      await cache.invalidateQueries({ queryKey: ["bots", serverId] });
      lock.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
}

function Button({ label, onPress, disabled = false, danger = false, solid = false }: {
  label: string; onPress: () => void; disabled?: boolean; danger?: boolean; solid?: boolean;
}) {
  const { theme: { colors, radius } } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [styles.button, { borderRadius: radius.sm, opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      borderColor: solid ? colors.accent.solid : colors.border.default, backgroundColor: solid ? colors.accent.solid : "transparent" }]}>
    <Text style={{ fontWeight: "600", fontSize: 14, color: solid ? colors.fg.onAccent : danger ? colors.status.danger : colors.fg.primary }}>{label}</Text>
  </Pressable>;
}

function Section({ title }: { title: string }) {
  const { theme: { colors } } = useTheme();
  return <Text accessibilityRole="header" style={[styles.section, { color: colors.fg.secondary }]}>{title}</Text>;
}

function Line({ title, sub, onPress }: { title: string; sub?: string; onPress?: () => void }) {
  const { theme: { colors } } = useTheme();
  return <Pressable accessibilityRole={onPress ? "button" : undefined} disabled={!onPress} onPress={onPress} style={[styles.line, { borderBottomColor: colors.border.subtle }]}>
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <Text numberOfLines={2} style={{ color: colors.fg.primary, fontSize: 15 }}>{title}</Text>
      {sub ? <Text numberOfLines={3} style={{ color: colors.fg.secondary, fontSize: 12 }}>{sub}</Text> : null}
    </View>
    {onPress ? <ChevronRight size={16} color={colors.fg.muted} /> : null}
  </Pressable>;
}

const ASK_LINE_HEIGHT = 22;

/** Three lines until opened, so what follows stays on screen. Clips by height, so Markdown is never cut mid-syntax. */
function FoldedText({ lineHeight, children }: { lineHeight: number; children: React.ReactNode }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const { fontScale, height } = useWindowDimensions();
  const [expanded, setExpanded] = useState(false);
  const [natural, setNatural] = useState(0);
  const clamped = lineHeight * fontScale * 3;
  return <View>
    <ScrollView style={{ flexGrow: 0, maxHeight: expanded ? height * 0.3 : clamped }} scrollEnabled={expanded} nestedScrollEnabled
      keyboardShouldPersistTaps="handled" onContentSizeChange={(_width, size) => setNatural(size)}>
      {children}
    </ScrollView>
    {natural > clamped + 1 ? <Pressable accessibilityRole="button" accessibilityState={{ expanded }} hitSlop={{ top: 6, bottom: 6 }}
      onPress={() => setExpanded(value => !value)} style={styles.more}>
      <Text style={{ color: colors.accent.text, fontSize: 13, fontWeight: "600" }}>{expanded ? L("閉じる", "Show less") : L("続きを読む", "Read more")}</Text>
    </Pressable> : null}
  </View>;
}

/** `onCollapse` makes the compact card used above the composer. */
function AskCard({ host, ask, homeId, title, onCollapse }: {
  host: HostConnection; ask: BotAskItem; homeId?: string | null; title: string; onCollapse?: () => void;
}) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId, homeId);
  const [answer, setAnswer] = useState("");
  const submit = (value: string) => void run(() => host.client!.answerBotAsk(ask.botId, ask.id, value));
  const heading = <Text numberOfLines={1} style={[styles.caption, { flexShrink: 1, color: colors.status.attention }]}>{title}</Text>;
  return <View style={[styles.card, styles.ask, { backgroundColor: colors.bg.raised, borderColor: colors.border.default }]}>
    <View style={styles.askHeader}>
      {onCollapse ? <Pressable accessibilityRole="button" accessibilityLabel={L("質問をたたむ", "Collapse question")} onPress={onCollapse} style={styles.askToggle}>
        {heading}<ChevronDown size={16} color={colors.fg.secondary} />
      </Pressable> : <View style={styles.askToggle}>{heading}</View>}
      <Pressable accessibilityRole="button" accessibilityLabel={L("回答しない", "Close without answering")} disabled={busy || !host.client}
        onPress={() => void run(() => host.client!.dismissBotAsk(ask.botId, ask.id))} style={styles.target}>
        <X size={18} color={colors.fg.secondary} />
      </Pressable>
    </View>
    {onCollapse ? <FoldedText lineHeight={ASK_LINE_HEIGHT}><Text style={[styles.askText, { color: colors.fg.primary }]}>{ask.text}</Text></FoldedText> : <Text style={[styles.askText, { color: colors.fg.primary }]}>{ask.text}</Text>}
    {ask.scope === "rule_candidate" ? <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{L("今後のルール候補です", "May become a standing rule")}</Text> : null}
    {ask.options.length ? <View style={[styles.wrap, { paddingRight: 14 }]}>
      {ask.options.map((option, index) => <Pressable key={index} accessibilityRole="button" disabled={busy || !host.client}
        onPress={() => submit(option)} style={({ pressed }) => [styles.choice, { backgroundColor: colors.accent.soft, opacity: busy || pressed ? 0.55 : 1 }]}>
        <Text style={{ color: colors.accent.text, fontWeight: "600" }}>{option}</Text>
      </Pressable>)}
    </View> : <View style={[styles.row, { paddingRight: 14 }]}>
      <TextInput accessibilityLabel={L("回答", "Answer")} placeholder={L("回答を入力", "Type an answer")} placeholderTextColor={colors.fg.muted}
        value={answer} onChangeText={setAnswer} style={[styles.input, { flex: 1, borderRadius: 12, color: colors.fg.primary, borderColor: colors.border.default }]} />
      <Button label={L("回答", "Answer")} disabled={busy || !host.client || !answer.trim()} onPress={() => submit(answer.trim())} />
    </View>}
  </View>;
}

function NeedsGroup({ host, items, onOpen }: { host: HostConnection; items: BotNeedsYouItem[]; onOpen: Open }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const list = useQuery({
    queryKey: [...botKey(host), "list"],
    enabled: !!host.client && items.some(item => item.kind === "bot_ask" || (item.kind === "uncertain" && !item.threadId)),
    queryFn: ({ signal }) => host.client!.listBots(signal)
  });
  return <>
    <Text style={[styles.caption, { color: colors.fg.secondary }]}>{host.profile.displayName}</Text>
    {items.map(item => {
      const key = item.kind + ":" + item.botId + ":" + item.id;
      const homeId = list.data?.bots.find(bot => bot.id === item.botId)?.homeConversationId;
      if (item.kind === "bot_ask") return <AskCard key={key} host={host} ask={item} homeId={homeId} title={"Bot asks · " + item.botName} />;
      const threadId = item.threadId ?? homeId;
      return <View key={key} style={[styles.card, { borderColor: colors.border.default, backgroundColor: colors.bg.canvas }]}>
        <Text style={[styles.caption, { color: colors.status.attention }]}>{BOT_NEEDS_YOU_LABELS[item.kind]} · {item.botName}</Text>
        <Text style={{ color: colors.fg.primary }}>{botNeedsYouText(item)}</Text>
        {threadId ? <Button label={L("スレッドを開く", "Open thread")} onPress={() => onOpen({
          serverId: host.profile.serverId, conversationId: threadId, focus: item.kind === "uncertain" ? undefined : "interaction"
        })} /> : null}
      </View>;
    })}
  </>;
}

function MemoryUndo({ host, detail, onClose }: { host: HostConnection; detail: BotDetail; onClose?: () => void }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId, detail.bot.homeConversationId);
  if (!detail.memoryUndo?.canUndo) return null;
  return <View style={[styles.undo, { backgroundColor: colors.bg.subtle }]}>
    <Text numberOfLines={1} style={{ flex: 1, color: colors.fg.primary, fontSize: 13 }}>{L("記憶を更新しました", "Memory updated")}</Text>
    <Pressable accessibilityRole="button" disabled={busy || !host.client} onPress={() => void run(() => host.client!.undoBotMemory(detail.bot.id))} style={styles.undoAction}>
      <Text style={{ color: colors.accent.text, fontWeight: "600" }}>{L("戻す", "Undo")}</Text>
    </Pressable>
    {onClose ? <Pressable accessibilityRole="button" accessibilityLabel={L("閉じる", "Close")} onPress={onClose} style={styles.target}>
      <X size={16} color={colors.fg.secondary} />
    </Pressable> : null}
  </View>;
}

/** Notices still open, oldest first: what Nexus raised, and reports from before Bots replied in chat.
 * Closing one also closes its topic for a week. */
function NoticeList({ host, notices }: { host: HostConnection; notices: NonNullable<BotDetail["notices"]> }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const { locale } = useI18n();
  const { height } = useWindowDimensions();
  const keyboardVisible = useKeyboardVisible();
  const { busy, run } = useBotAction(host.profile.serverId);
  return <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled"
    style={[styles.notices, { maxHeight: height * (keyboardVisible ? 0.12 : 0.25), backgroundColor: colors.bg.raised, borderColor: colors.border.default }]}>
    {notices.map((notice, index) => <View key={notice.id}
      style={[styles.notice, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }]}>
      <View style={styles.noticeBody}>
        <Text style={{ fontSize: 12, color: colors.fg.muted }}>{botListTime(notice.createdAt)}</Text>
        <MarkdownContent text={botNoticeText(notice, locale === "ja")} allowHtmlPreview={false} />
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={L("この話題を閉じる", "Close this topic")} disabled={busy || !host.client}
        onPress={() => void run(() => host.client!.dismissBotAsk(notice.botId, notice.id))} style={styles.target}>
        <X size={18} color={colors.fg.secondary} />
      </Pressable>
    </View>)}
  </ScrollView>;
}

/** Above the composer: the next question, or the open notices. Writing a message sets them aside. */
function ComposerNotices({ host, asks, detail, homeId, timeline }: {
  host: HostConnection; asks: BotAskItem[]; detail?: BotDetail; homeId: string; timeline: readonly TimelineEntry[];
}) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const keyboardVisible = useKeyboardVisible();
  const [toggled, setToggled] = useState<{ askId: string; open: boolean; at: number } | null>(null);
  // The loaded window can move to older history, so the latest input seen is kept.
  const [personInputAt, setPersonInputAt] = useState(0);
  const latest = lastPersonInputAt(timeline);
  if (latest > personInputAt) setPersonInputAt(latest);
  const ask = nextAsk(asks, personInputAt);
  // A question takes the space first; notices wait behind it.
  const notices = ask ? [] : detail?.notices?.filter(item => !isSetAside(item.createdAt, personInputAt)) ?? [];
  if (!ask && !notices.length) return null;
  const chosen = ask && toggled?.askId === ask.id && toggled.at === personInputAt ? toggled.open : undefined;
  // While typing, options would leave no room for the chat. An ask without options needs the keyboard itself.
  const open = ask && (chosen ?? !isSetAside(ask.createdAt, personInputAt)) && !(keyboardVisible && ask.options.length);
  const toggle = (value: boolean) => {
    if (value) Keyboard.dismiss();
    setToggled({ askId: ask!.id, open: value, at: personInputAt });
  };
  const title = L(`質問 ${asks.length}件`, asks.length === 1 ? "1 question" : `${asks.length} questions`);
  return <View style={styles.inline}>
    {ask ? open ? <AskCard key={ask.id} host={host} ask={ask} homeId={homeId} title={title} onCollapse={() => toggle(false)} />
      : <Pressable accessibilityRole="button" accessibilityState={{ expanded: false }} accessibilityLabel={title + ": " + ask.text} onPress={() => toggle(true)}
          style={[styles.askLine, { backgroundColor: colors.bg.raised, borderColor: colors.border.default }]}>
          <Text style={[styles.caption, { color: colors.status.attention }]}>{title}</Text>
          <Text numberOfLines={1} style={{ flex: 1, color: colors.fg.primary, fontSize: 13 }}>{ask.text.trim().split("\n")[0]}</Text>
          <ChevronUp size={16} color={colors.fg.secondary} />
        </Pressable> : null}
    {notices.length ? <NoticeList host={host} notices={notices} /> : null}
  </View>;
}

function WorkSegment({ host, detail, onOpen }: { host: HostConnection; detail: BotDetail; onOpen: Open }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const active = useScreenActive();
  const [expanded, setExpanded] = useState(true);
  const [automationSheet, setAutomationSheet] = useState<{ kind: "create" } | { kind: "edit"; id: string } | null>(null);
  const { locale } = useI18n();
  const automations = detail.automations ?? [];
  const hasSchedule = automations.some(item => item.trigger.kind === "schedule");
  // Older Hosts omit `cronEnabled`; read it from Activity once, without polling.
  const activity = useQuery({
    queryKey: ["system-activity", host.profile.serverId, host.profile.deviceId],
    enabled: Boolean(host.client && active && hasSchedule && detail.cronEnabled === undefined),
    queryFn: ({ signal }) => host.client!.getSystemActivity(signal),
    refetchOnWindowFocus: false
  });
  const cronEnabled = detail.cronEnabled ?? activity.data?.cronEnabled;
  // Under the Bots key, so every Bot action refreshes it at once.
  const work = useQuery({
    queryKey: [...botKey(host), "work-threads", detail.bot.id],
    enabled: Boolean(host.client && active),
    queryFn: ({ signal }) => host.client!.listBotWorkThreads(detail.bot.id, signal),
    refetchInterval: query => active && query.state.data !== null ? BOT_WORK_THREADS_POLL_MS : false
  });
  const legacy = work.data === null;
  const conversations = useQuery({
    queryKey: ["conversations", host.profile.serverId, host.profile.deviceId, "bot-work"],
    enabled: Boolean(host.client && active && legacy),
    queryFn: () => host.client!.listConversations({ botFilter: "bots", limit: 100 }),
    refetchInterval: active && legacy ? BOT_WORK_FALLBACK_POLL_MS : false
  });
  // States stay unconfirmed until one of the two sources has answered.
  const rows = work.data?.threads ?? assignedWorkRows(detail.workThreads, conversations.data?.conversations ?? []);
  const states: Record<BotWorkRow["state"], string> = {
    attention: L("要対応", "Needs attention"), running: L("実行中", "Running"), failed: L("失敗", "Failed"), done: L("完了", "Finished"), unknown: L("状態未確認", "Unconfirmed")
  };
  const line = (row: BotWorkRow) => <Line key={row.conversationId} title={row.title ?? L("無題", "Untitled")}
    sub={[states[row.state], row.projectName, workTime(row.updatedAt, locale === "ja")].filter(Boolean).join(" · ")}
    onPress={() => onOpen({ serverId: host.profile.serverId, conversationId: row.conversationId })} />;
  return <>
    <ScrollView>
      <View style={[styles.line, { borderBottomColor: colors.border.subtle }]}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
          style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ flex: 1, fontWeight: "600", color: colors.fg.primary }}>
            {L(`Automation（${automations.length}件）`, `Automations (${automations.length})`)}
          </Text>
          {expanded ? <ChevronDown size={18} color={colors.fg.secondary} /> : <ChevronRight size={18} color={colors.fg.secondary} />}
        </Pressable>
        {host.client ? <Pressable accessibilityRole="button" accessibilityLabel={L("Automationを追加", "New automation")}
          onPress={() => setAutomationSheet({ kind: "create" })} style={{ paddingLeft: 12, paddingVertical: 4 }}>
          <Plus size={18} color={colors.accent.text} />
        </Pressable> : null}
      </View>
      {hasSchedule && cronEnabled === false ?
        <Text style={{ color: colors.status.attention, paddingVertical: 8 }}>
          {L("このホストでは定期実行がオフです。予定の時刻に実行されません。", "Automatic scheduling is off on this host. Scheduled automations will not run.")}
        </Text> : null}
      {expanded ? automations.map(item => {
        const liveness = automationStatus(item, !!detail.bot.pausedAt, locale === "ja");
        const tone = liveness.tone === "error" ? colors.status.danger : liveness.tone === "paused" ? colors.status.attention : colors.fg.secondary;
        const timing = item.trigger.kind === "schedule" ? scheduleLabel(item.trigger.schedule) : `Event · ${item.trigger.event}`;
        const editable = item.trigger.kind === "schedule" && Boolean(host.client);
        return <Pressable key={item.id} disabled={!editable} accessibilityRole={editable ? "button" : undefined}
          onPress={() => { if (editable) setAutomationSheet({ kind: "edit", id: item.id }); }}
          style={{ paddingHorizontal: 16, paddingVertical: 10, gap: 4, flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1, gap: 3 }}>
            <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{item.name}</Text>
            <Text style={{ color: tone, fontSize: 13 }}>{timing} · {liveness.text}</Text>
          </View>
          {editable ? <ChevronRight size={16} color={colors.fg.muted} /> : null}
        </Pressable>;
      }) : null}
      {expanded && !automations.length ? <Text style={[styles.empty, { color: colors.fg.muted }]}>{L("Automationはありません", "No automations")}</Text> : null}
      <Section title={L("担当スレッド", "Assigned threads")} />
      {rows.map(line)}
      {!rows.length ? <Text style={[styles.empty, { color: colors.fg.muted }]}>{L("担当スレッドはありません", "No assigned threads")}</Text> : null}
    </ScrollView>
    {automationSheet && host.client ? <ScheduledTasksSheet
      client={host.client}
      serverId={host.profile.serverId}
      deviceId={host.profile.deviceId}
      bot={{ id: detail.bot.id, name: detail.bot.name }}
      startCreate={automationSheet.kind === "create"}
      initialJobId={automationSheet.kind === "edit" ? automationSheet.id : undefined}
      onClose={() => setAutomationSheet(null)}
    /> : null}
  </>;
}

type FileField = "agentsMd" | "memoryMd";

function FileSheet({ host, detail, field, onClose }: { host: HostConnection; detail: BotDetail; field: FileField; onClose: () => void }) {
  const { theme: { colors, radius } } = useTheme();
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId);
  // The text and revision being edited stay fixed while polling refreshes the detail.
  const [base] = useState(() => ({ text: detail[field] ?? "", revision: detail.bot.revision }));
  const [value, setValue] = useState(base.text);
  const save = () => void run(async () => {
    const latest = await host.client!.getBot(detail.bot.id);
    if ((latest[field] ?? "") !== base.text) throw new NexusApiError("conflict", "Bot file changed", 409, "bot_revision_conflict");
    await host.client!.updateBot(detail.bot.id, { expectedRevision: latest.bot.revision, ...(field === "agentsMd" ? { agentsMd: value } : { memoryMd: value }) });
  }).then(saved => { if (saved) onClose(); });
  return <BottomSheetModal visible tall title={field === "agentsMd" ? "AGENTS.md" : "MEMORY.md"} onClose={onClose}
    footer={<Button solid label={L("保存", "Save")} disabled={busy || !host.client || value === base.text} onPress={save} />}>
    <TextInput multiline autoCapitalize="none" autoCorrect={false} value={value} onChangeText={setValue} accessibilityLabel={field === "agentsMd" ? "AGENTS.md" : "MEMORY.md"}
      style={[styles.editor, { color: colors.fg.primary, borderColor: colors.border.default, borderRadius: radius.sm }]} />
  </BottomSheetModal>;
}

function ProjectsSheet({ host, detail, onClose }: { host: HostConnection; detail: BotDetail; onClose: () => void }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId);
  const projects = useQuery({ queryKey: ["projects", host.profile.serverId, host.profile.deviceId], enabled: Boolean(host.client), queryFn: ({ signal }) => host.client!.listProjects(signal) });
  const [selected, setSelected] = useState<string[] | null>(detail.bot.projectIds);
  const option = (label: string, checked: boolean, onPress: () => void, key?: string) => <Pressable key={key} accessibilityRole="checkbox" accessibilityState={{ checked }} onPress={onPress} style={styles.option}>
    <Text numberOfLines={1} style={{ flex: 1, color: colors.fg.primary }}>{label}</Text>
    {checked ? <Check size={18} color={colors.accent.text} /> : null}
  </Pressable>;
  return <BottomSheetModal visible tall title={L("対象プロジェクト", "Target Projects")} onClose={onClose}
    footer={<Button solid label={L("保存", "Save")} disabled={busy || !host.client}
      onPress={() => void run(() => host.client!.updateBot(detail.bot.id, { expectedRevision: detail.bot.revision, projectIds: selected })).then(saved => { if (saved) onClose(); })} />}>
    {option(L("すべてのプロジェクト", "All Projects"), selected === null, () => setSelected(selected === null ? [] : null))}
    {(projects.data?.projects ?? []).map(project => option(project.name, selected?.includes(project.id) === true,
      () => setSelected(current => current?.includes(project.id) ? current.filter(id => id !== project.id) : [...current ?? [], project.id]), project.id))}
    {projects.isError ? <Button label={L("再試行", "Retry")} onPress={() => void projects.refetch()} /> : null}
  </BottomSheetModal>;
}

function LimitSheet({ host, detail, onClose }: { host: HostConnection; detail: BotDetail; onClose: () => void }) {
  const { theme: { colors, radius } } = useTheme();
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId);
  const [value, setValue] = useState(String(detail.bot.dailyWakeLimit));
  const limit = /^\d{1,4}$/.test(value) && Number(value) <= 1000 ? Number(value) : null;
  return <BottomSheetModal visible title={L("1日の起動上限", "Daily wake limit")} onClose={onClose}
    footer={<Button solid label={L("保存", "Save")} disabled={busy || !host.client || limit === null}
      onPress={() => void run(() => host.client!.updateBot(detail.bot.id, { expectedRevision: detail.bot.revision, dailyWakeLimit: limit! })).then(saved => { if (saved) onClose(); })} />}>
    <TextInput keyboardType="number-pad" value={value} onChangeText={setValue} accessibilityLabel={L("1日の起動上限", "Daily wake limit")}
      style={[styles.input, { color: colors.fg.primary, borderColor: colors.border.default, borderRadius: radius.sm }]} />
    <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>0–1000</Text>
  </BottomSheetModal>;
}

function HomeToolProfileSheet({ host, detail, onClose }: { host: HostConnection; detail: BotDetail; onClose: () => void }) {
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const japanese = locale === "ja";
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId);
  const current = botHomeToolProfilePreset(detail.bot);
  const [selected, setSelected] = useState<BotHomeToolProfilePreset>(current);
  const capabilities = detail.homeToolCapabilities;
  const order: BotHomeToolBackend[] = ["claude", "codex", "antigravity", "opencode"];
  const option = (preset: BotHomeToolProfilePreset, title: string, sub: string) => (
    <Pressable key={preset} accessibilityRole="radio" accessibilityState={{ selected: selected === preset }} onPress={() => setSelected(preset)} style={styles.option}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>{title}</Text>
        <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{sub}</Text>
      </View>
      {selected === preset ? <Check size={18} color={colors.accent.text} /> : null}
    </Pressable>
  );
  return <BottomSheetModal visible tall title={L("Home ツールプロファイル", "Home tool profile")} onClose={onClose}
    footer={<Button solid label={L("保存", "Save")} disabled={busy || !host.client || selected === current}
      onPress={() => void run(() => host.client!.updateBot(detail.bot.id, { expectedRevision: detail.bot.revision, homeToolProfile: { profile: selected } })).then(saved => { if (saved) onClose(); })} />}>
    {option("standard", L("Standard（標準）", "Standard"), L("Host の MCP・Skill をそのまま継承します。", "Inherit full Host MCP servers and Skills on Home."))}
    {option("orchestrator", L("Orchestrator（軽量 Home）", "Orchestrator"), L("Bot Home のツールを絞ります（Work Thread には継承しません）。", "Lightweight Bot Home profile (Work Threads keep full tools)."))}
    <Text style={{ color: colors.fg.secondary, fontSize: 12, marginTop: 10 }}>
      {L(
        "Bot Home にのみ適用され、Work Thread には継承されません。変更は次回新規セッションまたは Reset Home から反映されます（Claude の MCP 設定は次回ターンから）。",
        "Applies to Bot Home only (Work Threads keep full tools). Takes effect on the next new session or after Reset Home (Claude applies MCP config on the next turn)."
      )}
    </Text>
    {capabilities ? <View style={{ marginTop: 12, gap: 8 }}>
      <Text style={{ color: colors.fg.secondary, fontSize: 12, fontWeight: "600" }}>{L("バックエンド別対応状況", "Backend capabilities")}</Text>
      {order.map(kind => {
        const cap = capabilities.backends[kind];
        if (!cap) return null;
        const active = capabilities.homeBackend === kind;
        return <View key={kind} style={{ gap: 2 }}>
          <Text style={{ color: colors.fg.primary, fontSize: 12, fontWeight: active ? "700" : "600" }}>
            {kind}{active ? " (Home)" : ""} · MCP: {botHomeToolControlLabel(cap.mcpControl, japanese)} · Skills: {botHomeToolControlLabel(cap.skillControl, japanese)}
          </Text>
          <Text style={{ color: colors.fg.secondary, fontSize: 11 }}>{cap.note}</Text>
        </View>;
      })}
    </View> : null}
  </BottomSheetModal>;
}

function SetupSegment({ host, detail, onDeleted }: { host: HostConnection; detail: BotDetail; onDeleted: () => void }) {
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId);
  const { theme: { colors, radius } } = useTheme();
  const [name, setName] = useState<string | null>(null);
  const [sheet, setSheet] = useState<FileField | "projects" | "limit" | "toolProfile" | null>(null);
  const bot = detail.bot, client = host.client, disabled = busy || !client;
  const toolPreset = botHomeToolProfilePreset(bot);
  const confirm = (title: string, message: string, label: string, action: () => void) => Alert.alert(title, message, [
    { text: L("キャンセル", "Cancel"), style: "cancel" }, { text: label, style: "destructive", onPress: action }
  ]);
  const partial = (failed: number) => {
    if (failed) Alert.alert(L("一部を完了できませんでした", "Partly completed"), L(`${failed}件を停止・整理できませんでした。もう一度実行してください。`, `${failed} items could not be stopped or archived. Run it again.`));
  };
  return <ScrollView keyboardShouldPersistTaps="handled">
    <Section title={L("Botの名前", "Bot name")} />
    <View style={[styles.row, styles.body]}>
      <TextInput accessibilityLabel={L("Botの名前", "Bot name")} maxLength={80} editable={!disabled}
        value={name ?? bot.name} onChangeText={setName}
        style={[styles.input, { flex: 1, color: colors.fg.primary, borderColor: colors.border.default, borderRadius: radius.sm }]} />
      <Button solid label={L("保存", "Save")} disabled={disabled || !name?.trim() || name.trim() === bot.name}
        onPress={() => void run(() => client!.updateBot(bot.id, { expectedRevision: bot.revision, name: name!.trim() }))
          .then(saved => { if (saved) setName(null); })} />
    </View>
    <Section title={L("指示と記憶", "Instructions and memory")} />
    <Line title="AGENTS.md" sub={detail.agentsMd?.trim().split("\n")[0] || L("未設定", "Empty")} onPress={() => setSheet("agentsMd")} />
    <Line title="MEMORY.md" sub={detail.memoryMd?.trim().split("\n")[0] || L("未設定", "Empty")} onPress={() => setSheet("memoryMd")} />
    <View style={{ paddingHorizontal: 16 }}><MemoryUndo host={host} detail={detail} /></View>
    <Section title={L("動作", "Behavior")} />
    <Line title={L("対象プロジェクト", "Target Projects")} sub={bot.projectIds === null ? L("すべて", "All") : L(`${bot.projectIds.length}件`, `${bot.projectIds.length} selected`)} onPress={() => setSheet("projects")} />
    <Line title={L("1日の起動上限", "Daily wake limit")} sub={String(bot.dailyWakeLimit)} onPress={() => setSheet("limit")} />
    <Line title={L("Home ツールプロファイル", "Home tool profile")} sub={toolPreset === "orchestrator" ? L("Orchestrator（軽量 Home）", "Orchestrator") : L("Standard（標準）", "Standard")} onPress={() => setSheet("toolProfile")} />
    <View style={styles.body}>
      <Button danger label="Stop All" disabled={disabled} onPress={() => confirm("Stop All", L("Botを一時停止し、実行中の作業を中断します。", "Pause the Bot and interrupt its running work."), "Stop All",
        () => void run(async () => partial((await client!.stopAllBot(bot.id)).failed.length)))} />
      <Button danger label="Reset Home" disabled={disabled} onPress={() => confirm("Reset Home", L("会話の文脈を新しくします。履歴・ファイル・チェック・スレッドは残ります。", "Start with fresh context. Chat history, files, checks and threads remain."), "Reset",
        () => void run(() => client!.resetBotHome(bot.id)))} />
      {!bot.isLeader ? <Button danger label={L("Botを削除", "Delete Bot")} disabled={disabled} onPress={() => confirm(L("Botを削除", "Delete Bot"), L("作業を停止してBotを削除します。スレッドはアーカイブされ、履歴は残ります。元に戻せません。", "Stop its work and delete this Bot. Threads are archived and history is kept. This cannot be undone."), L("削除", "Delete"),
        () => void run(async () => {
          const result = await client!.deleteBot(bot.id);
          partial(result.failed.length + result.archiveFailed.length);
          onDeleted();
        }))} /> : null}
    </View>
    {sheet === "agentsMd" || sheet === "memoryMd" ? <FileSheet key={sheet} host={host} detail={detail} field={sheet} onClose={() => setSheet(null)} /> : null}
    {sheet === "projects" ? <ProjectsSheet host={host} detail={detail} onClose={() => setSheet(null)} /> : null}
    {sheet === "limit" ? <LimitSheet host={host} detail={detail} onClose={() => setSheet(null)} /> : null}
    {sheet === "toolProfile" ? <HomeToolProfileSheet host={host} detail={detail} onClose={() => setSheet(null)} /> : null}
  </ScrollView>;
}

type SheetState = { view: "detail"; botId: string } | { view: "needs" };

function BotHomeHeader({ bot, status, hostName, approval, onBack, onDetails }: {
  bot: BotSummary; status: string; hostName?: string; approval: boolean; onBack: () => void; onDetails: () => void;
}) {
  const { theme: { colors } } = useTheme();
  return <View style={[styles.homeHeader, { backgroundColor: colors.bg.chrome }]}>
    <Pressable accessibilityRole="button" accessibilityLabel="Back to Bots list" onPress={onBack} style={styles.target}>
      <ArrowLeft size={22} color={colors.fg.primary} strokeWidth={1.75} />
    </Pressable>
    <View style={{ flex: 1, minWidth: 0 }}>
      <View style={styles.row}>
        <Text accessibilityRole="header" numberOfLines={1} ellipsizeMode="tail" maxFontSizeMultiplier={1.35}
          style={{ flexShrink: 1, fontSize: 16, fontWeight: "600", color: colors.fg.primary }}>{bot.name}</Text>
        {bot.muted ? <BellOff size={14} color={colors.fg.secondary} accessibilityLabel="Muted" /> : null}
      </View>
      <View style={styles.row}>
        {status === "Running" ? <View style={[styles.dot, { backgroundColor: colors.status.running }]} /> : null}
        <Text numberOfLines={1} maxFontSizeMultiplier={1.25} style={{ flex: 1, fontSize: 12, color: colors.fg.secondary }}>
          {status}{hostName ? " · " + hostName : ""}
        </Text>
      </View>
    </View>
    <Pressable accessibilityRole="button" accessibilityLabel={approval ? "Bot details, approval pending" : "Bot details"}
      onPress={onDetails} style={styles.target}>
      <MoreHorizontal size={22} color={colors.fg.primary} />
      {approval ? <View style={[styles.approvalDot, { backgroundColor: colors.status.attention }]} /> : null}
    </Pressable>
  </View>;
}

function BotDetailView({
  host,
  baseBot,
  active,
  onClose,
  onOpen,
  onDeleted
}: {
  host: HostConnection;
  baseBot: BotSummary;
  active: boolean;
  onClose: () => void;
  onOpen: Open;
  onDeleted: (deletedId: string) => void;
}) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const [segment, setSegment] = useState<Segment>("work");
  const { busy, run } = useBotAction(host.profile.serverId);
  const detailQuery = useQuery({
    queryKey: [...botKey(host), "detail", baseBot.id],
    enabled: Boolean(host.client && active),
    queryFn: ({ signal }) => host.client!.getBot(baseBot.id, signal),
    refetchInterval: active ? BOT_OPEN_DETAIL_POLL_MS : false
  });
  const detail = detailQuery.data?.bot.id === baseBot.id ? detailQuery.data : undefined;
  const bot = currentBotSummary(baseBot, detail);
  const paused = !!bot.pausedAt;
  const ToggleIcon = paused ? Play : Pause;
  const setPreferences = (preferences: BotPreferences) => run(() => host.client!.setBotPreferences(bot.id, preferences));
  return <>
    <View style={[styles.sheetHeader, { borderBottomColor: colors.border.subtle }]}>
      <View style={styles.headerActions}>
        {/* An older Host reports neither setting. */}
        {bot.pinned !== undefined ? <>
          <Pressable accessibilityRole="button" accessibilityLabel={bot.pinned ? L("ピン留めを外す", "Unpin Bot") : L("ピン留め", "Pin Bot")}
            disabled={busy || !host.client} onPress={() => void setPreferences({ pinned: !bot.pinned })} style={styles.target}>
            {bot.pinned ? <PinOff size={18} color={colors.fg.primary} /> : <Pin size={18} color={colors.fg.primary} />}
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={bot.muted ? L("ミュートを解除", "Unmute Bot") : L("ミュート", "Mute Bot")}
            disabled={busy || !host.client} onPress={() => void setPreferences({ muted: !bot.muted })} style={styles.target}>
            {bot.muted ? <Bell size={18} color={colors.fg.primary} /> : <BellOff size={18} color={colors.fg.primary} />}
          </Pressable>
        </> : null}
        <Pressable accessibilityRole="button" disabled={busy || !host.client}
          onPress={() => void run(() => paused ? host.client!.resumeBot(bot.id) : host.client!.pauseBot(bot.id))}
          style={[styles.target, { opacity: busy ? 0.5 : 1 }]}>
          <View style={[styles.pill, { backgroundColor: colors.bg.subtle }]}>
            <ToggleIcon size={14} color={colors.fg.primary} />
            <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>{paused ? L("再開", "Resume") : L("一時停止", "Pause")}</Text>
          </View>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={L("閉じる", "Close")} style={styles.target} onPress={onClose}>
          <X size={20} color={colors.fg.secondary} />
        </Pressable>
      </View>
    </View>
    <View style={[styles.row, { paddingHorizontal: 20, paddingVertical: 12, gap: 14 }]}>
      <View style={[styles.avatar, { backgroundColor: colors.accent.soft }]}>
        <Bot size={26} color={colors.accent.text} />
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        <Text accessibilityRole="header" numberOfLines={1} style={{ fontSize: 20, fontWeight: "600", color: colors.fg.primary }}>{bot.name}</Text>
        <View style={styles.row}>
          <StatusDot bot={bot} />
          <Text numberOfLines={1} style={{ flex: 1, color: colors.fg.secondary }}>{statusLabel(bot, L)} · {host.profile.displayName}</Text>
        </View>
      </View>
    </View>
    <View style={[styles.segments, { backgroundColor: colors.bg.subtle }]}>
      {(["work", "setup"] as const).map(id => (
        <Pressable key={id} accessibilityRole="tab" accessibilityState={{ selected: segment === id }}
          onPress={() => setSegment(id)} style={[styles.segment, segment === id && { backgroundColor: colors.bg.canvas }]}>
          <Text style={{ fontWeight: "600", color: segment === id ? colors.fg.primary : colors.fg.secondary }}>
            {id === "work" ? "Threads" : "Setup"}
          </Text>
        </Pressable>
      ))}
    </View>
    {detailQuery.isError ? <View style={styles.body}><Button label={L("最新の状態を取得できません · 再試行", "Unable to refresh · Retry")} onPress={() => void detailQuery.refetch()} /></View> : null}
    {detail ? segment === "work" ? <WorkSegment host={host} detail={detail} onOpen={onOpen} />
      : <SetupSegment host={host} detail={detail} onDeleted={() => onDeleted(bot.id)} />
      : !detailQuery.isError ? <ActivityIndicator style={styles.body} color={colors.accent.text} /> : null}
  </>;
}

function BotSheet({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  const { theme: { colors, radius } } = useTheme();
  const insets = useSafeAreaInsets();
  const L = useL();
  return <Modal visible transparent animationType="slide" statusBarTranslucent onRequestClose={onClose}>
    <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: colors.bg.scrim, paddingTop: insets.top }}>
      <Pressable accessibilityLabel={L("閉じる", "Close")} style={StyleSheet.absoluteFill} onPress={onClose} />
      <View accessibilityViewIsModal style={{
        height: "84%", paddingBottom: Math.max(12, insets.bottom), borderTopLeftRadius: radius.sheet,
        borderTopRightRadius: radius.sheet, backgroundColor: colors.bg.raised
      }}>
        <View style={styles.grabberWrap}>
          <View style={[styles.grabber, { backgroundColor: colors.border.default }]} />
        </View>
        {children}
      </View>
    </View>
  </Modal>;
}

function statusLabel(bot: BotSummary, L: Localize) {
  return bot.pausedAt ? L("一時停止中", "Paused") : bot.status === "provisioning" ? L("準備中", "Preparing") : L("オンライン", "Online");
}

function StatusDot({ bot }: { bot: BotSummary }) {
  const { theme: { colors } } = useTheme();
  const color = bot.pausedAt ? colors.status.attention : bot.running ? colors.status.running : colors.fg.muted;
  return <View style={[styles.dot, { backgroundColor: color }]} />;
}

const BOT_VIEW_KEY = "bots.lastView.v1";

function BotConversation({ row, onPress }: { row: BotListRow; onPress: () => void }) {
  const { theme: { colors } } = useTheme();
  const { bot, asks, unread, paused, pinned, muted, tag, preview, at } = row;
  const L = useL();
  const count = asks || unread;
  // A muted or paused Bot shows its state without calling for attention.
  const quiet = paused || muted;
  const badgeColor = paused ? "transparent" : muted ? colors.bg.subtle : asks ? colors.status.attention : colors.accent.solid;
  return <Pressable accessibilityRole="button" onPress={onPress}
    style={({ pressed }) => [styles.conversation, { backgroundColor: pressed ? colors.bg.pressed : colors.bg.canvas }]}>
    <View style={[styles.avatar, { backgroundColor: colors.bg.subtle, opacity: muted ? 0.5 : 1 }]}>
      {bot.icon ? <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 22 }}>{bot.icon}</Text>
        : <Bot size={24} color={colors.fg.primary} />}
      {bot.running && <View accessible accessibilityLabel="Running" style={[styles.running, { backgroundColor: colors.status.running, borderColor: colors.bg.canvas }]} />}
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
      <View style={styles.row}>
        <View style={[styles.row, { flex: 1, minWidth: 0, gap: 5 }]}>
          {pinned ? <Pin size={13} color={colors.fg.muted} accessibilityLabel={L("ピン留め中", "Pinned")} /> : null}
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 16, color: muted ? colors.fg.muted : colors.fg.primary, fontWeight: count && !quiet ? "700" : "600" }}>{bot.name}</Text>
          {muted ? <BellOff size={13} color={colors.fg.muted} accessibilityLabel={L("ミュート中", "Muted")} /> : null}
        </View>
        <Text style={{ fontSize: 12, color: colors.fg.muted }}>{botListTime(at)}</Text>
      </View>
      <View style={styles.row}>
        <Text numberOfLines={2} style={{ flex: 1, fontSize: 14, lineHeight: 19, fontWeight: asks && !quiet ? "600" : "400", color: asks && !quiet ? colors.fg.primary : colors.fg.secondary }}>
          {tag ? <Text style={{ color: quiet ? colors.fg.muted : colors.status.attention, fontWeight: "700" }}>{tag} · </Text> : null}{preview}
        </Text>
        {paused || count > 0 ? <View style={[styles.conversationBadge, { backgroundColor: badgeColor, borderColor: paused ? colors.border.strong : badgeColor }]}>
          <Text style={{ fontWeight: "700", fontSize: 12, color: quiet ? colors.fg.secondary : asks ? colors.bg.canvas : colors.fg.onAccent }}>
            {paused ? "Paused" : count > 99 ? "99+" : count}
          </Text>
        </View> : null}
      </View>
    </View>
  </Pressable>;
}

export function BotsScreen({ onSelectConversation, routeServerId, routeBotId, reselectRef }: {
  reselectRef: React.Ref<() => void>;
  onSelectConversation: Open; routeServerId?: string; routeBotId?: string;
}) {
  const { theme: { colors, radius } } = useTheme();
  const { locale } = useI18n();
  const L = useL();
  const active = useScreenActive();
  const local = useLocalStore();
  const queryClient = useQueryClient();
  const router = useRouter();
  const { activeProfile, selectProfile } = useAuth();
  const needsYou = useBotNeedsYou(active);
  const hosts = needsYou.hosts.filter(host => host.client);
  const [view, setView] = useState<BotView | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void AsyncStorage.getItem(BOT_VIEW_KEY).catch(() => null).then(value => {
      if (!cancelled) setView(current => current === undefined ? parseBotView(value) : current);
    });
    return () => { cancelled = true; };
  }, []);
  const remember = useCallback(({ serverId, deviceId }: Omit<BotView, "botId">, botId: string | null) => {
    const next = { serverId, deviceId, botId };
    setView(next);
    void AsyncStorage.setItem(BOT_VIEW_KEY, JSON.stringify(next)).catch(() => undefined);
  }, []);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const routeHost = routeBotId && routeServerId ? hosts.find(item => item.profile.serverId === routeServerId) : undefined;
  const host = routeHost ?? hosts.find(item => item.profile.serverId === view?.serverId && item.profile.deviceId === view.deviceId)
    ?? hosts.find(item => item.profile.serverId === activeProfile?.serverId) ?? hosts[0];
  const serverId = host?.profile.serverId ?? "";
  const index = host ? needsYou.hosts.indexOf(host) : -1;
  const list = needsYou.lists[index];
  const rows = needsYou.rows[index] ?? [];
  const bots = rows.map(row => row.bot);
  const target = routeHost && routeBotId ? { ...routeHost.profile, botId: routeBotId } : view;
  const selected = restoredBot(list?.isPending ? undefined : bots, target ?? null, host?.profile);
  useEffect(() => {
    if (!active || !routeHost || !routeBotId) return;
    setSheet(null);
    remember(routeHost.profile, routeBotId);
    if (activeProfile?.serverId !== serverId) void selectProfile(serverId).catch(() => undefined);
    // Refresh Bot state even when already on /bots, so a reset Home swaps immediately.
    void queryClient.invalidateQueries({ queryKey: botKey(routeHost) });
    // Consume the tap so manual switching and a later tap on the same Bot both work.
    router.setParams({ serverId: undefined, botId: undefined });
  }, [active, routeHost, routeBotId, serverId, activeProfile?.serverId, selectProfile, queryClient, router, remember]);
  const detail = useQuery({
    queryKey: host && selected ? [...botKey(host), "detail", selected.id] : ["bots", "none", "detail"],
    enabled: Boolean(host && selected && active),
    queryFn: ({ signal }) => host!.client!.getBot(selected!.id, signal),
    refetchInterval: active ? BOT_HOME_DETAIL_POLL_MS : false
  });
  // A reset or pause may have reached one query before the other.
  const bot = selected && currentBotSummary(selected, detail.data);
  const listRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const backToList = useCallback(() => {
    Keyboard.dismiss();
    setSheet(null);
    if (view) remember(view, null);
  }, [view, remember]);
  useImperativeHandle(reselectRef, () => () => {
    if (selected !== null) backToList();
    else listRef.current?.scrollTo({ y: 0, animated: true });
  }, [selected, backToList]);
  useAndroidBack(active && selected !== null && !bot?.homeConversationId ? backToList : null);
  if ((view === undefined && !routeHost) || selected === undefined) return <ActivityIndicator color={colors.accent.text} />;
  if (!host || !list) return <><TabHeader /><Text style={[styles.empty, { color: colors.fg.secondary }]}>{L("ホストを追加してください。", "Add a host in Settings.")}</Text></>;
  const leader = bot?.isLeader ? bot : bots.find(item => item.isLeader);
  const homeId = bot?.homeConversationId;
  const needsFor = (item: HostConnection) => needsYou.queries[needsYou.hosts.indexOf(item)]?.data;
  const { threadCount, approval, asks } = botAttention(needsFor(host)?.items ?? [], bot?.id ?? "");
  const close = () => setSheet(null);
  const openThread = (target: ConversationTarget) => {
    close();
    onSelectConversation(target);
  };
  const setHostId = (id: string) => {
    const next = hosts.find(item => item.profile.serverId === id);
    if (next) {
      listRef.current?.scrollTo({ y: 0, animated: false });
      remember(next.profile, null);
    }
  };
  const select = (id: string | null) => {
    remember(host.profile, id);
    close();
  };
  const create = async () => {
    const id = leader?.homeConversationId;
    if (!leader || !id) return;
    select(leader.id);
    const generation = local.generation(serverId);
    try {
      await local.hydrateThread(serverId, id);
      if (!local.isCurrent(serverId, generation)) return;
      if (!local.isThreadHydrated(serverId, id)) throw new Error(L("下書きを読み込めませんでした。", "Could not load the existing draft."));
      const existing = local.getDraft(serverId, id).text;
      local.setDraft(serverId, id, { text: creationDraft(existing, locale === "ja") }, generation);
      await local.flushThread(serverId, id);
    } catch (error) {
      Alert.alert(L("作成依頼を用意できませんでした", "Could not prepare the request"), failureText(error, L));
    }
  };
  const homeHeader = ({ sseState, isRunning }: { sseState?: SseConnectionState; isRunning?: boolean } = {}) =>
    bot && <BotHomeHeader bot={bot} hostName={hosts.length > 1 ? host.profile.displayName : undefined}
      status={botHomeStatus(bot, threadCount, sseState, isRunning)} approval={approval} onBack={backToList}
      onDetails={() => { Keyboard.dismiss(); setSheet({ view: "detail", botId: bot.id }); }} />;
  const total = needsYou.totalCount;
  const unsupported = list.error instanceof NexusApiError && list.error.kind === "not_found";
  const unavailable = <View style={styles.body}>
    {list.isLoading ? <ActivityIndicator color={colors.accent.text} /> : <>
      <Text style={{ color: colors.fg.secondary }}>{unsupported ? L("このホストはBotに未対応です。ホストを更新してください。", "This host does not support Bots yet. Update the host.")
        : list.isError ? L("読み込めませんでした。", "Could not load Bots.")
        : bot ? L("Botのチャットは準備中です。", "The Bot chat is not ready yet.") : L("Botはありません", "No Bots")}</Text>
      <Button label={L("再試行", "Retry")} onPress={() => void list.refetch()} />
    </>}
  </View>;

  return <>
    {homeId ? <HostScope serverId={serverId}>
      <ConversationShell key={JSON.stringify([...botKey(host), homeId])} conversationId={homeId} embedded={{
        header: homeHeader,
        onBack: backToList,
        aboveComposer: timeline =>
          <ComposerNotices key={homeId} host={host} asks={asks} detail={detail.data} homeId={homeId} timeline={timeline} />
      }}
        onOpenConversation={(conversationId, anchorMessageId) => openThread({ serverId, conversationId, anchorMessageId })} />
    </HostScope> : <View style={{ flex: 1, backgroundColor: colors.bg.chrome }}>
      {bot ? homeHeader() : <TabHeader rightExtra={leader?.homeConversationId ? (
        <Pressable accessibilityRole="button" accessibilityLabel="New Bot" style={styles.target} onPress={() => void create()}>
          <Plus size={22} color={colors.accent.text} />
        </Pressable>
      ) : null} />}
      <View style={[styles.canvas, { backgroundColor: colors.bg.canvas, borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet }]}>
        {bot ? unavailable : <>
          {hosts.length > 1 && <View style={styles.hostTabsWrap}>
            <ScreenTabs compact value={serverId} onChange={setHostId}
              tabs={hosts.map(item => ({ id: item.profile.serverId, label: item.profile.displayName, count: needsFor(item)?.totalCount ?? null }))} />
          </View>}
          {total > 0 ? <Pressable accessibilityRole="button" onPress={() => setSheet({ view: "needs" })}
            style={[styles.needsBanner, { backgroundColor: colors.status.attentionBg }]}>
            <CircleAlert size={16} color={colors.status.attention} />
            <Text style={{ flex: 1, color: colors.status.attention, fontWeight: "700" }}>Needs you · {total}</Text>
            {hosts.length > 1 ? <Text style={{ color: colors.status.attention }}>All hosts</Text> : null}
            <ChevronRight size={15} color={colors.status.attention} />
          </Pressable> : null}
          <ScrollView ref={listRef} contentContainerStyle={{ paddingBottom: 24 }}>
            {rows.length ? rows.map(row => <BotConversation key={row.bot.id} row={row} onPress={() => select(row.bot.id)} />) : unavailable}
          </ScrollView>
        </>}
      </View>
    </View>}
    {sheet?.view === "detail" && bot?.id === sheet.botId ? <BotSheet onClose={close}>
      <BotDetailView host={host} baseBot={bot} active={active} onClose={close} onOpen={openThread} onDeleted={backToList} />
    </BotSheet> : null}
    {sheet?.view === "needs" ? <BotSheet onClose={close}>
      <View style={[styles.sheetHeader, { borderBottomColor: colors.border.subtle }]}>
        <Text accessibilityRole="header" style={[styles.sheetTitle, { color: colors.fg.primary }]}>Needs you</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Close" style={styles.target} onPress={close}>
          <X size={20} color={colors.fg.secondary} />
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={styles.sheetScroll}>
        {hosts.map(item => {
          const items = needsFor(item)?.items;
          return items?.length ? <NeedsGroup key={item.profile.serverId} host={item} items={items} onOpen={openThread} /> : null;
        })}
        {total === 0 ? <Text style={{ color: colors.fg.secondary }}>{L("要対応の項目はありません", "Nothing needs your attention")}</Text> : null}
      </ScrollView>
    </BotSheet> : null}
  </>;
}

const styles = StyleSheet.create({
  conversation: { flexDirection: "row", alignItems: "center", gap: 13, paddingHorizontal: 18, paddingVertical: 13, minHeight: 78 },
  running: { position: "absolute", bottom: 0, right: 0, width: 14, height: 14, borderRadius: 7, borderWidth: 2 },
  conversationBadge: { minWidth: 22, minHeight: 22, paddingHorizontal: 5, borderRadius: 12, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  canvas: { flex: 1, overflow: "hidden" },
  homeHeader: { minHeight: 52, flexDirection: "row", alignItems: "center", paddingHorizontal: 10, gap: 8 },
  approvalDot: { position: "absolute", top: 8, right: 6, width: 8, height: 8, borderRadius: 4 },
  grabberWrap: { alignItems: "center", paddingTop: 8, paddingBottom: 2 },
  grabber: { width: 36, height: 4, borderRadius: 2 },
  sheetHeader: { minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  sheetTitle: { fontSize: 17, fontWeight: "700" },
  headerActions: { flexDirection: "row", alignItems: "center" },
  needsBanner: { marginHorizontal: 14, marginTop: 12, marginBottom: 4, minHeight: 44, borderRadius: 12, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 8 },
  hostTabsWrap: { paddingHorizontal: 14, paddingTop: 10, paddingBottom: 2 },
  sheetScroll: { padding: 16, gap: 12 },
  target: { minWidth: 44, minHeight: 44, maxWidth: "100%", alignItems: "center", justifyContent: "center" },
  pill: { flexDirection: "row", gap: 6, borderRadius: 20, minHeight: 34, paddingHorizontal: 13, alignItems: "center", justifyContent: "center" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  segments: { flexDirection: "row", marginHorizontal: 16, marginVertical: 8, padding: 3, borderRadius: 16 },
  segment: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 44, borderRadius: 13 },
  avatar: { width: 52, height: 52, borderRadius: 26, alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  inline: { paddingHorizontal: 12, paddingTop: 6, gap: 4 },
  ask: { paddingTop: 0, paddingRight: 0, gap: 8 },
  askHeader: { flexDirection: "row", alignItems: "center" },
  askToggle: { flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 4 },
  askText: { fontSize: 15, lineHeight: ASK_LINE_HEIGHT, fontWeight: "500", paddingRight: 14 },
  notices: { flexGrow: 0, borderWidth: StyleSheet.hairlineWidth, borderRadius: 18 },
  notice: { flexDirection: "row", alignItems: "flex-start", paddingLeft: 14 },
  noticeBody: { flex: 1, minWidth: 0, paddingVertical: 8, gap: 2 },
  askLine: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, borderWidth: StyleSheet.hairlineWidth, borderRadius: 14 },
  more: { alignSelf: "flex-start", minHeight: 32, justifyContent: "center" },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, padding: 14, gap: 10 },
  caption: { fontWeight: "600", fontSize: 13 },
  choice: { maxWidth: "100%", borderRadius: 18, minHeight: 44, paddingHorizontal: 14, justifyContent: "center", paddingVertical: 8 },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: { minHeight: 44, paddingHorizontal: 14, paddingVertical: 10, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  body: { padding: 16, gap: 12 },
  section: { fontSize: 12, fontWeight: "600", paddingHorizontal: 16, paddingTop: 16, paddingBottom: 4 },
  line: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  empty: { paddingHorizontal: 16, paddingVertical: 12 },
  undo: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 12, borderRadius: 12 },
  undoAction: { minHeight: 44, justifyContent: "center", paddingHorizontal: 12 },
  option: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 },
  input: { borderWidth: StyleSheet.hairlineWidth, padding: 12, fontSize: 15, minHeight: 44 },
  editor: { borderWidth: StyleSheet.hairlineWidth, padding: 12, fontSize: 14, minHeight: 320, textAlignVertical: "top" }
});
