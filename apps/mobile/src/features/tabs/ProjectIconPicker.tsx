import React, { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Folder, Image as ImageIcon } from "lucide-react-native";
import type { NexusApiClient } from "@nexus/client/client";
import type { FileEntry } from "@nexus/client/types";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { isProjectIconPath } from "@nexus/client/projectIcon";

export function ProjectIconPicker({
  client,
  serverId,
  projectId,
  rootId,
  initialPath,
  onSelect
}: {
  client: NexusApiClient;
  serverId: string;
  projectId: string;
  rootId: string;
  initialPath?: string | null;
  onSelect: (relPath: string) => void;
}) {
  const { theme } = useTheme();
  const { colors, radius } = theme;
  const { locale } = useI18n();
  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const initialDir = initialPath && initialPath.includes("/")
    ? initialPath.slice(0, initialPath.lastIndexOf("/"))
    : "";
  const [relPath, setRelPath] = useState(initialDir);

  const query = useQuery({
    queryKey: ["project-icon-files", serverId, projectId, rootId, relPath],
    queryFn: ({ signal }) => client.listFiles({ kind: "project", projectId, rootId }, relPath, signal)
  });

  const entries = (query.data?.entries ?? [])
    .filter((entry) => entry.kind === "dir" || isProjectIconPath(entry.path))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  const parentPath = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";

  const handlePressEntry = (entry: FileEntry) => {
    if (entry.kind === "dir") {
      setRelPath(entry.path);
    } else if (isProjectIconPath(entry.path)) {
      onSelect(entry.path);
    }
  };

  return (
    <View style={styles.root}>
      <View style={[styles.pathBar, { borderColor: colors.border.subtle, backgroundColor: colors.bg.subtle, borderRadius: radius.sm }]}>
        {relPath ? (
          <Pressable
            onPress={() => setRelPath(parentPath)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={L("上のフォルダへ", "Up one folder")}
            style={styles.upBtn}
          >
            <ArrowLeft size={16} color={colors.fg.secondary} />
          </Pressable>
        ) : null}
        <Text numberOfLines={1} style={{ flex: 1, color: colors.fg.secondary, fontSize: 12 }}>
          {relPath ? `/${relPath}` : "/"}
        </Text>
      </View>

      <Text style={{ color: colors.fg.muted, fontSize: 12 }}>
        {L("PNG / JPEG / WebP / GIF を選択してください", "Select a PNG, JPEG, WebP, or GIF image")}
      </Text>

      {query.isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.fg.secondary} />
        </View>
      ) : query.isError ? (
        <View style={styles.center}>
          <Text style={{ color: colors.status.danger, fontSize: 13 }}>
            {L("ファイル一覧を取得できませんでした", "Could not load files")}
          </Text>
        </View>
      ) : entries.length === 0 ? (
        <View style={styles.center}>
          <Text style={{ color: colors.fg.muted, fontSize: 13 }}>
            {L("フォルダまたは画像ファイルが見つかりません", "No folders or image files here")}
          </Text>
        </View>
      ) : (
        <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
          {entries.map((entry) => {
            const isDir = entry.kind === "dir";
            const selected = !isDir && initialPath === entry.path;
            return (
              <Pressable
                key={entry.path}
                onPress={() => handlePressEntry(entry)}
                accessibilityRole="button"
                accessibilityLabel={entry.name}
                style={({ pressed }) => [
                  styles.row,
                  {
                    borderBottomColor: colors.border.subtle,
                    backgroundColor: pressed ? colors.bg.pressed : selected ? colors.accent.soft : "transparent"
                  }
                ]}
              >
                {isDir ? (
                  <Folder size={17} color={colors.fg.secondary} />
                ) : (
                  <ImageIcon size={17} color={selected ? colors.accent.text : colors.fg.secondary} />
                )}
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    color: selected ? colors.accent.text : colors.fg.primary,
                    fontSize: 14,
                    fontWeight: selected ? "600" : "400"
                  }}
                >
                  {entry.name}
                </Text>
                {isDir ? <ChevronRight size={15} color={colors.fg.muted} /> : null}
              </Pressable>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: 10
  },
  pathBar: {
    minHeight: 38,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  upBtn: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center"
  },
  center: {
    paddingVertical: 28,
    alignItems: "center"
  },
  list: {
    flex: 1
  },
  listContent: {
    paddingBottom: 16
  },
  row: {
    minHeight: 46,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth
  }
});
