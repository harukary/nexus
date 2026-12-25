import React, { useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, CircleAlert, Plus } from "lucide-react-native";
import {
  BOT_NEEDS_YOU_LABELS, botAgo, botCheckLiveness, botCreationPrompt, botNeedsYouText,botWorkRows, orderBots, selectedBot,
  type BotDetail, type BotNeedsYouItem, type BotSummary, type BotWorkRow
} from "@nexus/client/bots";
import { NexusApiError } from "@nexus/client/client";
import type { HostConnection } from "../../state/authStore";
import { useReadMarkerStore } from "../../state/localStore";
import { useScreenActive } from "../../state/screenActivity";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { ScreenTabs } from "../../components/ScreenTabs";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import type { ConversationTarget } from "../../utils/conversationNavigation";
import { botKey, useBotNeedsYou } from "./botQueries";

type Segment = "chat" | "work" | "setup";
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
function useBotAction(serverId: string) {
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
      void cache.invalidateQueries({ queryKey: ["bots", serverId] });
      void cache.invalidateQueries({ queryKey: ["conversations", serverId] });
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

function NeedsYou({ host, items, bots, onOpen }: { host: HostConnection; items: BotNeedsYouItem[]; bots: BotSummary[]; onOpen: Open }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const [open, setOpen] = useState(false);
  const { busy, run } = useBotAction(host.profile.serverId);
  if (!items.length) return null;
  return <View style={{ borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border.subtle, backgroundColor: colors.bg.subtle }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(value => !value)} style={styles.banner}>
      <CircleAlert size={16} color={colors.status.attention} />
      <Text style={{ flex: 1, color: colors.fg.primary, fontWeight: "600" }}>Needs you · {items.length}</Text>
      {open ? <ChevronDown size={16} color={colors.fg.secondary} /> : <ChevronRight size={16} color={colors.fg.secondary} />}
    </Pressable>
    {open ? <ScrollView style={{ maxHeight: 280 }} contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 12, gap: 10 }}>
      {items.map(item => {
        const threadId = item.threadId ?? bots.find(bot => bot.id === item.botId)?.homeConversationId ?? null;
        return <View key={item.kind + ":" + item.id} style={[styles.card, { borderColor: colors.border.default, backgroundColor: colors.bg.canvas }]}>
          <Text style={{ color: colors.status.attention, fontSize: 12, fontWeight: "600" }}>{BOT_NEEDS_YOU_LABELS[item.kind]} · {item.botName}</Text>
          <Text style={{ color: colors.fg.primary }}>{botNeedsYouText(item)}</Text>
          {item.kind === "bot_ask" && item.scope === "rule_candidate" ? <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{L("今後のルール候補です", "May become a standing rule")}</Text> : null}
          <View style={styles.wrap}>
            {item.kind === "bot_ask" ? item.options.map(option => <Button key={option} label={option} disabled={busy || !host.client}
              onPress={() => void run(() => host.client!.answerBotAsk(item.botId, item.id, option))} />) : null}
            {threadId ? <Button label={L("スレッドを開く", "Open thread")} onPress={() => onOpen({ serverId: host.profile.serverId, conversationId: threadId,
              ...(item.kind === "approval" || item.kind === "question" ? { focus: "interaction" as const } : {}) })} /> : null}
          </View>
        </View>;
      })}
    </ScrollView> : null}
  </View>;
}

function ChatSegment({ host, detail, onOpen }: { host: HostConnection; detail: BotDetail; onOpen: Open }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const active = useScreenActive();
  const { busy, run } = useBotAction(host.profile.serverId);
  const homeId = detail.bot.homeConversationId;
  const home = useQuery({
    queryKey: ["conversations", host.profile.serverId, host.profile.deviceId, "bot-home", homeId],
    enabled: Boolean(host.client && homeId && active),
    queryFn: () => host.client!.getConversation(homeId!),
    refetchInterval: active ? 15_000 : false
  });
  return <ScrollView contentContainerStyle={styles.body}>
    {detail.memoryUndo?.canUndo ? <View style={[styles.undo, { backgroundColor: colors.bg.subtle }]}>
      <Text numberOfLines={1} style={{ flex: 1, color: colors.fg.primary, fontSize: 13 }}>{L("記憶が更新されました", "Memory was updated")}</Text>
      <Pressable accessibilityRole="button" disabled={busy || !host.client} onPress={() => void run(() => host.client!.undoBotMemory(detail.bot.id))} style={styles.undoAction}>
        <Text style={{ color: colors.accent.text, fontWeight: "600" }}>{L("戻す", "Undo")}</Text>
      </Pressable>
    </View> : null}
    {home.data?.lastMessagePreview ? <Text numberOfLines={8} style={{ color: colors.fg.secondary }}>{home.data.lastMessagePreview}</Text> : null}
    {home.data && (home.data.pendingApprovalCount || home.data.pendingQuestionCount) ? <Text style={{ color: colors.status.attention }}>{L("返答を待っています", "Waiting for your answer")}</Text>
      : home.data?.activeTurn?.status === "running" ? <Text style={{ color: colors.status.running }}>{L("実行中", "Running")}</Text> : null}
    {homeId ? <Button solid label={L("チャットを開く", "Open chat")} onPress={() => onOpen({ serverId: host.profile.serverId, conversationId: homeId })} />
      : <Text style={{ color: colors.fg.muted }}>{L("Botのチャットは準備中です。", "The Bot chat is not ready yet.")}</Text>}
  </ScrollView>;
}

function WorkSegment({ host, detail, onOpen }: { host: HostConnection; detail: BotDetail; onOpen: Open }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const active = useScreenActive();
  const threads = useQuery({
    queryKey: ["conversations", host.profile.serverId, host.profile.deviceId, "bot-work"],
    enabled: Boolean(host.client && active),
    queryFn: () => host.client!.listConversations({ botFilter: "bots", limit: 100 }),
    refetchInterval: active ? 15_000 : false
  });
  const rows = botWorkRows(detail.workThreads, threads.data?.conversations ?? []);
  const states: Record<BotWorkRow["state"], string> = {
    attention: L("要対応", "Needs attention"), running: L("実行中", "Running"), failed: L("失敗", "Failed"), done: L("完了", "Finished"), unknown: L("状態未確認", "Unconfirmed")
  };
  const line = (row: BotWorkRow) => <Line key={row.conversationId} title={row.title ?? L("無題", "Untitled")}
    sub={[states[row.state], row.projectName, botAgo(row.updatedAt)].filter(Boolean).join(" · ")}
    onPress={() => onOpen({ serverId: host.profile.serverId, conversationId: row.conversationId })} />;
  return <ScrollView>
    <Section title={L("作業中のスレッド", "Active work")} />
    {rows.active.map(line)}
    {!rows.active.length ? <Text style={[styles.empty, { color: colors.fg.muted }]}>{L("作業中のスレッドはありません", "No active work")}</Text> : null}
    <Section title={L("チェックと予定", "Checks and schedules")} />
    {detail.checks.map(check => {
      const liveness = botCheckLiveness(check, Boolean(detail.bot.pausedAt));
      return <View key={check.id} style={[styles.line, { borderBottomColor: colors.border.subtle }]}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{check.name}</Text>
          <Text style={{ fontSize: 12, color: liveness.tone === "error" ? colors.status.danger : liveness.tone === "paused" ? colors.status.attention : colors.fg.secondary }}>{liveness.text}</Text>
        </View>
      </View>;
    })}
    {!detail.checks.length ? <Text style={[styles.empty, { color: colors.fg.muted }]}>{L("チェックはありません", "No checks")}</Text> : null}
    {rows.completed.length ? <><Section title={L("最近の完了", "Recently finished")} />{rows.completed.map(line)}</> : null}
  </ScrollView>;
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

function SetupSegment({ host, detail, onDeleted }: { host: HostConnection; detail: BotDetail; onDeleted: () => void }) {
  const L = useL();
  const { busy, run } = useBotAction(host.profile.serverId);
  const [sheet, setSheet] = useState<FileField | "projects" | "limit" | null>(null);
  const bot = detail.bot, client = host.client, disabled = busy || !client;
  const confirm = (title: string, message: string, label: string, action: () => void) => Alert.alert(title, message, [
    { text: L("キャンセル", "Cancel"), style: "cancel" }, { text: label, style: "destructive", onPress: action }
  ]);
  const partial = (failed: number) => {
    if (failed) Alert.alert(L("一部を完了できませんでした", "Partly completed"), L(`${failed}件を停止・整理できませんでした。もう一度実行してください。`, `${failed} items could not be stopped or archived. Run it again.`));
  };
  return <ScrollView>
    <Section title={L("指示と記憶", "Instructions and memory")} />
    <Line title="AGENTS.md" sub={detail.agentsMd?.trim().split("\n")[0] || L("未設定", "Empty")} onPress={() => setSheet("agentsMd")} />
    <Line title="MEMORY.md" sub={detail.memoryMd?.trim().split("\n")[0] || L("未設定", "Empty")} onPress={() => setSheet("memoryMd")} />
    <Section title={L("動作", "Behavior")} />
    <Line title={L("対象プロジェクト", "Target Projects")} sub={bot.projectIds === null ? L("すべて", "All") : L(`${bot.projectIds.length}件`, `${bot.projectIds.length} selected`)} onPress={() => setSheet("projects")} />
    <Line title={L("1日の起動上限", "Daily wake limit")} sub={String(bot.dailyWakeLimit)} onPress={() => setSheet("limit")} />
    <View style={styles.body}>
      <Button label={bot.pausedAt ? L("再開", "Resume") : L("一時停止", "Pause")} disabled={disabled}
        onPress={() => void run(() => bot.pausedAt ? client!.resumeBot(bot.id) : client!.pauseBot(bot.id))} />
      <Button danger label="Stop All" disabled={disabled} onPress={() => confirm("Stop All", L("Botを一時停止し、実行中の作業を中断します。", "Pause the Bot and interrupt its running work."), "Stop All",
        () => void run(async () => partial((await client!.stopAllBot(bot.id)).failed.length)))} />
      <Button danger label="Reset Home" disabled={disabled} onPress={() => confirm("Reset Home", L("新しいチャットに切り替えます。ファイル・チェック・作業スレッドは残ります。", "Switch to a new chat. Files, checks and work threads remain."), "Reset",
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
  </ScrollView>;
}

function BotPane({ host, botId, onOpen, onDeleted }: { host: HostConnection; botId: string; onOpen: Open; onDeleted: () => void }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const active = useScreenActive();
  const [segment, setSegment] = useState<Segment>("chat");
  const detail = useQuery({
    queryKey: [...botKey(host), "detail", botId],
    enabled: Boolean(host.client && active),
    queryFn: ({ signal }) => host.client!.getBot(botId, signal),
    refetchInterval: active ? 15_000 : false
  });
  return <View style={{ flex: 1 }}>
    <ScreenTabs tabs={[{ id: "chat", label: "Chat" }, { id: "work", label: "Work" }, { id: "setup", label: "Setup" }] as const} value={segment} onChange={setSegment} />
    {detail.data?.bot.pausedAt ? <Text style={[styles.notice, { color: colors.status.attention }]}>{L("一時停止中", "Paused")}</Text> : null}
    {detail.data && detail.isError ? <Text style={[styles.notice, { color: colors.status.attention }]}>{L("状態未確認（前回の内容）", "Unconfirmed · showing last known")}</Text> : null}
    {!detail.data ? detail.isError ? <View style={styles.body}><Button label={L("読み込めません · 再試行", "Could not load · Retry")} onPress={() => void detail.refetch()} /></View>
      : <ActivityIndicator style={{ margin: 24 }} color={colors.accent.text} />
      : segment === "chat" ? <ChatSegment host={host} detail={detail.data} onOpen={onOpen} />
      : segment === "work" ? <WorkSegment host={host} detail={detail.data} onOpen={onOpen} />
      : <SetupSegment host={host} detail={detail.data} onDeleted={onDeleted} />}
  </View>;
}

function CreateSheet({ host, leader, onClose, onOpen }: { host: HostConnection; leader: BotSummary; onClose: () => void; onOpen: Open }) {
  const { theme: { colors, radius } } = useTheme();
  const L = useL();
  const local = useReadMarkerStore();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const serverId = host.profile.serverId;
  // The request goes into the Leader's composer so the operator sends it with the normal receipt handling.
  const submit = async () => {
    const id = leader.homeConversationId;
    if (!id || busy) return;
    setBusy(true);
    try {
      const generation = local.generation(serverId);
      await local.hydrateThread(serverId, id);
      if (!local.isThreadHydrated(serverId, id)) throw new Error(L("下書きを読み込めませんでした。", "Could not load the existing draft."));
      const existing = local.getDraft(serverId, id).text;
      local.setDraft(serverId, id, { text: [existing, botCreationPrompt(value)].filter(Boolean).join("\n\n") }, generation);
      await local.flushThread(serverId, id);
      onClose();
      onOpen({ serverId, conversationId: id });
    } catch (error) {
      Alert.alert(L("作成依頼を用意できませんでした", "Could not prepare the request"), failureText(error, L));
      setBusy(false);
    }
  };
  return <BottomSheetModal visible title={L("Botを追加", "New Bot")} onClose={onClose}
    footer={<Button solid label={L("Leader Botで確認して送信", "Review with Leader Bot")} disabled={busy || !value.trim() || !leader.homeConversationId} onPress={() => void submit()} />}>
    <TextInput multiline autoFocus value={value} onChangeText={setValue} placeholder={L("任せたい役割", "What should the Bot take care of?")} placeholderTextColor={colors.fg.muted}
      accessibilityLabel={L("任せたい役割", "Bot role")} style={[styles.input, { minHeight: 96, textAlignVertical: "top", color: colors.fg.primary, borderColor: colors.border.default, borderRadius: radius.sm }]} />
  </BottomSheetModal>;
}

export function BotsScreen({ onSelectConversation }: { onSelectConversation: Open }) {
  const { theme: { colors } } = useTheme();
  const L = useL();
  const active = useScreenActive();
  const cache = useQueryClient();
  const needsYou = useBotNeedsYou(active);
  const hosts = needsYou.hosts.filter(host => host.client);
  const [hostId, setHostId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const host = hosts.find(item => item.profile.serverId === hostId) ?? hosts[0];
  const serverId = host?.profile.serverId ?? "";
  const list = useQuery({
    queryKey: host ? [...botKey(host), "list"] : ["bots", "none"],
    enabled: Boolean(host && active),
    queryFn: ({ signal }) => host!.client!.listBots(signal),
    retry: false,
    refetchInterval: active ? 30_000 : false
  });
  const bots = orderBots(list.data?.bots ?? []);
  const bot = selectedBot(bots, selection[serverId] ?? null);
  const leader = bots.find(item => item.isLeader);
  const needs = needsYou.queries[needsYou.hosts.findIndex(item => item === host)]?.data;
  const refresh = async () => {
    setRefreshing(true);
    try { await cache.invalidateQueries({ queryKey: ["bots", serverId] }); } finally { setRefreshing(false); }
  };
  if (!host) return <Text style={[styles.empty, { color: colors.fg.secondary }]}>{L("ホストを追加してください。", "Add a host in Settings.")}</Text>;
  const unsupported = list.error instanceof NexusApiError && list.error.kind === "not_found";
  return <View style={{ flex: 1, backgroundColor: colors.bg.canvas }}>
    {hosts.length > 1 ? <ScreenTabs compact tabs={hosts.map((item, index) => ({ id: item.profile.serverId, label: item.profile.displayName,
      ...(needsYou.queries[needsYou.hosts.indexOf(hosts[index])]?.data?.totalCount ? { count: needsYou.queries[needsYou.hosts.indexOf(hosts[index])]!.data!.totalCount } : {}) }))}
      value={serverId} onChange={setHostId} /> : null}
    {bot ? <>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={styles.pills}>
        {bots.map(item => <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: item.id === bot.id }}
          onPress={() => setSelection(old => ({ ...old, [serverId]: item.id }))}
          style={[styles.pill, { borderColor: item.id === bot.id ? colors.accent.text : colors.border.default, backgroundColor: item.id === bot.id ? colors.accent.soft : "transparent" }]}>
          <Text numberOfLines={1} style={{ color: item.id === bot.id ? colors.accent.text : colors.fg.primary, fontWeight: "600", fontSize: 13, maxWidth: 160 }}>{item.name}</Text>
        </Pressable>)}
        {leader ? <Pressable accessibilityRole="button" accessibilityLabel={L("Botを追加", "New Bot")} onPress={() => setCreating(true)} style={[styles.pill, { borderColor: colors.border.default }]}>
          <Plus size={16} color={colors.fg.primary} />
        </Pressable> : null}
      </ScrollView>
      <NeedsYou key={serverId} host={host} items={needs?.items ?? []} bots={bots} onOpen={onSelectConversation} />
      <BotPane key={serverId + ":" + bot.id} host={host} botId={bot.id} onOpen={onSelectConversation}
        onDeleted={() => setSelection(old => ({ ...old, [serverId]: "" }))} />
    </> : <ScrollView refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}>
      {list.isLoading ? <ActivityIndicator style={{ margin: 24 }} color={colors.accent.text} />
        : <Text style={[styles.empty, { color: colors.fg.secondary }]}>{unsupported ? L("このホストはBotに未対応です。ホストを更新してください。", "This host does not support Bots yet. Update the host.")
          : list.isError ? L("読み込めませんでした。下に引いて再試行してください。", "Could not load. Pull to retry.") : L("Botはありません", "No Bots")}</Text>}
    </ScrollView>}
    {creating && leader ? <CreateSheet host={host} leader={leader} onClose={() => setCreating(false)} onOpen={onSelectConversation} /> : null}
  </View>;
}

const styles = StyleSheet.create({
  pills: { paddingHorizontal: 12, paddingVertical: 6, gap: 8 },
  pill: { minHeight: 44, minWidth: 44, paddingHorizontal: 14, borderWidth: StyleSheet.hairlineWidth, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  banner: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 12, gap: 8 },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: { minHeight: 44, paddingHorizontal: 14, paddingVertical: 10, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  body: { padding: 16, gap: 12 },
  section: { fontSize: 12, fontWeight: "600", paddingHorizontal: 16, paddingTop: 16, paddingBottom: 4 },
  line: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  empty: { paddingHorizontal: 16, paddingVertical: 12 },
  notice: { paddingHorizontal: 16, paddingTop: 8, fontSize: 12 },
  undo: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 12, borderRadius: 8 },
  undoAction: { minHeight: 44, justifyContent: "center", paddingHorizontal: 12 },
  option: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 },
  input: { borderWidth: StyleSheet.hairlineWidth, padding: 12, fontSize: 15, minHeight: 44 },
  editor: { borderWidth: StyleSheet.hairlineWidth, padding: 12, fontSize: 14, minHeight: 320, textAlignVertical: "top" }
});
