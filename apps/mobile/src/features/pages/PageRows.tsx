import React, { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { FileText, FolderCog, Search } from "lucide-react-native";
import { pageKey, PAGES_PER_GROUP, type PageGroup, type PageRow } from "@nexus/client/pages";
import { formatListTime } from "@nexus/client/time";
import { TABULAR_NUMS, useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { ProjectAddButton } from "../project-add/ProjectAddControls";

export function PageSearch({ value, onChange, children }: { value: string; onChange: (value: string) => void; children?: React.ReactNode }) {
  const { theme: { colors, radius } } = useTheme();
  const { locale } = useI18n();
  const label = locale === "ja" ? "Pagesを検索" : "Search pages";
  return <View style={styles.search}>
    <View style={[styles.field, { backgroundColor: colors.bg.subtle, borderRadius: radius.md }]}>
      <Search size={16} color={colors.fg.muted} />
      <TextInput value={value} onChangeText={onChange} placeholder={label} accessibilityLabel={label} placeholderTextColor={colors.fg.muted}
        autoCorrect={false} autoCapitalize="none" clearButtonMode="while-editing" style={{ flex: 1, minWidth: 0, minHeight: 44, paddingVertical: 0, color: colors.fg.primary, fontSize: 14 }} />
    </View>
    {children}
  </View>;
}

/** Without a heading, every page of the single Project is listed. */
export function PageGroupRows({ group, heading, hostName, onOpen, onManage }: {
  group: PageGroup; heading?: boolean; hostName?: string; onOpen: (page: PageRow) => void; onManage?: () => void;
}) {
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const [all, setAll] = useState(!heading);
  const shown = all ? group.pages : group.pages.slice(0, PAGES_PER_GROUP);
  const more = group.pages.length - shown.length;
  return <View style={{ paddingBottom: heading ? 10 : 0 }}>
    {heading ? <View style={styles.heading}>
      <Text accessibilityRole="header" numberOfLines={1} style={{ flex: 1, fontSize: 13, fontWeight: "600", color: colors.fg.secondary }}>
        {group.projectName}{hostName ? <Text style={{ fontWeight: "400" }}>{` · ${hostName}`}</Text> : null}
      </Text>
      {onManage ? <Pressable accessibilityRole="button" accessibilityLabel={L(`${group.projectName}のページフォルダ`, `Page folders for ${group.projectName}`)} onPress={onManage} style={styles.action}>
        <FolderCog size={17} color={colors.fg.secondary} />
      </Pressable> : null}
    </View> : null}
    {shown.map((page) => <Pressable key={pageKey(page)} accessibilityRole="button" accessibilityHint={page.path} onPress={() => onOpen(page)}
      style={({ pressed }) => [styles.row, { borderBottomColor: colors.border.subtle, backgroundColor: pressed ? colors.bg.pressed : "transparent" }]}>
      <Text numberOfLines={2} style={{ flex: 1, fontSize: 15, color: colors.fg.primary }}>{page.title}</Text>
      <Text style={{ fontSize: 12, color: colors.fg.secondary, fontVariant: [...TABULAR_NUMS] }}>{formatListTime(new Date(page.mtimeMs).toISOString())}</Text>
    </Pressable>)}
    {group.emptyFolders.map((folder) => <View key={`${folder.rootId}:${folder.path}`} style={[styles.row, { borderBottomColor: colors.border.subtle }]}>
      <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, color: colors.fg.secondary }}>{folder.name}</Text>
      <Text style={{ fontSize: 12, color: colors.fg.secondary }}>{folder.available ? L("index.html がありません", "No index.html") : L("フォルダが見つかりません", "Folder not found")}</Text>
    </View>)}
    {more > 0 ? <Pressable accessibilityRole="button" onPress={() => setAll(true)} style={styles.more}>
      <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accent.text }}>{L(`ほか ${more} 件`, `${more} more`)}</Text>
    </Pressable> : null}
  </View>;
}

export function PagesEmpty({ onAdd }: { onAdd: () => void }) {
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  return <View style={styles.empty}>
    <FileText size={28} color={colors.fg.muted} />
    <Text style={{ textAlign: "center", fontSize: 14, lineHeight: 21, color: colors.fg.secondary }}>
      {L("AI が作ったレポートやモックなど、HTML を入れたフォルダを追加すると、ここで開けます", "Add a folder with HTML, such as reports or mockups written by AI, to open its pages here.")}
    </Text>
    <ProjectAddButton label={L("フォルダを追加", "Add folder…")} onPress={onAdd} />
  </View>;
}

const styles = StyleSheet.create({
  search: { flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 12, paddingRight: 4, paddingVertical: 6 },
  field: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12 },
  heading: { minHeight: 48, flexDirection: "row", alignItems: "center", paddingLeft: 16 },
  action: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  row: { minHeight: 50, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  more: { minHeight: 48, justifyContent: "center", paddingHorizontal: 16 },
  empty: { alignItems: "center", gap: 16, paddingHorizontal: 32, paddingTop: 56 }
});
