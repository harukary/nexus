import { BackendIcon, BackendName } from "./BackendIcon";
import React, { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Check, Search, X } from "lucide-react-native";
import {
  BACKEND_DISPLAY_ORDER,
  type AiSettingsState, type BackendKind, type ReasoningEffort, type UsageWindow
} from "@nexus/client/types";
import { useAuth } from "../state/authStore";
import { useTheme } from "../theme";
import { useI18n } from "../i18n/I18nProvider";
import { BottomSheetModal } from "./BottomSheetModal";
import { QuotaGauge, ResetText } from "./QuotaIndicator";
import { useKeyboardVisible } from "./keyboard";
import { groupUsageWindows, usageEntryForDisplay } from "../utils/usageGroups";
import { usageEntryFromQuery, usageQueryOptions } from "../utils/usageQueries";

type Draft = { model: string | null; effort: ReasoningEffort | null };
const DEFAULT_DRAFT: Draft = { model: null, effort: null };

function QuotaCell({ window, now, missing }: { window: UsageWindow | null; now: number; missing: string }) {
  const { theme: { colors } } = useTheme();
  return <View style={styles.quotaCell}>
    {window ? <>
      <QuotaGauge window={window} />
      <ResetText window={window} now={now} countdownOnly />
    </> : <Text style={{ fontSize: 11, color: colors.fg.muted, textAlign: "center" }}>{missing}</Text>}
  </View>;
}

export function AiSettingsSheet({
  visible, onClose, currentSettings, configuredBackends, runningBackend, onApply, saving,
}: {
  visible: boolean;
  onClose: () => void;
  currentSettings: AiSettingsState | null;
  configuredBackends: BackendKind[];
  runningBackend: BackendKind | null;
  onApply: (next: { expectedRevision: number; backend: BackendKind; model: string | null; reasoningEffort: ReasoningEffort | null }) => Promise<void>;
  saving: boolean;
}) {
  const { apiClient, activeProfile, hosts } = useAuth();
  const host=hosts.find(h=>h.client===apiClient&&h.profile.serverId===activeProfile?.serverId&&h.profile.deviceId===activeProfile.deviceId);
  const { theme: { colors, radius } } = useTheme();
  const { t, locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const { height, fontScale } = useWindowDimensions();
  const keyboardVisible = useKeyboardVisible();
  const availableBackends = BACKEND_DISPLAY_ORDER.filter(b => configuredBackends.includes(b));
  const currentBackend = currentSettings?.effective.backend;
  const initialBackend = currentBackend && availableBackends.includes(currentBackend) ? currentBackend : availableBackends[0] ?? "codex";
  const [baseRevision]=useState(currentSettings?.revision);
  const revisionChanged=currentSettings?.revision!==baseRevision;
  const [backend, setBackend] = useState<BackendKind>(initialBackend);
  const [drafts, setDrafts] = useState<Partial<Record<BackendKind, Draft>>>(() => ({
    [initialBackend]: initialBackend === currentBackend ? { model: currentSettings?.effective.model ?? null, effort: currentSettings?.effective.reasoningEffort ?? null } : DEFAULT_DRAFT,
  }));
  const { model, effort } = drafts[backend] ?? DEFAULT_DRAFT;
  const changeDraft = (next: Draft) => setDrafts(previous => ({ ...previous, [backend]: next }));
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [visible]);

  const modelsQuery = useQuery({
    queryKey: ["models", activeProfile?.serverId, backend, activeProfile?.deviceId],
    enabled: visible && Boolean(apiClient),
    queryFn: ({ signal }) => apiClient!.getModels(backend, signal),
  });
  const usage = useQueries({
    queries: availableBackends.map(b => usageQueryOptions(host, b, visible)),
  });
  const models = modelsQuery.data?.data ?? [];
  const selectedModel = model ? models.find(m => m.model === model) : models.find(m => m.isDefault) ?? models[0];
  const efforts = selectedModel?.reasoningEfforts ?? [];
  const selectedEffort = efforts.some(e => e.reasoningEffort === effort) ? effort : null;
  const modelUnavailable = Boolean(model && modelsQuery.data && !selectedModel);
  const canApply = Boolean(apiClient && currentSettings && baseRevision!==undefined && !revisionChanged && modelsQuery.data && !saving && !modelUnavailable && availableBackends.includes(backend));
  const filtered = models.filter(m => !search.trim() || (m.name + " " + m.model).toLowerCase().includes(search.trim().toLowerCase()));
  const providers = availableBackends.map((b, i) => {
    const query = usage[i]!;
    const entry = usageEntryForDisplay(usageEntryFromQuery(b,query,Boolean(host?.client)),now);
    const groups = groupUsageWindows(b, entry?.windows ?? []);
    return { b, query, entry, groups };
  });
  const estimatedRows = providers.reduce((n, p) => n + p.groups.reduce((sum, g) => sum + 1 + g.other.length, 0), 0);
  // On short screens or many quota pools, keep the whole upper region scrollable instead
  // of squeezing the model list to zero height. The effort and Apply always stay fixed.
  const fixedTop = !keyboardVisible && height >= 765 && fontScale <= 1.15 && estimatedRows <= 5;
  const labelStyle = { fontSize: 12, fontWeight: "600" as const, color: colors.fg.secondary };
  const backendPicker = <View style={{ gap: 3 }}>
    {runningBackend && runningBackend !== backend ? (
      <View style={[styles.notice, { backgroundColor: colors.status.attentionBg, borderRadius: radius.sm }]}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <BackendName backend={runningBackend} size={14} style={{ color: colors.status.attention, fontSize: 12 }} />
          <Text style={{ color: colors.status.attention, fontSize: 12 }}>→</Text>
          <BackendName backend={backend} size={14} style={{ color: colors.status.attention, fontSize: 12 }} />
          <Text style={{ color: colors.status.attention, fontSize: 12 }}>· {L("次のターンに適用", "Applies next turn")}</Text>
        </View>
      </View>
    ) : null}
    <View style={styles.providerRow}>
      <Text style={[labelStyle, styles.providerName]}>Backend</Text>
      <Text style={[labelStyle, styles.quotaHeading]}>5-hour</Text>
      <Text style={[labelStyle, styles.quotaHeading]}>Weekly</Text>
    </View>
    {!providers.length ? <Text style={{ color: colors.fg.muted, fontSize: 12 }}>{t("aiNoBackends")}</Text> : null}
    {providers.map(({ b, query, entry, groups }) => {
      const active = backend === b;
      const stale = Boolean(entry?.available&&entry.error&&entry.windows.length);
      const missing = query.isLoading ? L("取得中", "Loading")
        : entry?.available ? L("未報告", "Not reported")
        : L("取得不可", "Unavailable");
      return <Pressable key={b} accessibilityRole="radio" accessibilityState={{ checked: active, disabled: saving }} disabled={saving}
        onPress={() => { setBackend(b); setSearch(""); setSearchOpen(false); }}
        style={[styles.provider, { borderColor: active ? colors.accent.border : colors.border.subtle, backgroundColor: active ? colors.accent.soft : "transparent", borderRadius: radius.sm }]}>
        {groups.map((group, i) => {
          const matching = active && Boolean(group.id && selectedModel?.quotaGroupId === group.id);
          return <View key={group.id ?? group.name + i} style={{ gap: 1 }}>
            <View style={styles.providerRow}>
              <View style={styles.providerName}>
                {i === 0 ? <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                  <BackendIcon backend={b} size={20} />
                  {active ? <Check size={13} color={colors.accent.text} /> : null}
                </View> : null}
                {group.name ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Text style={{ color: matching ? colors.accent.text : colors.fg.secondary, fontWeight: matching ? "700" : "400", fontSize: 11 }}>{group.name}</Text>
                    {matching ? <Check size={11} color={colors.accent.text} /> : null}
                  </View>
                ) : null}
                {i === 0 && stale ? <Text style={{ color: colors.status.attention, fontSize: 12 }}>{L("前回取得値", "Last known")}</Text> : null}
              </View>
              <QuotaCell window={group.fiveHour} now={now} missing={missing} />
              <QuotaCell window={group.weekly} now={now} missing={missing} />
            </View>
            {group.other.map((window, index) => <View key={window.bucketId ?? index} style={styles.otherQuota}>
              <Text style={{ flex: 1, color: colors.fg.secondary, fontSize: 11 }}>{window.label}</Text>
              <QuotaGauge window={window} />
              <View style={{ width: 84 }}><ResetText window={window} now={now} countdownOnly /></View>
            </View>)}
          </View>;
        })}
      </Pressable>;
    })}
    <Text style={{ color: colors.fg.muted, fontSize: 12 }}>{L("残量 · リセットまでの時間", "Remaining · Time until reset")}</Text>
  </View>;

  const modelHeader = <View style={{ gap: 5 }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
      <Text style={labelStyle}>Model</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={L("モデルを検索", "Search models")}
        onPress={() => { setSearchOpen(v => !v); setSearch(""); }} style={styles.iconButton}>
        {searchOpen ? <X size={18} color={colors.fg.secondary} /> : <Search size={18} color={colors.fg.secondary} />}
      </Pressable>
    </View>
    {searchOpen ? <TextInput autoFocus value={search} onChangeText={setSearch} placeholder={L("モデルを検索", "Search models")}
      placeholderTextColor={colors.fg.muted} autoCapitalize="none" autoCorrect={false}
      style={{ color: colors.fg.primary, backgroundColor: colors.bg.subtle, borderRadius: radius.sm, minHeight: 44, paddingHorizontal: 10 }} /> : null}
  </View>;
  const footer = <View style={{ gap: 8 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, justifyContent: "space-between" }}>
      <Text style={labelStyle}>Reasoning Effort</Text>
      <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.fg.muted, fontSize: 11 }}>{selectedModel?.name ?? L("既定モデル", "Default model")}</Text>
    </View>
    <View style={styles.efforts}>
      {[null, ...efforts.map(e => e.reasoningEffort)].map(value => {
        const active = selectedEffort === value;
        return <Pressable key={value ?? "default"} accessibilityRole="radio" accessibilityState={{ selected: active, disabled: saving || !modelsQuery.data }} disabled={saving || !modelsQuery.data}
          onPress={() => changeDraft({ model, effort: value })}
          style={[styles.effort, { borderColor: active ? colors.accent.solid : colors.border.subtle, backgroundColor: active ? colors.accent.solid : colors.bg.subtle, borderRadius: radius.sm }]}>
          <Text style={{ color: active ? colors.fg.onAccent : colors.fg.primary, fontSize: 12, fontWeight: "600" }}>{value ?? "Default"}</Text>
        </Pressable>;
      })}
    </View>
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canApply, busy: saving }} disabled={!canApply}
      onPress={()=>{if(canApply&&baseRevision!==undefined)void onApply({expectedRevision:baseRevision,backend,model,reasoningEffort:selectedEffort});}}
      style={({ pressed }) => [styles.apply, { backgroundColor: colors.accent.solid, borderRadius: radius.pill, opacity: !canApply ? 0.5 : pressed ? 0.85 : 1 }]}>
      {saving ? <ActivityIndicator color={colors.fg.onAccent} /> : <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 15 }}>{t("apply")}</Text>}
    </Pressable>
  </View>;

  return <BottomSheetModal visible={visible} title={t("aiSettings")} onClose={() => { if (!saving) onClose(); }}
    expanded tall fixedTop={fixedTop ? <>{backendPicker}{modelHeader}</> : undefined} footer={footer}>
    {revisionChanged?<Text accessibilityRole="alert" style={{color:colors.status.attention,fontSize:13}}>
      {L("設定が変更されました。閉じて現在の設定を開き直してください。","Settings changed. Close and reopen the current settings.")}
    </Text>:null}
    {!fixedTop ? <>{backendPicker}{modelHeader}</> : null}
    {modelsQuery.isLoading ? <ActivityIndicator color={colors.fg.secondary} /> :
      modelsQuery.isError && !modelsQuery.data ? <Pressable onPress={() => void modelsQuery.refetch()} style={{ paddingVertical: 12 }}>
        <Text style={{ color: colors.status.danger }}>{t("loadFailed")} · {t("retry")}</Text>
      </Pressable> : <>
        {modelUnavailable ? <Text accessibilityRole="alert" style={{ color: colors.status.attention, fontSize: 13 }}>{t("modelUnavailable", { model: model ?? "" })}</Text> : null}
        {models.length === 0 ? <Pressable accessibilityRole="radio" accessibilityState={{ selected: model === null }} onPress={() => changeDraft(DEFAULT_DRAFT)} style={styles.modelRow}>
          <Text style={{ color: colors.fg.primary, fontSize: 14 }}>{L("既定モデル", "Default model")}</Text>
          {model === null ? <Check size={18} color={colors.accent.text} /> : null}
        </Pressable> : filtered.length === 0 ? <Text style={{ color: colors.fg.muted, fontSize: 13 }}>{t("noSearchResults")}</Text> :
        <View>{filtered.map(entry => {
          const active = (model ?? selectedModel?.model) === entry.model;
          return <Pressable key={entry.model} accessibilityRole="radio" accessibilityState={{ selected: active, disabled: saving }} disabled={saving}
            onPress={() => changeDraft({ model: entry.model, effort: entry.reasoningEfforts.some(e => e.reasoningEffort === effort) ? effort : null })}
            style={[styles.modelRow, { borderBottomColor: colors.border.subtle, backgroundColor: active ? colors.accent.soft : "transparent", borderRadius: radius.sm }]}>
            <Text style={{ flex: 1, color: colors.fg.primary, fontSize: 14, fontWeight: active ? "600" : "400" }}>{entry.name}</Text>
            {entry.isDefault ? <Text style={{ color: colors.fg.muted, fontSize: 11 }}>Default</Text> : null}
            {active ? <Check size={18} color={colors.accent.text} /> : null}
          </Pressable>;
        })}</View>}
      </>}
  </BottomSheetModal>;
}

const styles = StyleSheet.create({
  notice: { padding: 8 },
  provider: { borderWidth: StyleSheet.hairlineWidth, paddingVertical: 2 },
  providerRow: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8 },
  providerName: { flex: 1.2, minWidth: 0, gap: 1 },
  quotaHeading: { flex: 1, textAlign: "center" },
  quotaCell: { flex: 1, minWidth: 0, minHeight: 54, justifyContent: "center", alignItems: "center", gap: 1 },
  otherQuota: { flexDirection: "row", alignItems: "center", paddingHorizontal: 8, gap: 8 },
  iconButton: { minWidth: 44, minHeight: 36, justifyContent: "center", alignItems: "center" },
  modelRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 10, minHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth },
  efforts: { flexDirection: "row", flexWrap: "wrap", gap: 4 },
  effort: { minHeight: 36, minWidth: 44, borderWidth: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 9, paddingVertical: 5 },
  apply: { minHeight: 48, alignItems: "center", justifyContent: "center" },
});
