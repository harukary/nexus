import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { BACKEND_LABELS } from "@nexus/client/types";
import { formatMonthDayTime } from "@nexus/client/time";
import { useQuery } from "@tanstack/react-query";
import { lastReportedQuotaWork, quotaRecoveryWorkCursor, type ThreadQuotaStop } from "../../../../packages/client/src/usageRecovery";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { useI18n } from "../../i18n/I18nProvider";
import { useAuth } from "../../state/authStore";
import { useTheme } from "../../theme";

export function QuotaStopNotice({ stop, onReviewHistory, onChooseModel, onOpenDashboard }: {
  stop: ThreadQuotaStop;
  onReviewHistory: () => void;
  onChooseModel?: () => void;
  onOpenDashboard?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { apiClient, activeProfile } = useAuth();
  const group = stop.recentWork;
  const work = useQuery({
    queryKey: ["quota-work", activeProfile?.serverId, activeProfile?.deviceId, stop.conversationId, stop.failureMessageId, group?.lastId, group?.revision],
    enabled: open && !!apiClient && !!group,
    queryFn: ({ signal }) => apiClient!.getTimelineWork(stop.conversationId, quotaRecoveryWorkCursor(group!), signal),
    retry: false
  });
  const lastWork = work.data ? lastReportedQuotaWork(stop, work.data.messages) : null;
  const { locale } = useI18n();
  const { theme: { colors } } = useTheme();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const title = L("利用上限に達したため停止", "Stopped by usage quota");
  const provider = BACKEND_LABELS[stop.backend].full;
  const detailStyle = { color: colors.fg.primary, fontSize: 14 };
  const actionStyle = { color: colors.accent.text, fontWeight: "600" as const };

  return <>
    <Pressable accessibilityRole="button" onPress={() => setOpen(true)}
      style={{ paddingVertical: 10, paddingHorizontal: 16, backgroundColor: colors.status.attentionBg }}>
      <Text style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "600" }}>{title} · {provider}</Text>
    </Pressable>
    {open && <BottomSheetModal visible title={title} onClose={() => setOpen(false)}>
      <View style={{ gap: 12 }}>
        <Text style={detailStyle}>{[provider, stop.model].filter(Boolean).join(" · ")}</Text>
        {stop.resetAt && <Text style={detailStyle}>
          {L("プロバイダーが案内したリセット時刻（現地時刻）", "Provider-reported reset (local time)")} · {formatMonthDayTime(stop.resetAt)}
        </Text>}
        <Text style={detailStyle}>
          <Text style={{ fontWeight: "600" }}>{L("最後に完了を確認したターン", "Last confirmed turn")} · </Text>
          {stop.lastCompletedAt ? formatMonthDayTime(stop.lastCompletedAt) :
            L("参照できる履歴に完了済みのターンはありません。", "No completed turn in the available history.")}
          {" "}{L("個々の操作の完了記録は作業ログで確認できます。", "Check the work log for individual operations reported complete.")}
        </Text>
        {lastWork && <Text style={detailStyle}>
          <Text style={{ fontWeight: "600" }}>{L("直近の作業ログで確認した完了操作", "Latest completion in recent work log")} · </Text>{lastWork}
        </Text>}
        <Text style={detailStyle}>
          <Text style={{ fontWeight: "600" }}>{L("未完了・未確認", "Incomplete or unknown")} · </Text>
          {L("停止したターンは未完了です。履歴からファイル、添付、残っている成果物を確認し、外部操作はやり直す前に実行先で結果を確認してください。",
            "The stopped turn is incomplete. Check files, attachments and surviving artifacts in history, and verify external actions at their destination before repeating them.")}
        </Text>
        <Text style={detailStyle}>
          {L("利用枠が戻ってから手動で続けるか、AI 設定で利用可能なモデルやプロバイダーを選んでから、残りの作業を送信してください。",
            "Continue manually when quota is available, or choose an available model or provider in AI settings before sending the remaining work.")}
        </Text>
        <Pressable accessibilityRole="button" onPress={() => { setOpen(false); onReviewHistory(); }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={actionStyle}>{L("履歴を確認", "Review history")}</Text>
        </Pressable>
        {onChooseModel && <Pressable accessibilityRole="button" onPress={() => { setOpen(false); onChooseModel(); }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={actionStyle}>{L("モデルやプロバイダーを選ぶ", "Choose model or provider")}</Text>
        </Pressable>}
        {onOpenDashboard && <Pressable accessibilityRole="button" onPress={() => { setOpen(false); onOpenDashboard(); }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={actionStyle}>{L("ダッシュボードで他のスレッドを見る", "Other threads in Dashboard")}</Text>
        </Pressable>}
      </View>
    </BottomSheetModal>}
  </>;
}
