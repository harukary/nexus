import React, { useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { Plus } from "lucide-react-native";
import { groupPages } from "@nexus/client/pages";
import { useAuth } from "../../state/authStore";
import { useScreenActive } from "../../state/screenActivity";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { PageGroupRows, PagesEmpty, PageSearch } from "./PageRows";
import { openPage, openPageFolders, useHostPages } from "./pageQueries";

/** Pages of every Project on every registered host. */
export function PagesScreen() {
  const { hosts } = useAuth();
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const results = useHostPages(hosts, useScreenActive());
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try { await Promise.all(results.map((result) => result.refetch())); } finally { setRefreshing(false); }
  };
  const groups = results
    .flatMap(({ host, projects }) => groupPages(projects, query).map((group) => ({ host, group })))
    .sort((a, b) => b.group.latestMs - a.group.latestMs);
  const usable = results.some((result) => result.state === "ready");
  return <View style={{ flex: 1, backgroundColor: colors.bg.canvas }}>
    <PageSearch value={query} onChange={setQuery}>
      <Pressable accessibilityRole="button" accessibilityLabel={L("フォルダを追加", "Add folder…")} accessibilityState={{ disabled: !usable }} disabled={!usable}
        onPress={() => openPageFolders()} style={styles.action}>
        <Plus size={22} color={usable ? colors.accent.text : colors.fg.muted} />
      </Pressable>
    </PageSearch>
    <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={{ paddingBottom: 24 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={colors.fg.secondary} />}>
      {groups.map(({ host, group }) => <PageGroupRows key={`${host.profile.serverId}:${group.projectId}`} heading group={group}
        hostName={hosts.length > 1 ? host.profile.displayName : undefined}
        onOpen={(page) => openPage(host.profile.serverId, page, page.title)}
        onManage={() => openPageFolders({ serverId: host.profile.serverId, projectId: group.projectId })} />)}
      {results.map(({ host, state }) => state === "unreachable" || state === "unsupported" ? <Text key={host.profile.serverId} style={[styles.note, { color: colors.fg.secondary }]}>
        {`${host.profile.displayName} · ${state === "unreachable" ? L("接続できません", "Can't connect") : L("Pages を使うにはホストを更新してください", "Update this host to use Pages")}`}
      </Text> : null)}
      {results.some((result) => result.state === "loading") ? <ActivityIndicator accessibilityLabel={L("読み込み中", "Loading pages")} color={colors.fg.secondary} style={{ margin: 24 }} /> : null}
      {usable && !groups.length ? query.trim()
        ? <Text style={[styles.note, { color: colors.fg.secondary }]}>{L("一致するページがありません", "No matching pages")}</Text>
        : <PagesEmpty onAdd={() => openPageFolders()} /> : null}
    </ScrollView>
  </View>;
}

const styles = StyleSheet.create({
  action: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  note: { paddingHorizontal: 16, paddingVertical: 14, fontSize: 13 }
});
