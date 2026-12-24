import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { LockKeyhole } from "lucide-react-native";

import type { NexusApiClient } from "@nexus/client/client";
import type { FileContentResponse } from "@nexus/client/types";
import { useI18n } from "../../i18n/I18nProvider";
import { MONO_FONT_FAMILY, useTheme } from "../../theme";
import { initialFileRange, FILE_PAGE_LINES } from "../../utils/incrementalContent";

export function SensitiveFileView({ client, projectId, rootId, path, anchorLine }: {
  client: NexusApiClient;
  projectId: string;
  rootId: string;
  path: string;
  anchorLine?: number;
}) {
  const { t } = useI18n();
  const { theme: { colors, codeSurface, radius } } = useTheme();
  const [page, setPage] = useState<FileContentResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  const readPage = async (startLine: number, endLine: number, revision?: string) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const result = await client.readFileContent({ kind: "project", projectId, rootId }, path, {
        startLine, endLine, revision, revealSensitive: true, signal: controller.signal
      });
      if (!controller.signal.aborted) setPage(result);
    } catch {
      if (!controller.signal.aborted) {
        setFailed(true);
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  const button = (label: string, onPress: () => void) => (
    <Pressable accessibilityRole="button" disabled={loading} onPress={onPress}
      style={[styles.button, { borderColor: colors.border.default, borderRadius: radius.pill }]}>
      <Text style={{ color: colors.accent.text, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );

  if (!page || page.isBinary) return (
    <View style={styles.center}>
      <LockKeyhole size={22} color={colors.fg.secondary} />
      <Text style={[styles.centeredText, { color: colors.fg.secondary }]}>
        {page?.isBinary ? t("filesSensitiveBinary") : t("filesSensitiveWarning")}
      </Text>
      {failed ? <Text style={{ color: colors.status.danger }}>{t("loadFailed")}</Text> : null}
      {loading ? <ActivityIndicator color={colors.fg.secondary} /> : !page ? button(t("filesReveal"), () => {
        const range = initialFileRange(anchorLine);
        void readPage(range.startLine, range.endLine);
      }) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.code.bg }}>
      <ScrollView key={page.startLine} contentContainerStyle={{ padding: 12 }}>
        <ScrollView horizontal={!codeSurface.wordBreak}>
          <View>
            {page.lines.map((line, index) => (
              <Text key={page.startLine + index} style={{
                fontFamily: MONO_FONT_FAMILY, fontSize: codeSurface.fontSize, lineHeight: codeSurface.lineHeight,
                color: colors.fg.primary
              }}>{line || " "}</Text>
            ))}
          </View>
        </ScrollView>
      </ScrollView>
      {failed ? <Text accessibilityRole="alert" style={{ color: colors.status.danger, textAlign: "center", paddingTop: 6 }}>{t("loadFailed")}</Text> : null}
      {loading ? <ActivityIndicator color={colors.fg.secondary} /> : (
        <View style={styles.pages}>
          <Text style={{ width: "100%", textAlign: "center", color: colors.fg.muted, fontSize: 12 }}>
            {`${page.startLine}–${page.endLine} / ${page.totalLines}`}
          </Text>
          {page.startLine > 1 ? button(`← ${t("filesLoadMore")}`, () => {
            void readPage(Math.max(1, page.startLine - FILE_PAGE_LINES), page.startLine - 1, page.revision);
          }) : null}
          {page.hasMore ? button(`${t("filesLoadMore")} →`, () => {
            void readPage(page.endLine + 1, page.endLine + FILE_PAGE_LINES, page.revision);
          }) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
  centeredText: { textAlign: "center" },
  button: { borderWidth: 1, paddingHorizontal: 14, minHeight: 44, justifyContent: "center" },
  pages: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, padding: 8 }
});
