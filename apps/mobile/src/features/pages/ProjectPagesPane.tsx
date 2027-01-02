import React, { useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { FolderCog } from "lucide-react-native";
import { groupPages } from "@nexus/client/pages";
import { useAuth } from "../../state/authStore";
import { useScreenActive } from "../../state/screenActivity";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { CLIENT_INFO_STALE_MS } from "../../utils/pollingPolicy";
import { ProjectAddButton } from "../project-add/ProjectAddControls";
import { PageGroupRows, PagesEmpty, PageSearch } from "./PageRows";
import { openPage, openPageFolders, PAGES_POLL_MS, pagesKey } from "./pageQueries";

/** Project › Files › Pages. */
export function ProjectPagesPane({ projectId, visible }: { projectId: string; visible: boolean }) {
  const { apiClient, activeProfile } = useAuth();
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const active = useScreenActive() && visible;
  const serverId = activeProfile?.serverId ?? "", deviceId = activeProfile?.deviceId ?? "";
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const info = useQuery({ queryKey: ["client-info", serverId, deviceId], enabled: Boolean(apiClient && active), staleTime: CLIENT_INFO_STALE_MS,
    queryFn: ({ signal }) => apiClient!.getClientInfo(signal) });
  const supported = info.data?.capabilities.pages === true;
  const pages = useQuery({ queryKey: [...pagesKey(serverId, deviceId), "project", projectId], enabled: Boolean(apiClient && active && supported), retry: false,
    refetchInterval: active ? PAGES_POLL_MS : false, queryFn: ({ signal }) => apiClient!.listProjectPages(projectId, signal) });
  const manage = () => openPageFolders({ serverId, projectId });
  const group = groupPages(pages.data ? [pages.data] : [], query)[0];
  const note = (text: string) => <Text style={[styles.note, { color: colors.fg.secondary }]}>{text}</Text>;
  if (info.data && !supported) return note(L("Pages を使うにはホストを更新してください", "Update this host to use Pages"));
  if (!pages.data) {
    return pages.isError || info.isError || !apiClient ? <View style={{ padding: 16, gap: 12 }}>
      <Text style={{ fontSize: 14, color: colors.fg.secondary }}>{L("接続できません", "Can't connect")}</Text>
      <ProjectAddButton secondary label={L("再試行", "Retry")} onPress={() => void (supported ? pages.refetch() : info.refetch())} />
    </View> : <ActivityIndicator accessibilityLabel={L("読み込み中", "Loading pages")} color={colors.fg.secondary} style={{ margin: 24 }} />;
  }
  return <View style={{ flex: 1 }}>
    <PageSearch value={query} onChange={setQuery}>
      <Pressable accessibilityRole="button" accessibilityLabel={L("ページフォルダ", "Page folders…")} onPress={manage} style={styles.action}><FolderCog size={20} color={colors.fg.primary} /></Pressable>
    </PageSearch>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }} refreshControl={<RefreshControl refreshing={refreshing} tintColor={colors.fg.secondary}
      onRefresh={() => { setRefreshing(true); void pages.refetch().finally(() => setRefreshing(false)); }} />}>
      {group ? <PageGroupRows group={group} onOpen={(page) => openPage(serverId, page, page.title)} />
        : query.trim() ? note(L("一致するページがありません", "No matching pages")) : <PagesEmpty onAdd={manage} />}
    </ScrollView>
  </View>;
}

const styles = StyleSheet.create({
  action: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  note: { padding: 16, fontSize: 14 }
});
