import React, { useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import { ArrowLeftRight, ChevronLeft, RefreshCw, ShieldAlert, ShieldCheck, Undo2, X } from "lucide-react-native";
import {
  botMessagingExpiresIn,
  botMessagingReplaceRoutes,
  classifyBotMessagingError,
  diffBotMessagingDocuments,
  isBotMessageChangeRevertible,
  type BotMessageProposal,
  type BotMessageRoute,
  type BotMessageRouteChange,
  type BotMessagingChangesResponse,
  type BotMessagingSettings,
  type BotSummary
} from "@nexus/client/bots";
import type { HostConnection } from "../../state/authStore";
import { useI18n } from "../../i18n/I18nProvider";
import { useTheme } from "../../theme";
import { botKey } from "./botQueryKeys";
import {
  botMessagingActorLabel,
  botMessagingBotLabel,
  botMessagingConflictText,
  botMessagingDiffSummary,
  botMessagingRouteSummary,
  workTime
} from "./botPresentation";

type Localize = (ja: string, en: string) => string;

function ActionButton({
  label,
  onPress,
  disabled = false,
  danger = false,
  solid = false,
  icon
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
  solid?: boolean;
  icon?: React.ReactNode;
}) {
  const { theme: { colors, radius } } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          borderRadius: radius.sm,
          opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
          borderColor: solid ? colors.accent.solid : colors.border.default,
          backgroundColor: solid ? colors.accent.solid : "transparent"
        }
      ]}
    >
      {icon}
      <Text style={{ fontWeight: "600", fontSize: 14, color: solid ? colors.fg.onAccent : danger ? colors.status.danger : colors.fg.primary }}>
        {label}
      </Text>
    </Pressable>
  );
}

/** Optional pending proposal count for the Bots sheet banner when operator access is configured. */
export function useMobileBotMessagingProposalCount(host: HostConnection | undefined, active: boolean): number {
  const query = useQuery<BotMessagingChangesResponse>({
    queryKey: host ? [...botKey(host), "messaging", "changes"] : ["bots", "none", "messaging", "changes"],
    enabled: Boolean(host?.client && active),
    retry: false,
    refetchInterval: q => (active && !q.state.error ? 30_000 : false),
    queryFn: ({ signal }) => host!.client!.listBotMessagingChanges(signal)
  });
  return query.data?.proposals.length ?? 0;
}

function ProposalCard({
  proposal,
  settings,
  bots,
  busy,
  japanese,
  L,
  onApprove
}: {
  proposal: BotMessageProposal;
  settings: BotMessagingSettings;
  bots: readonly BotSummary[];
  busy: boolean;
  japanese: boolean;
  L: Localize;
  onApprove: (proposal: BotMessageProposal) => void;
}) {
  const { theme: { colors } } = useTheme();
  const now = Date.now();
  const expired = proposal.expiresAt <= now;
  const stale = proposal.expectedRevision !== settings.revision;
  const diff = diffBotMessagingDocuments(settings, proposal.after);
  const blocked = busy || expired || stale || diff.conflicts.length > 0;
  return (
    <View style={[styles.card, { backgroundColor: colors.bg.canvas, borderColor: colors.border.default }]}>
      <View style={styles.rowBetween}>
        <Text style={{ color: colors.fg.primary, fontWeight: "700", fontSize: 14, flex: 1 }}>
          {L(`${botMessagingBotLabel(bots, proposal.botId)} からの提案`, `Proposal from ${botMessagingBotLabel(bots, proposal.botId)}`)}
        </Text>
        <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>
          rev {proposal.expectedRevision} · {botMessagingExpiresIn(proposal.expiresAt, japanese, now)}
        </Text>
      </View>
      <View style={styles.diffList}>
        {diff.enabledChanged ? (
          <Text style={[styles.diffLine, { backgroundColor: colors.bg.subtle, color: colors.fg.primary }]}>
            ~ {L("全体通信", "Global messaging")}: {diff.beforeEnabled ? L("有効", "Enabled") : L("停止", "Paused")} → {diff.afterEnabled ? L("有効", "Enabled") : L("停止", "Paused")}
          </Text>
        ) : null}
        {diff.added.map(route => (
          <Text key={`add:${route.from}:${route.to}`} style={[styles.diffLine, { backgroundColor: colors.bg.subtle, color: colors.status.success }]}>
            + {botMessagingBotLabel(bots, route.from)} → {botMessagingBotLabel(bots, route.to)} ({botMessagingRouteSummary(route, japanese)})
          </Text>
        ))}
        {diff.changed.map(({ before, after }) => (
          <Text key={`chg:${after.from}:${after.to}`} style={[styles.diffLine, { backgroundColor: colors.bg.subtle, color: colors.fg.primary }]}>
            ~ {botMessagingBotLabel(bots, after.from)} → {botMessagingBotLabel(bots, after.to)}: {botMessagingRouteSummary(before, japanese)} → {botMessagingRouteSummary(after, japanese)}
          </Text>
        ))}
        {diff.removed.map(route => (
          <Text key={`rem:${route.from}:${route.to}`} style={[styles.diffLine, { backgroundColor: colors.bg.subtle, color: colors.status.danger }]}>
            - {botMessagingBotLabel(bots, route.from)} → {botMessagingBotLabel(bots, route.to)}
          </Text>
        ))}
        {diff.conflicts.map((conflict, index) => (
          <View key={index} style={[styles.conflictBox, { backgroundColor: colors.status.attentionBg }]}>
            <ShieldAlert size={14} color={colors.status.attention} />
            <Text style={{ color: colors.status.attention, fontSize: 12, flex: 1 }}>
              {botMessagingConflictText(conflict, bots, japanese)}
            </Text>
          </View>
        ))}
        {!diff.enabledChanged && !diff.added.length && !diff.changed.length && !diff.removed.length ? (
          <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{L("実質的な変更はありません。", "No effective changes in this proposal.")}</Text>
        ) : null}
      </View>
      <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>
        {stale
          ? L("ホスト側の revision が進んでいます。再読込して確認してください。", "Revision changed on host. Reload to review.")
          : expired
            ? L("この提案は期限切れです。", "Proposal expired.")
            : L("承認すると Host がこの差分を直接適用します。", "Host applies this diff directly when approved.")}
      </Text>
      <ActionButton solid label={L("承認して適用", "Approve")} disabled={blocked} onPress={() => onApprove(proposal)} />
    </View>
  );
}

export function BotMessagingView({
  host,
  bots,
  active,
  onBack,
  onClose
}: {
  host: HostConnection;
  bots: BotSummary[];
  active: boolean;
  onBack: () => void;
  onClose: () => void;
}) {
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const japanese = locale === "ja";
  const L: Localize = (ja, en) => (japanese ? ja : en);
  const cache = useQueryClient();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ kind: ReturnType<typeof classifyBotMessagingError>; text: string } | null>(null);

  const routesQuery = useQuery<BotMessagingSettings>({
    queryKey: [...botKey(host), "messaging", "routes"],
    enabled: Boolean(host.client && active),
    retry: false,
    refetchInterval: q => (active && !q.state.error ? 15_000 : false),
    queryFn: ({ signal }) => host.client!.getBotMessagingRoutes(signal)
  });

  const changesQuery = useQuery<BotMessagingChangesResponse>({
    queryKey: [...botKey(host), "messaging", "changes"],
    enabled: Boolean(host.client && active && !routesQuery.isError),
    retry: false,
    refetchInterval: q => (active && !q.state.error ? 15_000 : false),
    queryFn: ({ signal }) => host.client!.listBotMessagingChanges(signal)
  });

  const reload = async () => {
    setError(null);
    await Promise.all([routesQuery.refetch(), changesQuery.refetch()]);
  };

  const runMutation = async (operation: () => Promise<unknown>) => {
    if (lock.current || !host.client) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (err) {
      const kind = classifyBotMessagingError(err);
      const text =
        kind === "conflict"
          ? L("別の場所で設定が更新されました（revision 競合）。再読込して確認してください。", "Settings changed elsewhere (revision conflict). Reload and review before trying again.")
          : kind === "protected"
            ? L("operator による保護ルールのため変更できません。", "This direction is protected by an operator restriction.")
            : kind === "request_conflict"
              ? L("requestId が別の操作と競合しました。再読込してやり直してください。", "Request ID conflicted with a different operation. Reload and try again.")
              : kind === "operator_required"
                ? L("この端末には operator 権限がありません。", "Operator access is not enabled for this device.")
                : kind === "unsupported"
                  ? L("このホストは Bot 間通信設定に未対応です。", "This host does not support Bot messaging routes.")
                  : err instanceof Error
                    ? err.message
                    : String(err);
      setError({ kind, text });
    } finally {
      await cache.invalidateQueries({ queryKey: [...botKey(host), "messaging"] });
      void cache.invalidateQueries({ queryKey: ["bots", host.profile.serverId] });
      lock.current = false;
      setBusy(false);
    }
  };

  const header = (
    <View style={[styles.sheetHeader, { borderBottomColor: colors.border.subtle }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={L("Bots一覧に戻る", "Back to Bots list")} onPress={onBack} style={styles.backBtn}>
        <ChevronLeft size={19} color={colors.accent.text} />
        <Text style={{ color: colors.accent.text, fontSize: 15, fontWeight: "600" }}>Bots</Text>
      </Pressable>
      <Text accessibilityRole="header" style={[styles.sheetTitle, { color: colors.fg.primary }]}>
        {L("通信設定", "Messaging")}
      </Text>
      <Pressable accessibilityRole="button" accessibilityLabel={L("閉じる", "Close")} style={styles.target} onPress={onClose}>
        <X size={20} color={colors.fg.secondary} />
      </Pressable>
    </View>
  );

  if (routesQuery.isLoading && !routesQuery.data) {
    return (
      <>
        {header}
        <ActivityIndicator style={styles.loading} color={colors.accent.text} />
      </>
    );
  }

  if (routesQuery.isError && !routesQuery.data) {
    const access = classifyBotMessagingError(routesQuery.error);
    return (
      <>
        {header}
        <ScrollView contentContainerStyle={styles.scroll}>
          {access === "unsupported" ? (
            <View style={[styles.card, { backgroundColor: colors.bg.canvas, borderColor: colors.border.default }]}>
              <Text style={{ color: colors.fg.primary, fontWeight: "700", fontSize: 15 }}>
                {L("このホストは通信設定に未対応です", "Messaging routes unavailable on this host")}
              </Text>
              <Text style={{ color: colors.fg.secondary, fontSize: 13, lineHeight: 19 }}>
                {L(
                  "Bot 間通信ルート管理を使うにはホストを更新してください。他の Bot 機能はそのまま利用できます。",
                  "Update the host to manage Bot-to-Bot messaging routes and review proposals. Other Bot features continue to work normally."
                )}
              </Text>
              <ActionButton label={L("再試行", "Retry")} onPress={() => void reload()} />
            </View>
          ) : access === "operator_required" ? (
            <View style={[styles.card, { backgroundColor: colors.bg.canvas, borderColor: colors.border.default }]}>
              <Text style={{ color: colors.fg.primary, fontWeight: "700", fontSize: 15 }}>
                {L("Operator 権限が必要です", "Operator access required")}
              </Text>
              <Text style={{ color: colors.fg.secondary, fontSize: 13, lineHeight: 19 }}>
                {L(
                  "この端末は通信設定の operator として登録されていません。ホストの環境変数 NEXUS_BOT_MESSAGING_OPERATOR_DEVICE_IDS にこの端末 ID を設定して再起動してください。",
                  "This device is not pinned as a messaging operator on this host. Add its device ID to NEXUS_BOT_MESSAGING_OPERATOR_DEVICE_IDS on the host and restart the host."
                )}
              </Text>
              <Text selectable style={{ color: colors.fg.primary, fontSize: 12, fontFamily: "monospace" }}>
                Device ID: {host.profile.deviceId}
              </Text>
              <ActionButton label={L("再試行", "Retry")} onPress={() => void reload()} />
            </View>
          ) : (
            <View style={[styles.card, { backgroundColor: colors.bg.canvas, borderColor: colors.border.default }]}>
              <Text style={{ color: colors.status.danger, fontSize: 14 }}>
                {L("通信設定を読み込めませんでした。", "Could not load messaging routes.")}
              </Text>
              <ActionButton label={L("再試行", "Retry")} onPress={() => void reload()} />
            </View>
          )}
        </ScrollView>
      </>
    );
  }

  const settings = routesQuery.data!;
  const proposals = changesQuery.data?.proposals ?? [];
  const changes = changesQuery.data?.changes ?? [];
  const disabled = busy || !host.client;

  const toggleGlobal = () =>
    void runMutation(async () => {
      await host.client!.updateBotMessagingRoutes({
        action: "replace",
        requestId: randomUUID(),
        expectedRevision: settings.revision,
        enabled: !settings.enabled,
        defaultAction: "deny",
        routes: botMessagingReplaceRoutes(settings.routes)
      });
    });

  const toggleRoute = (route: BotMessageRoute) =>
    void runMutation(async () => {
      if (route.enabled) {
        await host.client!.updateBotMessagingRoutes({
          action: "deny",
          requestId: randomUUID(),
          expectedRevision: settings.revision,
          from: route.from,
          to: route.to
        });
      } else {
        await host.client!.updateBotMessagingRoutes({
          action: "allow",
          requestId: randomUUID(),
          expectedRevision: settings.revision,
          from: route.from,
          to: route.to,
          kinds: route.kinds,
          allowReply: route.allowReply
        });
      }
    });

  const approveProposal = (proposal: BotMessageProposal) =>
    void runMutation(async () => {
      await host.client!.approveBotMessageProposal(proposal.proposalId, {
        expectedRevision: settings.revision,
        requestId: randomUUID()
      });
    });

  const revertChange = (change: BotMessageRouteChange) =>
    void runMutation(async () => {
      await host.client!.revertBotMessageChange(change.changeId, {
        expectedRevision: settings.revision,
        requestId: randomUUID()
      });
    });

  return (
    <>
      {header}
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={[styles.card, { backgroundColor: colors.bg.canvas, borderColor: colors.border.default }]}>
          <View style={styles.rowWrap}>
            <ArrowLeftRight size={16} color={colors.fg.primary} />
            <Text style={{ color: colors.fg.primary, fontWeight: "700", fontSize: 15 }}>
              {settings.enabled ? L("通信有効", "Messaging enabled") : L("全体停止中", "Messaging paused")}
            </Text>
            {!settings.enabled && settings.disabledBy === "operator" ? (
              <View style={[styles.badge, { backgroundColor: colors.status.attentionBg }]}>
                <ShieldCheck size={12} color={colors.status.attention} />
                <Text style={{ color: colors.status.attention, fontSize: 11, fontWeight: "700" }}>
                  {L("operator保護", "Protected · operator")}
                </Text>
              </View>
            ) : !settings.enabled && settings.disabledBy === "bot" ? (
              <View style={[styles.badge, { backgroundColor: colors.bg.subtle }]}>
                <Text style={{ color: colors.fg.secondary, fontSize: 11, fontWeight: "600" }}>
                  {L("Bot停止", "Paused · bot")}
                </Text>
              </View>
            ) : null}
          </View>
          <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>
            Rev {settings.revision} · Default: {settings.defaultAction}
            {settings.updatedAt ? ` · ${workTime(settings.updatedAt, japanese)}` : ""}
            {settings.updatedBy ? ` · ${botMessagingActorLabel(settings.updatedBy.type, settings.updatedBy.botId ?? null, bots, japanese)}` : ""}
          </Text>
          <View style={styles.actionRow}>
            <ActionButton
              label={L("再読込", "Reload")}
              disabled={disabled}
              onPress={() => void reload()}
              icon={<RefreshCw size={14} color={colors.fg.primary} />}
            />
            <ActionButton
              label={settings.enabled ? L("全体停止", "Pause all") : L("全体再開", "Resume all")}
              disabled={disabled}
              danger={settings.enabled}
              solid={!settings.enabled}
              onPress={toggleGlobal}
            />
          </View>
        </View>

        {error ? (
          <View style={[styles.card, { backgroundColor: colors.status.attentionBg, borderColor: colors.status.attention }]}>
            <Text style={{ color: colors.status.attention, fontSize: 13 }}>{error.text}</Text>
            {error.kind === "conflict" ? (
              <ActionButton label={L("最新を再読込", "Reload")} disabled={busy} onPress={() => void reload()} />
            ) : null}
          </View>
        ) : null}

        <Text accessibilityRole="header" style={[styles.section, { color: colors.fg.secondary }]}>
          {L(`承認待ち提案（${proposals.length}件）`, `Pending proposals (${proposals.length})`)}
        </Text>
        {proposals.length ? (
          proposals.map(proposal => (
            <ProposalCard
              key={proposal.proposalId}
              proposal={proposal}
              settings={settings}
              bots={bots}
              busy={disabled}
              japanese={japanese}
              L={L}
              onApprove={approveProposal}
            />
          ))
        ) : (
          <Text style={{ color: colors.fg.muted, fontSize: 13 }}>
            {L("承認待ちの提案はありません。Bot の Home チャットで設定変更を依頼できます。", "No pending proposals. Ask a Bot in its Home chat to propose a route change.")}
          </Text>
        )}

        <Text accessibilityRole="header" style={[styles.section, { color: colors.fg.secondary }]}>
          {L(`通信ルート（${settings.routes.length}件）`, `Routes (${settings.routes.length})`)}
        </Text>
        {settings.routes.length ? (
          settings.routes.map(route => (
            <View key={`${route.from}:${route.to}`} style={[styles.card, { backgroundColor: colors.bg.canvas, borderColor: colors.border.default }]}>
              <View style={styles.rowWrap}>
                <Text style={{ color: colors.fg.primary, fontWeight: "700", fontSize: 14 }}>
                  {botMessagingBotLabel(bots, route.from)} → {botMessagingBotLabel(bots, route.to)}
                </Text>
                {route.enabled ? (
                  <View style={[styles.badge, { backgroundColor: colors.accent.soft }]}>
                    <Text style={{ color: colors.accent.text, fontSize: 11, fontWeight: "700" }}>{L("有効", "Active")}</Text>
                  </View>
                ) : route.disabledBy === "operator" ? (
                  <View style={[styles.badge, { backgroundColor: colors.status.attentionBg }]}>
                    <ShieldCheck size={12} color={colors.status.attention} />
                    <Text style={{ color: colors.status.attention, fontSize: 11, fontWeight: "700" }}>
                      {L("停止 · operator保護", "Stopped · Protected (operator)")}
                    </Text>
                  </View>
                ) : (
                  <View style={[styles.badge, { backgroundColor: colors.bg.subtle }]}>
                    <Text style={{ color: colors.fg.secondary, fontSize: 11, fontWeight: "600" }}>
                      {L("停止中", "Stopped")} ({route.disabledBy ?? "bot"})
                    </Text>
                  </View>
                )}
              </View>
              <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>
                {L("用途", "Kinds")}: {route.kinds.join(", ")} · {route.allowReply ? L("返信許可", "Reply allowed") : L("返信なし", "No reply")}
                {route.replyLocked && !route.allowReply ? L(" · 返信禁止保護(operator)", " · Reply locked (operator)") : ""}
              </Text>
              <ActionButton
                label={route.enabled ? L("この方向を停止", "Stop") : L("再開", "Resume")}
                disabled={disabled}
                solid={!route.enabled}
                onPress={() => toggleRoute(route)}
              />
            </View>
          ))
        ) : (
          <Text style={{ color: colors.fg.muted, fontSize: 13 }}>
            {L("設定されたルートはありません（既定: deny）。", "No routes configured. Default action is deny.")}
          </Text>
        )}

        <Text accessibilityRole="header" style={[styles.section, { color: colors.fg.secondary }]}>
          {L("変更履歴", "Change history")}
        </Text>
        {changesQuery.isError ? (
          <Text style={{ color: colors.status.danger, fontSize: 13 }}>
            {L("変更履歴を読み込めませんでした。", "Could not load change history.")}
          </Text>
        ) : changes.length ? (
          changes.map(change => {
            const diff = diffBotMessagingDocuments(change.before, change.after);
            const canRevert = isBotMessageChangeRevertible(change, settings.revision);
            const isLatestDelete = change.newRevision === settings.revision && change.actorType === "delete";
            return (
              <View key={change.changeId} style={[styles.card, { backgroundColor: colors.bg.canvas, borderColor: colors.border.default }]}>
                <View style={styles.rowBetween}>
                  <Text style={{ color: colors.fg.primary, fontWeight: "700", fontSize: 14 }}>
                    Rev {change.previousRevision} → {change.newRevision}
                  </Text>
                  <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{workTime(change.createdAt, japanese)}</Text>
                </View>
                <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>
                  {botMessagingActorLabel(change.actorType, change.actorBotId, bots, japanese)} · {botMessagingDiffSummary(diff, japanese)}
                </Text>
                {canRevert ? (
                  <>
                    <Text style={{ color: colors.fg.muted, fontSize: 12 }}>
                      {L(
                        `取消すると rev ${change.previousRevision} の内容を新しい rev ${settings.revision + 1} として適用します（既配送メッセージは回収されません）。`,
                        `Revert restores rev ${change.previousRevision} as new rev ${settings.revision + 1}. Delivered messages are not recalled.`
                      )}
                    </Text>
                    <ActionButton
                      label={L("この変更を取り消す", "Revert")}
                      disabled={disabled}
                      onPress={() => revertChange(change)}
                      icon={<Undo2 size={14} color={colors.fg.primary} />}
                    />
                  </>
                ) : isLatestDelete ? (
                  <Text style={{ color: colors.fg.muted, fontSize: 12 }}>
                    {L("Bot 削除による変更は取り消せません。", "Bot deletion changes cannot be reverted.")}
                  </Text>
                ) : null}
              </View>
            );
          })
        ) : (
          <Text style={{ color: colors.fg.muted, fontSize: 13 }}>
            {L("変更履歴はまだありません。", "No route changes recorded yet.")}
          </Text>
        )}
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  sheetHeader: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  sheetTitle: { fontSize: 17, fontWeight: "700" },
  backBtn: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 6 },
  target: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  loading: { padding: 24 },
  scroll: { padding: 16, gap: 12 },
  section: { fontSize: 12, fontWeight: "600", paddingTop: 6 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 14, gap: 8 },
  rowWrap: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  actionRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  badge: { flexDirection: "row", alignItems: "center", gap: 4, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 3 },
  diffList: { gap: 4 },
  diffLine: { fontSize: 12, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8, fontFamily: "monospace" },
  conflictBox: { flexDirection: "row", alignItems: "center", gap: 6, padding: 8, borderRadius: 8 },
  button: {
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6
  }
});
