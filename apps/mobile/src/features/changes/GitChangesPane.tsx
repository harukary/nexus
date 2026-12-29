import React, { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronRight, GitCommit, Info, RefreshCw, Sparkles } from "lucide-react-native";
import { NexusApiError } from "@nexus/client/client";
import type { FileRef, GitDiffFile, GitDiffResponse, GitStatusFile } from "@nexus/client/types";
import { useAuth } from "../../state/authStore";
import {useScreenActive} from "../../state/screenActivity";
import {useAndroidBack} from "../../utils/useAndroidBack";
import { MONO_FONT_FAMILY, TABULAR_NUMS, useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { DIFF_PAGE_LINES, mergeGitDiffPage } from "../../utils/incrementalContent";
import { useFilesChange } from "../files/fileMutationState";

type Comparison = "working" | "staged" | "commit";
const transportFailure=(error:unknown)=>error instanceof NexusApiError&&error.kind==="network";

function DiffHunks({ diffFile }: { diffFile: GitDiffFile }) {
  const { theme } = useTheme();
  const { colors, codeSurface } = theme;
  const rows = useMemo(
    () => diffFile.hunks.flatMap((hunk, hunkIndex) => [
      { kind: "header" as const, key: `h:${hunkIndex}`, header: hunk.header },
      ...hunk.lines.map((line, lineIndex) => ({ kind: "line" as const, key: `l:${hunkIndex}:${lineIndex}`, line }))
    ]),
    [diffFile.hunks]
  );
  const contentWidth = useMemo(() => {
    const longest = diffFile.hunks.reduce(
      (max, hunk) => Math.max(max, hunk.header.length, ...hunk.lines.map((line) => line.content.length + 1)),
      0
    );
    return Math.max(640, Math.min(5000, 90 + longest * codeSurface.fontSize * 0.64));
  }, [codeSurface.fontSize, diffFile.hunks]);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator nestedScrollEnabled>
      <View style={{ width: contentWidth }}>
        {rows.map((item) => {
        if (item.kind === "header") {
          return (
            <View key={item.key} style={[styles.hunkRow, { backgroundColor: colors.diff.hunkBg }]}>
              <Text
                style={{
                  color: colors.diff.hunkText,
                  fontFamily: MONO_FONT_FAMILY,
                  fontSize: codeSurface.lineNumberFontSize
                }}
              >
                {item.header}
              </Text>
            </View>
          );
        }
        const line = item.line;
              const rowBg =
                line.type === "add" ? colors.diff.addBg : line.type === "del" ? colors.diff.delBg : "transparent";
              const gutterBg =
                line.type === "add"
                  ? colors.diff.addGutter
                  : line.type === "del"
                    ? colors.diff.delGutter
                    : colors.code.gutterBg;
              const textColor =
                line.type === "add"
                  ? colors.diff.addText
                  : line.type === "del"
                    ? colors.diff.delText
                    : colors.fg.primary;
              const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
        return (
                <View key={item.key} style={[styles.diffRow, { backgroundColor: rowBg, minHeight: codeSurface.rowHeight }]}>
                  <View style={[styles.diffGutter, { backgroundColor: gutterBg }]}>
                    <Text
                      style={[
                        styles.diffLineNum,
                        {
                          color: colors.code.lineNumber,
                          fontFamily: MONO_FONT_FAMILY,
                          fontSize: codeSurface.lineNumberFontSize,
                          fontVariant: [...TABULAR_NUMS]
                        }
                      ]}
                    >
                      {line.oldLine ?? ""}
                    </Text>
                    <Text
                      style={[
                        styles.diffLineNum,
                        {
                          color: colors.code.lineNumber,
                          fontFamily: MONO_FONT_FAMILY,
                          fontSize: codeSurface.lineNumberFontSize,
                          fontVariant: [...TABULAR_NUMS]
                        }
                      ]}
                    >
                      {line.newLine ?? ""}
                    </Text>
                  </View>
                  <Text
                    selectable
                    style={{
                      color: textColor,
                      fontFamily: MONO_FONT_FAMILY,
                      fontSize: codeSurface.fontSize,
                      lineHeight: codeSurface.lineHeight,
                      paddingHorizontal: 8
                    }}
                  >
                    {`${prefix}${line.content}`}
                  </Text>
                </View>
        );
        })}
      </View>
    </ScrollView>
  );
}

function statusColor(status: GitStatusFile["status"], colors: ReturnType<typeof useTheme>["theme"]["colors"]): string {
  return status === "A"
    ? colors.diff.addText
    : status === "D"
      ? colors.diff.delText
      : status === "M"
        ? colors.status.attention
        : colors.fg.secondary;
}

function CommitDiffFileCard({ diffFile }: { diffFile: GitDiffFile }) {
  const { theme } = useTheme();
  const { t } = useI18n();
  const { colors, radius } = theme;
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={[styles.fileCard, { borderBottomColor: colors.border.subtle }]}>
      <Pressable
        onPress={() => setExpanded((v) => !v)}
        style={({ pressed }) => [styles.fileHeader, { backgroundColor: pressed ? colors.bg.pressed : colors.bg.canvas }]}
      >
        {expanded ? <ChevronDown size={16} color={colors.fg.muted} /> : <ChevronRight size={16} color={colors.fg.muted} />}
        <Text
          style={{
            color: statusColor(diffFile.status, colors),
            fontFamily: MONO_FONT_FAMILY,
            fontWeight: "700",
            fontSize: 12,
            width: 24
          }}
        >
          {diffFile.status}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "500", flex: 1 }}>
          {diffFile.path}
        </Text>
        <Text style={{ color: colors.diff.addText, fontSize: 12, fontFamily: MONO_FONT_FAMILY, fontVariant: [...TABULAR_NUMS] }}>
          {`+${diffFile.additions}`}
        </Text>
        <Text style={{ color: colors.diff.delText, fontSize: 12, fontFamily: MONO_FONT_FAMILY, fontVariant: [...TABULAR_NUMS] }}>
          {`-${diffFile.deletions}`}
        </Text>
      </Pressable>
      {expanded ? (
        <View style={{ backgroundColor: colors.code.bg }}>
          {diffFile.isBinary ? (
            <Text style={{ color: colors.fg.muted, padding: 12, fontSize: 12 }}>Binary diff omitted</Text>
          ) : diffFile.hunks.length > 0 ? (
            <DiffHunks diffFile={diffFile} />
          ) : (
            <Text style={{ color: colors.fg.muted, padding: 12, fontSize: 12 }}>{t("diffEmpty")}</Text>
          )}
        </View>
      ) : null}
    </View>
  );
}

function CommitsView({ projectId, rootId,active }: { projectId: string; rootId: string;active:boolean }) {
  const { apiClient, activeProfile } = useAuth();
  const { theme } = useTheme();
  const { t } = useI18n();
  const { colors, radius } = theme;
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  useAndroidBack(active && selectedSha ? () => setSelectedSha(null) : null);

  const commitsQuery = useQuery({
    queryKey: ["git-commits", activeProfile?.serverId, projectId, rootId,activeProfile?.deviceId],
    enabled: Boolean(apiClient&&active),
    staleTime:30_000,
    queryFn: () => apiClient!.listGitCommits(projectId, rootId)
  });

  const commitDiffQuery = useQuery({
    queryKey: ["git-diff", activeProfile?.serverId, projectId, rootId, "commit", selectedSha,activeProfile?.deviceId],
    enabled: Boolean(apiClient && active && selectedSha),
    staleTime:300_000,
    queryFn: () => apiClient!.getGitDiff(projectId, { rootId, comparison: "commit", commitSha: selectedSha! })
  });

  if (selectedSha) {
    const commit = commitsQuery.data?.commits.find((c) => c.sha === selectedSha);
    const diff = apiClient&&(!commitDiffQuery.isError||transportFailure(commitDiffQuery.error))?commitDiffQuery.data:undefined;
    return (
      <FlatList
        data={diff?.files ?? []}
        contentContainerStyle={styles.listContent}
        removeClippedSubviews={false}
        keyExtractor={(file) => file.path}
        renderItem={({ item }) => <CommitDiffFileCard diffFile={item} />}
        ListHeaderComponent={
          <View style={{ paddingHorizontal: 14, paddingTop: 6, paddingBottom: 10, gap: 4 }}>
            <Pressable
              onPress={() => setSelectedSha(null)}
              hitSlop={6}
              style={styles.commitBack}
              accessibilityRole="button"
              accessibilityLabel={t("back")}
            >
              <ArrowLeft size={19} color={colors.accent.text} strokeWidth={1.75} />
            </Pressable>
            <View style={{ gap: 2 }}>
              <Text style={{ color: colors.fg.primary, fontSize: 14, fontWeight: "600" }}>{commit?.subject ?? selectedSha}</Text>
              <Text style={{ color: colors.fg.muted, fontSize: 12, fontFamily: MONO_FONT_FAMILY }}>
                {[commit?.shortSha ?? selectedSha.slice(0, 7), commit?.author, commit?.committedAt ? new Date(commit.committedAt).toLocaleString() : null]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
            {diff?.truncated ? (
              <Text style={{ color: colors.status.attention, fontSize: 12 }}>Diff truncated by server limit</Text>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          commitDiffQuery.isLoading ? (
            <ActivityIndicator style={{ marginTop: 24 }} color={colors.fg.secondary} />
          ) : commitDiffQuery.error ? (
            <Text style={{ color: colors.status.danger, fontSize: 13 }}>
              {commitDiffQuery.error instanceof Error ? commitDiffQuery.error.message : String(commitDiffQuery.error)}
            </Text>
          ) : (
            <Text style={{ color: colors.fg.muted, textAlign: "center", marginTop: 32 }}>{t("diffEmpty")}</Text>
          )
        }
      />
    );
  }

  return (
    <FlatList
      data={apiClient&&(!commitsQuery.isError||transportFailure(commitsQuery.error))?commitsQuery.data?.commits??[]:[]}
      contentContainerStyle={styles.listContent}
      keyExtractor={(commit) => commit.sha}
      ListEmptyComponent={
        commitsQuery.isLoading ? (
          <ActivityIndicator style={{ marginTop: 24 }} color={colors.fg.secondary} />
        ) : (
          <Text style={{ color: colors.fg.muted, textAlign: "center", marginTop: 32 }}>
            {commitsQuery.error instanceof Error ? commitsQuery.error.message : t("diffEmpty")}
          </Text>
        )
      }
      renderItem={({ item: commit }) => (
          <Pressable
            onPress={() => setSelectedSha(commit.sha)}
            style={({ pressed }) => [
              styles.commitRow,
              {
                borderBottomColor: colors.border.subtle,
                backgroundColor: pressed ? colors.bg.pressed : colors.bg.canvas
              }
            ]}
          >
            <GitCommit size={16} color={colors.fg.secondary} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "500" }}>
                {commit.subject}
              </Text>
              <Text numberOfLines={1} style={{ color: colors.fg.muted, fontSize: 11, fontFamily: MONO_FONT_FAMILY }}>
                {[commit.shortSha, commit.author, commit.committedAt ? new Date(commit.committedAt).toLocaleString() : null]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
            <ChevronRight size={15} color={colors.fg.muted} />
          </Pressable>
      )}
    />
  );
}

function DiffFileCard({
  active,
  projectId,
  rootId,
  file,
  comparison,
  onAskAi
}: {
  projectId: string;
  rootId: string;
  file: GitStatusFile;
  active:boolean;
  comparison: Comparison;
  onAskAi?: (ref: FileRef, snippet: string) => void;
}) {
  const { apiClient, activeProfile } = useAuth();
  const { theme } = useTheme();
  const { t } = useI18n();
  const { colors, radius } = theme;
  const [expanded, setExpanded] = useState(false);
  const [diff, setDiff] = useState<GitDiffResponse | null>(null);
  const [lineOffset, setLineOffset] = useState(0);
  const filesChange = useFilesChange(activeProfile?.serverId, activeProfile?.deviceId, projectId);
  const revision = lineOffset > 0 ? diff?.revision : undefined;

  const diffQuery = useQuery({
    queryKey: ["git-diff-page", activeProfile?.serverId, projectId, rootId, comparison, file.path, lineOffset, revision, activeProfile?.deviceId, filesChange],
    enabled: Boolean(apiClient && active && expanded && !file.isBinary),
    gcTime: 30_000,
    queryFn: ({ signal }) => apiClient!.getGitDiff(projectId, {
      rootId,
      comparison,
      path: file.path,
      lineOffset,
      lineLimit: DIFF_PAGE_LINES,
      ...(revision ? { revision } : {}),
      signal
    })
  });

  useEffect(() => {
    setDiff(null);
    setLineOffset(0);
  }, [comparison, file.path, filesChange]);

  useEffect(() => {
    if (!diffQuery.data) return;
    setDiff((current) => mergeGitDiffPage(current, diffQuery.data));
  }, [diffQuery.data]);

  const badgeColor = statusColor(file.status, colors);

  const visibleDiff = apiClient&&(!diffQuery.isError||transportFailure(diffQuery.error))?diff:null;
  const diffFile = visibleDiff?.files[0];
  const retryDiff=()=>{if(diffQuery.isError&&!transportFailure(diffQuery.error)&&lineOffset>0){setDiff(null);setLineOffset(0);}else void diffQuery.refetch();};

  return (
    <View style={[styles.fileCard, { borderBottomColor: colors.border.subtle }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => {
          if (!value) { setDiff(null); setLineOffset(0); }
          return !value;
        })}
        style={({ pressed }) => [
          styles.fileHeader,
          { backgroundColor: pressed ? colors.bg.pressed : colors.bg.canvas }
        ]}
      >
        {expanded ? (
          <ChevronDown size={16} color={colors.fg.muted} />
        ) : (
          <ChevronRight size={16} color={colors.fg.muted} />
        )}
        <Text style={{ color: badgeColor, fontFamily: MONO_FONT_FAMILY, fontWeight: "700", fontSize: 12, width: 24 }}>
          {file.status}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "500", flex: 1 }}>
          {file.path}
        </Text>
        <Text style={{ color: colors.diff.addText, fontSize: 12, fontFamily: MONO_FONT_FAMILY, fontVariant: [...TABULAR_NUMS] }}>
          {`+${file.additions}`}
        </Text>
        <Text style={{ color: colors.diff.delText, fontSize: 12, fontFamily: MONO_FONT_FAMILY, fontVariant: [...TABULAR_NUMS] }}>
          {`-${file.deletions}`}
        </Text>
      </Pressable>

      {expanded ? (
        <View style={{ backgroundColor: colors.code.bg }}>
          {file.isBinary ? (
            <Text style={{ color: colors.fg.muted, padding: 12, fontSize: 12 }}>Binary diff omitted</Text>
          ) : diffQuery.isLoading && !diffFile ? (
            <ActivityIndicator style={{ padding: 16 }} color={colors.fg.secondary} />
          ) : diffQuery.isError && !diffFile ? (
            <Pressable
              onPress={retryDiff}
              style={{ padding: 12 }}
            >
              <Text style={{ color: colors.status.danger, fontSize: 12 }}>{t("loadFailed")} · {t("retry")}</Text>
            </Pressable>
          ) : diffFile ? (
            <>
              <DiffHunks diffFile={diffFile} />
              {visibleDiff?.hasMore ? (
                <Pressable
                  disabled={diffQuery.isFetching}
                  onPress={()=>diffQuery.isError?retryDiff():setLineOffset(visibleDiff.lineOffset+visibleDiff.lineCount)}
                  style={[styles.diffFooter, { borderTopColor: colors.border.subtle, alignItems: "center" }]}
                >
                  <Text style={{color:diffQuery.isError?colors.status.attention:colors.accent.text,fontSize:12,fontWeight:"600"}}>
                    {`${visibleDiff.lineCount} / ${visibleDiff.totalLines} · ${diffQuery.isError?t("retry"):"Load more"}`}
                  </Text>
                </Pressable>
              ) : null}
              {onAskAi ? (
                <View style={[styles.diffFooter, { borderTopColor: colors.border.subtle }]}>
                  <Pressable
                    disabled={diffQuery.isError||!apiClient}
                    onPress={() =>
                      onAskAi(
                        { rootId, path: file.path, revision: diff?.revision },
                        `Diff for ${file.path} (+${file.additions} -${file.deletions})`
                      )
                    }
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t("askAi")}
                    style={[styles.askMini, { backgroundColor: colors.accent.soft, borderRadius: radius.pill }]}
                  >
                    <Sparkles size={15} color={colors.accent.text} />
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : (
            <Text style={{ color: colors.fg.muted, padding: 12, fontSize: 12 }}>{t("diffEmpty")}</Text>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function GitChangesPane({
  projectId,
  rootId = "primary",
  visible=true,
  onAskAi
}: {
  projectId: string;
  rootId?: string;
  visible?:boolean;
  onAskAi?: (ref: FileRef, snippet: string) => void;
}) {
  const { apiClient, activeProfile } = useAuth();
  const { theme } = useTheme();
  const { t, locale } = useI18n();
  const { colors, radius } = theme;
  const [comparison, setComparison] = useState<Comparison>("working");
  const screenActive=useScreenActive()&&visible;

  const statusQuery = useQuery({
    queryKey: ["git-status", activeProfile?.serverId, projectId, rootId,activeProfile?.deviceId],
    enabled: Boolean(apiClient&&screenActive),
    staleTime:15_000,
    queryFn: ({signal}) => apiClient!.getGitStatus(projectId, rootId,signal)
  });

  const status = apiClient&&(!statusQuery.isError||transportFailure(statusQuery.error))?statusQuery.data:undefined;
  const visibleFiles = (status?.files ?? []).filter((f) =>
    comparison === "staged" ? f.staged : f.unstaged || f.status === "?"
  );
  const fetchedTime = status?.fetchedAt ? new Date(status.fetchedAt).toTimeString().slice(0, 5) : "--:--";

  return (
    <View style={styles.root}>
      <View style={[styles.metaBar, { backgroundColor: colors.bg.subtle, borderBottomColor: colors.border.subtle }]}>
        <View style={styles.segRow}>
          {(["working", "staged", "commit"] as const).map((tab) => {
            const active = comparison === tab;
            return (
              <Pressable
                key={tab}
                onPress={() => setComparison(tab)}
                style={[
                  styles.segPill,
                  {
                    backgroundColor: active ? colors.accent.solid : colors.bg.canvas,
                    borderColor: active ? colors.accent.solid : colors.border.subtle,
                    borderRadius: radius.pill
                  }
                ]}
              >
                <Text style={{ color: active ? colors.fg.onAccent : colors.fg.secondary, fontSize: 12, fontWeight: "600" }}>
                  {tab === "working" ? t("diffWorking") : tab === "staged" ? t("diffStaged") : t("diffCommit")}
                </Text>
              </Pressable>
            );
          })}
          <View style={{ flex: 1 }} />
          <Pressable
            onPress={() => Alert.alert(
              locale === "ja" ? "作業ツリー全体" : "Entire working tree",
              locale === "ja" ? "他のスレッドの変更も含みます。" : "May include changes from other threads."
            )}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={locale === "ja" ? "差分の範囲" : "Diff scope info"}
          >
            <Info size={16} color={colors.fg.muted} />
          </Pressable>
          <Pressable onPress={() => void statusQuery.refetch()} hitSlop={8} accessibilityRole="button" accessibilityLabel="Refresh git status">
            <RefreshCw size={16} color={statusQuery.isError?colors.status.attention:colors.fg.secondary} />
          </Pressable>
        </View>
        <Text numberOfLines={1} style={{ color: colors.fg.secondary, fontSize: 12, fontVariant: [...TABULAR_NUMS] }}>
          {`${status?.branch ?? "—"} · ${status?.headSha ?? "—"} · ${fetchedTime}${statusQuery.isError?" · Unconfirmed":""}`}
        </Text>
      </View>

      {comparison === "commit" ? (
        <CommitsView projectId={projectId} rootId={rootId} active={screenActive}/>
      ) : (
        <FlatList
          data={visibleFiles}
          contentContainerStyle={styles.listContent}
          removeClippedSubviews={false}
          keyExtractor={(file) => file.path}
          initialNumToRender={20}
          maxToRenderPerBatch={20}
          windowSize={7}
          ListEmptyComponent={
            statusQuery.isError ? (
              <Pressable accessibilityRole="button" onPress={()=>void statusQuery.refetch()}><Text style={{color:colors.status.attention,textAlign:"center",marginTop:32}}>{t("loadFailed")} · {t("retry")}</Text></Pressable>
            ) : statusQuery.isLoading ? (
              <ActivityIndicator style={{ marginTop: 24 }} color={colors.fg.secondary} />
            ) : (
              <Text style={{ color: colors.fg.muted, textAlign: "center", marginTop: 32 }}>{t("diffEmpty")}</Text>
            )
          }
          renderItem={({ item: file }) => (
            <DiffFileCard
              active={screenActive}
              projectId={projectId}
              rootId={rootId}
              file={file}
              comparison={comparison}
              onAskAi={onAskAi}
            />
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1
  },
  metaBar: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 6,
    borderBottomWidth: 1
  },
  segRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  segPill: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderWidth: 1
  },
  listContent: {
    paddingBottom: 28
  },
  fileCard: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  fileHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    minHeight: 48
  },
  hunkRow: {
    paddingHorizontal: 10,
    paddingVertical: 4
  },
  diffList: {
    maxHeight: 440
  },
  diffRow: {
    flexDirection: "row",
    alignItems: "stretch"
  },
  diffGutter: {
    width: 72,
    flexDirection: "row",
    alignItems: "flex-start",
    alignSelf: "stretch",
    paddingHorizontal: 4,
    paddingTop: 1,
    gap: 4
  },
  diffLineNum: {
    width: 30,
    textAlign: "right"
  },
  diffFooter: {
    padding: 8,
    borderTopWidth: 1,
    alignItems: "flex-end"
  },
  commitRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    minHeight: 54,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  commitBack: {
    width: 36,
    minHeight: 36,
    alignItems: "flex-start",
    justifyContent: "center"
  },
  askMini: {
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center"
  }
});
