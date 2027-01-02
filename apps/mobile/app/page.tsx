import React, { useMemo, useState } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { MoreHorizontal, RefreshCw } from "lucide-react-native";
import { NexusApiError } from "@nexus/client/client";
import { buildPageDocument, isAllowedPageViewerUrl, parsePageViewerLink, type PageViewerLink } from "@nexus/client/htmlPreview";
import { resolvePageHref } from "@nexus/client/pages";
import { formatListTime } from "@nexus/client/time";
import { BottomSheetModal } from "../src/components/BottomSheetModal";
import { ProjectAddButton, ProjectAddRow } from "../src/features/project-add/ProjectAddControls";
import { PageScreenHeader } from "../src/features/pages/PageScreenHeader";
import { openPage, openPageFolders, pagesKey } from "../src/features/pages/pageQueries";
import { useAuth } from "../src/state/authStore";
import { useI18n } from "../src/i18n/I18nProvider";
import { MONO_FONT_FAMILY, useTheme } from "../src/theme";

/** Shows one page with scripts and requests disabled. Clicked links are handled by the app, never by the WebView. */
export default function PageRoute() {
  const { serverId = "", projectId = "", rootId = "primary", path = "", title } = useLocalSearchParams<{ serverId: string; projectId: string; rootId: string; path: string; title?: string }>();
  const router = useRouter(), insets = useSafeAreaInsets();
  const { hosts } = useAuth();
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const [source, setSource] = useState(false), [menu, setMenu] = useState(false);
  const host = hosts.find((item) => item.profile.serverId === serverId);
  const page = useQuery({
    queryKey: [...pagesKey(serverId, host?.profile.deviceId ?? ""), "content", projectId, rootId, path],
    enabled: Boolean(host?.client && projectId && path), retry: false,
    queryFn: ({ signal }) => host!.client!.readPage({ projectId, rootId, path }, signal)
  });
  const data = page.data;
  const html = useMemo(() => data ? buildPageDocument(data.html, "mobile") : "", [data?.html]);
  const followLink = async ({ href, externalUrl }: PageViewerLink) => {
    try {
      if (externalUrl) return void await Linking.openURL(externalUrl);
      // Only relative links depend on where the site root is.
      const folders = href.startsWith("nexus:") ? [] : (await host!.client!.listProjectPages(projectId)).folders;
      const target = resolvePageHref(href, { projectId, rootId, path }, folders);
      if (target) openPage(serverId, target);
      else Alert.alert(L("このリンクは Pages で開けません", "This link cannot be opened in Pages."));
    } catch {
      Alert.alert(L("リンクを開けません", "Unable to open this link."));
    }
  };
  const notes = data ? [
    data.hasScripts ? L("スクリプトは実行されません", "Scripts are not run") : "",
    data.missingAssets ? L(`${data.missingAssets} 件のファイルを読み込めません`, `${data.missingAssets} file${data.missingAssets === 1 ? "" : "s"} could not be loaded`) : "",
    data.externalAssets ? L("外部コンテンツは読み込みません", "External content is not loaded") : ""
  ].filter(Boolean) : [];
  const code = page.error instanceof NexusApiError ? page.error.code : undefined;
  const problem = !host?.client || page.error instanceof NexusApiError && page.error.kind === "network" ? L("接続できません", "Can't connect")
    : code === "page_not_found" || code === "not_found" ? L("ページがないか、フォルダが Pages に追加されていません", "This page is gone, or its folder is not added to Pages.")
    : code === "file_too_large" ? L("大きすぎるため表示できません", "This page is too large to show.")
    : L("ページを開けません", "Unable to open this page.");
  return <View style={{ flex: 1, backgroundColor: colors.bg.canvas, paddingTop: insets.top }}>
    <PageScreenHeader title={data?.title ?? title ?? path.split("/").at(-2) ?? path} onBack={() => router.canGoBack() ? router.back() : router.replace("/(tabs)")}
      subtitle={page.isError && data ? L("再読み込みできませんでした", "Could not reload this page") : data ? [data.projectName, formatListTime(new Date(data.mtimeMs).toISOString()), ...notes].join(" · ") : undefined}>
      <Pressable accessibilityRole="button" accessibilityLabel={L("再読み込み", "Reload page")} accessibilityState={{ busy: page.isFetching }} disabled={page.isFetching || !host?.client} onPress={() => void page.refetch()} style={styles.action}>
        {page.isFetching ? <ActivityIndicator size="small" color={colors.fg.secondary} /> : <RefreshCw size={19} color={colors.fg.primary} />}
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={L("その他", "More")} onPress={() => setMenu(true)} style={styles.action}><MoreHorizontal size={21} color={colors.fg.primary} /></Pressable>
    </PageScreenHeader>
    {!data ? page.isError || !host?.client ? <View style={{ padding: 24, gap: 16 }}>
      <Text style={{ textAlign: "center", fontSize: 14, lineHeight: 21, color: colors.fg.secondary }}>{problem}</Text>
      {host?.client ? <ProjectAddButton secondary label={L("再試行", "Retry")} onPress={() => void page.refetch()} /> : null}
    </View> : <ActivityIndicator accessibilityLabel={L("読み込み中", "Loading page")} color={colors.fg.secondary} style={{ marginTop: 48 }} />
    : source ? <ScrollView contentContainerStyle={{ padding: 14, paddingBottom: 14 + insets.bottom }}>
      <Text selectable style={{ fontFamily: MONO_FONT_FAMILY, fontSize: 12, lineHeight: 18, color: colors.fg.primary }}>{data.source}</Text>
    </ScrollView>
    : <WebView
      style={{ flex: 1, backgroundColor: "#ffffff" }}
      containerStyle={{ paddingBottom: insets.bottom }}
      source={{ html, baseUrl: "about:blank" }}
      // Every URL must reach the handler: the WebView hands unlisted ones to the system by itself.
      originWhitelist={["*"]}
      onShouldStartLoadWithRequest={(request) => {
        const link = parsePageViewerLink(request.url);
        if (link) void followLink(link);
        return !link && isAllowedPageViewerUrl(request.url);
      }}
      javaScriptEnabled={false}
      domStorageEnabled={false}
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      allowsLinkPreview={false}
      incognito
      mixedContentMode="never"
      setSupportMultipleWindows={false}
    />}
    <BottomSheetModal visible={menu} title={data?.title ?? title ?? "Page"} onClose={() => setMenu(false)}>
      <ProjectAddRow label={source ? L("ページを表示", "Show page") : L("ソースを表示", "Show source")} disabled={!data} onPress={() => { setSource((value) => !value); setMenu(false); }} />
      <ProjectAddRow label={L("ページフォルダ", "Page folders…")} disabled={!host?.client} onPress={() => { setMenu(false); openPageFolders({ serverId, projectId }); }} />
    </BottomSheetModal>
  </View>;
}

const styles = StyleSheet.create({ action: { width: 48, height: 48, alignItems: "center", justifyContent: "center" } });
