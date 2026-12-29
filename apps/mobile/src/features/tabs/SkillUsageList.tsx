import React, { useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SharedSkillMode } from "@nexus/client/types";
import { formatByteSize, type SkillUsageAnalyticsItem, type UsageAnalyticsRange } from "@nexus/client/usageAnalytics";
import type { HostConnection } from "../../state/authStore";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { SkillModeDropdown } from "../skills/SkillModeDropdown";

type Filter = "all" | "zero" | "rare";

export function SkillUsageList({ host, active, range, queryKey }: {
  host: HostConnection; active: boolean; range: UsageAnalyticsRange; queryKey: readonly unknown[];
}) {
  const { theme: { colors, radius } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<Filter>("all");
  const [saving, setSaving] = useState<string | null>(null);
  const skills = useQuery({
    queryKey: [...queryKey, range],
    enabled: active && Boolean(host.client),
    queryFn: () => host.client!.listSkillUsageAnalytics({ range }),
    staleTime: 30_000,
    retry: false
  });
  const data = skills.data;

  const changeMode = async (item: SkillUsageAnalyticsItem, mode: SharedSkillMode) => {
    if (!host.client || !data?.catalogRevision || !item.packageId) return;
    setSaving(item.packageId);
    try {
      const result = await host.client.updateSharedSkill(item.packageId, { expectedRevision: data.catalogRevision, mode });
      if (!result.lifecycle.published) Alert.alert(L("反映できませんでした", "Not published"), L("保存されましたが配布に失敗しました。", "Saved, but publication failed."));
    } catch {
      Alert.alert(L("変更できませんでした", "Could not change the mode"), L("更新してから再試行してください。", "Refresh and try again."));
    } finally {
      await queryClient.invalidateQueries({ queryKey });
      setSaving(null);
    }
  };

  const secondary = { fontSize: 12, color: colors.fg.secondary };
  const warning = skills.isError ? (
    <View style={{ gap: 4 }}>
      <Text style={secondary}>{data
        ? L("更新に失敗しました。前回の結果を表示しています。", "Refresh failed. Showing previously loaded data.")
        : L("Skill の利用状況を取得できません。", "Skill usage unavailable.")}</Text>
      <Pressable accessibilityRole="button" onPress={() => void skills.refetch()}>
        <Text style={{ ...secondary, color: colors.accent.text }}>{L("再試行", "Retry")}</Text>
      </Pressable>
    </View>
  ) : null;
  if (!data) return warning ?? <Text style={secondary}>{L("読み込み中…", "Loading…")}</Text>;
  const tax = data.catalogTax;
  const items = data.items.filter(item => filter === "all" || item.flags.includes(filter === "zero" ? "zero_use" : "rare_use"));
  const filters: readonly [Filter, string][] = [["all", L("すべて", "All")], ["zero", L("観測なし", "None observed")], ["rare", L("低頻度", "Rare")]];
  return <View style={{ gap: 8 }}>
    {warning}
    <Text style={secondary}>
      {L(`自動 Skill ${tax.autoSkillCount}件の説明文は合計 ${formatByteSize(tax.totalAutoFrontmatterBytes)}。観測なし ${tax.zeroUseAutoCount}件、低頻度 ${tax.rareAutoCount}件。`,
        `${tax.autoSkillCount} auto Skills list ${formatByteSize(tax.totalAutoFrontmatterBytes)} of descriptions. None observed: ${tax.zeroUseAutoCount}, rare: ${tax.rareAutoCount}.`)}
    </Text>
    <Text style={secondary}>
      {L("選択期間に記録された読み込み・明示指定・参照の件数です。古い履歴や記録対象外の操作は集計できず、観測なしでも利用されている場合があります。",
        "Counts reflect recorded reads, explicit mentions and references in the selected period. Older history and untracked actions can be missing, so zero observations may still include actual use.")}
    </Text>
    <View style={styles.filters}>
      {filters.map(([id, label]) => <Pressable key={id} accessibilityRole="button" accessibilityState={{ selected: filter === id }} onPress={() => setFilter(id)}
        style={[styles.filter, { borderRadius: radius.pill, backgroundColor: filter === id ? colors.accent.soft : colors.bg.subtle }]}>
        <Text style={{ fontSize: 12, color: filter === id ? colors.accent.text : colors.fg.secondary }}>{label}</Text>
      </Pressable>)}
    </View>
    {items.map(item => <View key={item.packageId ?? item.name} style={[styles.row, { borderBottomColor: colors.border.subtle }]}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ fontSize: 15, fontWeight: "600", color: colors.fg.primary }}>{item.name}</Text>
        <Text style={secondary}>{L(`読込 ${item.readCount} ・指定 ${item.explicitCount} ・参照 ${item.referenceReadCount}`, `${item.readCount} reads · ${item.explicitCount} mentions · ${item.referenceReadCount} references`)}</Text>
        <Text style={{ fontSize: 11, color: colors.fg.muted }}>{item.scope}{item.totalBytes === null ? "" : ` · SKILL.md ${formatByteSize(item.totalBytes)}`}</Text>
      </View>
      {item.mode ? <SkillModeDropdown skill={{ name: item.name, mode: item.mode }} disabled={!item.mutable || saving !== null}
        saving={saving === item.packageId} onChange={mode => void changeMode(item, mode)} /> : null}
    </View>)}
    {items.length === 0 ? <Text style={secondary}>{L("該当するSkillはありません。", "No Skills match this filter.")}</Text> : null}
  </View>;
}

const styles = StyleSheet.create({
  filters: { flexDirection: "row", gap: 6 },
  filter: { minHeight: 44, justifyContent: "center", paddingHorizontal: 14 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth }
});
