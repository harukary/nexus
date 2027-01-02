import React, { useCallback, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowUp, Folder, Trash2 } from "lucide-react-native";
import { ProjectAddButton, ProjectAddNote, ProjectAddRow } from "../src/features/project-add/ProjectAddControls";
import { PageScreenHeader } from "../src/features/pages/PageScreenHeader";
import { pagesKey } from "../src/features/pages/pageQueries";
import { useAuth, type HostConnection } from "../src/state/authStore";
import { useI18n } from "../src/i18n/I18nProvider";
import { useTheme } from "../src/theme";
import { useAndroidBack } from "../src/utils/useAndroidBack";

/** Chooses a Project, then registers or removes its page folders. Files are never changed. */
export default function PageFoldersRoute() {
  const params = useLocalSearchParams<{ serverId?: string; projectId?: string }>();
  const router = useRouter(), insets = useSafeAreaInsets();
  const { hosts } = useAuth();
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const [chosen, setChosen] = useState<{ serverId: string; projectId: string } | null>(params.serverId && params.projectId ? { serverId: params.serverId, projectId: params.projectId } : null);
  const connected = hosts.filter((host) => host.client);
  const projects = useQueries({ queries: connected.map(({ profile, client }) => ({
    queryKey: ["pages-projects", profile.serverId, profile.deviceId], queryFn: ({ signal }: { signal: AbortSignal }) => client!.listProjects(signal), retry: false
  })) });
  const at = connected.findIndex((host) => host.profile.serverId === chosen?.serverId);
  const project = projects[at]?.data?.projects.find((item) => item.id === chosen?.projectId);
  const back = () => { if (chosen && !params.projectId) setChosen(null); else router.back(); };
  return <View style={{ flex: 1, backgroundColor: colors.bg.canvas, paddingTop: insets.top }}>
    <PageScreenHeader title={chosen ? L("ページフォルダ", "Page folders") : L("Project を選ぶ", "Choose a project")} subtitle={project?.name} onBack={back} />
    {chosen ? connected[at] && project ? <ProjectFolders key={chosen.serverId + chosen.projectId} host={connected[at]!} projectId={chosen.projectId} roots={project.roots} onLeave={!params.projectId ? () => setChosen(null) : undefined} />
      : <View style={{ padding: 16 }}>{projects[at]?.isPending ? <ActivityIndicator color={colors.fg.secondary} /> : <ProjectAddNote error>{L("接続できません", "Can't connect")}</ProjectAddNote>}</View>
    : <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24 + insets.bottom }}>
      {connected.map((host, index) => <View key={host.profile.serverId}>
        {hosts.length > 1 ? <Text accessibilityRole="header" style={{ marginTop: 16, fontSize: 13, fontWeight: "600", color: colors.fg.secondary }}>{host.profile.displayName}</Text> : null}
        {projects[index]?.isPending ? <ActivityIndicator color={colors.fg.secondary} style={{ margin: 16 }} /> : null}
        {projects[index]?.isError ? <ProjectAddNote error>{L("接続できません", "Can't connect")}</ProjectAddNote> : null}
        {projects[index]?.data?.projects.map((item) => <ProjectAddRow key={item.id} label={item.name} onPress={() => setChosen({ serverId: host.profile.serverId, projectId: item.id })} />)}
      </View>)}
    </ScrollView>}
  </View>;
}

function ProjectFolders({ host, projectId, roots, onLeave }: { host: HostConnection; projectId: string; roots: { rootId: string; label: string }[]; onLeave?: () => void }) {
  const client = host.client!, { serverId, deviceId } = host.profile;
  const cache = useQueryClient(), insets = useSafeAreaInsets();
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const [rootId, setRootId] = useState(roots[0]?.rootId ?? "primary"), [path, setPath] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const registered = useQuery({ queryKey: [...pagesKey(serverId, deviceId), "project", projectId], queryFn: ({ signal }) => client.listProjectPages(projectId, signal), retry: false });
  // Build output is hidden in Files but is a common place for pages.
  const listing = useQuery({ queryKey: ["page-folder-browser", serverId, deviceId, projectId, rootId, path], retry: false,
    queryFn: ({ signal }) => client.listFiles({ kind: "project", projectId, rootId }, path, signal, true) });
  const up = useCallback(() => setPath((value) => value.split("/").slice(0, -1).join("/")), []);
  useAndroidBack(path ? up : onLeave ?? null);
  const change = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { await cache.invalidateQueries({ queryKey: pagesKey(serverId, deviceId) }); setBusy(false); }
  };
  const folders = registered.data?.folders ?? [];
  const added = folders.some((folder) => folder.rootId === rootId && folder.path === path);
  const entries = (listing.data?.entries ?? []).filter((entry) => entry.kind === "dir" && entry.sensitivity === "ordinary" && entry.name !== "node_modules");
  const projectRoot = L("Project のルート", "Project root");
  const heading = (text: string) => <Text accessibilityRole="header" style={{ marginTop: 20, marginBottom: 4, fontSize: 13, fontWeight: "600", color: colors.fg.secondary }}>{text}</Text>;
  return <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24 + insets.bottom }}>
    {registered.isError ? <View style={{ paddingVertical: 12 }}><ProjectAddNote error>{L("ページフォルダを読み込めません。ホストの更新が必要な場合があります。", "Page folders are unavailable. The host may need an update.")}</ProjectAddNote></View> : null}
    {folders.length ? heading(L("追加済み", "Added")) : null}
    {folders.map((folder) => <View key={`${folder.rootId}:${folder.path}`} style={[styles.folder, { borderBottomColor: colors.border.subtle }]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontSize: 15, color: colors.fg.primary }}>{folder.path || projectRoot}</Text>
        <Text style={{ fontSize: 12, color: colors.fg.secondary }}>{[
          roots.length > 1 ? roots.find((root) => root.rootId === folder.rootId)?.label : "",
          !folder.available ? L("フォルダが見つかりません", "Folder not found") : folder.pages.length ? L(`${folder.pages.length} ページ`, `${folder.pages.length} page${folder.pages.length === 1 ? "" : "s"}`) + (folder.truncated ? "+" : "") : L("index.html がありません", "No index.html")
        ].filter(Boolean).join(" · ")}</Text>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={L(`${folder.path || projectRoot}をPagesから外す`, `Remove ${folder.path || projectRoot} from Pages`)} accessibilityHint={L("ファイルは残ります", "Files are kept")} disabled={busy}
        onPress={() => void change(() => client.removePageFolder({ projectId, rootId: folder.rootId, path: folder.path }))} style={styles.action}><Trash2 size={18} color={colors.fg.secondary} /></Pressable>
    </View>)}
    {heading(L("フォルダを追加", "Add folder"))}
    {roots.length > 1 ? roots.map((root) => <ProjectAddRow key={root.rootId} label={root.label} selected={root.rootId === rootId} onPress={() => { setRootId(root.rootId); setPath(""); }} />) : null}
    <Text style={{ marginVertical: 10, fontSize: 14, color: colors.fg.primary }}>{path || projectRoot}</Text>
    <ProjectAddButton label={added ? L("追加済み", "Added") : L("このフォルダを追加", "Add this folder")} busy={busy} disabled={added || !listing.data || !registered.data}
      onPress={() => void change(() => client.addPageFolder({ projectId, rootId, path }))} />
    <View style={{ marginTop: 10 }}><ProjectAddNote>{L("追加したフォルダの index.html は、あとから増えた分も Pages に表示されます。", "Every index.html in an added folder appears in Pages, including new ones.")}</ProjectAddNote></View>
    {error ? <ProjectAddNote error>{error}</ProjectAddNote> : null}
    {path ? <ProjectAddRow label={L("上のフォルダ", "Parent folder")} icon={<ArrowUp size={17} color={colors.fg.secondary} />} onPress={up} /> : null}
    {listing.isPending ? <ActivityIndicator color={colors.fg.secondary} style={{ margin: 16 }} /> : null}
    {listing.isError ? <View style={{ gap: 10, paddingVertical: 12 }}><ProjectAddNote error>{L("フォルダを読み込めません", "Unable to load folders")}</ProjectAddNote><ProjectAddButton secondary label={L("再試行", "Retry")} onPress={() => void listing.refetch()} /></View> : null}
    {entries.map((entry) => <ProjectAddRow key={entry.path} label={entry.name} icon={<Folder size={17} color={colors.fg.secondary} />} onPress={() => setPath(entry.path)} />)}
  </ScrollView>;
}

const styles = StyleSheet.create({
  folder: { minHeight: 52, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  action: { width: 48, height: 48, alignItems: "center", justifyContent: "center" }
});
