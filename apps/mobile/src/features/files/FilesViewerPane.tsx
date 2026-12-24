import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Keyboard,
  PixelRatio,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View
} from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, ChevronRight, Copy, Download, Ellipsis, FileCode, FolderOpen, Folder, LockKeyhole, RefreshCw, Search, Sparkles, X } from "lucide-react-native";
import * as Clipboard from "expo-clipboard";
import { File } from "expo-file-system";
import {previewGeneration,writePreview,previewExists,type PreviewScope} from "../../state/previewCache";
import { NexusApiError, type NexusApiClient } from "@nexus/client/client";
import type { AuthenticatedBinary, FileEntry, FileMutation, FileRef, FileSearchMatch, FileSource } from "@nexus/client/types";
import { useAuth } from "../../state/authStore";
import {useScreenActive} from "../../state/screenActivity";
import { useAndroidBack } from "../../utils/useAndroidBack";
import { MONO_FONT_FAMILY, TABULAR_NUMS, useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { MarkdownContent } from "../../components/MarkdownContent";
import { SensitiveFileView } from "./SensitiveFileView";
import { FileMutationSheet, type FileMutationTarget } from "./FileMutationSheet";
import { invalidateFileMutation, invalidateSharedSkillMutation, invalidateUnassignedFileMutation,useFilesChange } from "./fileMutationState";
import {
  FILE_PAGE_LINES,
  initialFileRange,
  mergeFileRange,
  fileRangeCache,
  type LoadedFileContent
} from "../../utils/incrementalContent";

import { createFileListScrollRestoration, fileSourceKey, initialFileHistory, parentDirectory, previousFileLocation, relativeFileTarget, ROOT_DIRECTORY, visitFileLocation, type FileLocation } from "./fileNavigation";



const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif"
};

export function imageMimeForPath(path: string): string | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

/**
 * Downloads an authenticated same-origin binary into the app cache and hands it to the OS
 * preview (Quick Look / intent) or share sheet. The device token never leaves the client.
 */
export async function openAuthenticatedBinary(
  apiClient: NexusApiClient,
  url: string,
  fileName: string,
  scope:PreviewScope
): Promise<void> {
  const generation=previewGeneration(scope.serverId);
  const binary = await apiClient.fetchAuthenticatedBinary(url);
  await presentBinary(binary, fileName,scope,generation);
}

/** Writes already-downloaded content to the app cache and opens the OS preview or share sheet. */
export async function presentBinary(binary: AuthenticatedBinary, fileName: string,scope:PreviewScope,generation=previewGeneration(scope.serverId)): Promise<void> {
  const file = await cacheBinary(binary, fileName,scope,generation);
  if (await file.canPreview()) {
    await file.preview();
  } else {
    await Share.share({ url: file.uri, title: fileName });
  }
}

export async function cacheBinary(binary:AuthenticatedBinary,fileName:string,scope:PreviewScope,generation=previewGeneration(scope.serverId)):Promise<File>{
  return writePreview(binary,fileName,scope,generation);
}

function useDebouncedValue(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, value]);
  return debounced;
}

interface FilesViewerPaneProps {
  source: FileSource;
  sourceLabel?: string;
  initialLocation?: FileLocation;
  /** Incremented when the parent explicitly navigates an already-mounted pane. */
  navKey?: number;
  backActive?: boolean;
  onBackFromRoot?: () => void;
  onAskAi?: (ref: FileRef, snippet: string) => void;
}

export function FilesViewerPane(props: FilesViewerPaneProps) {
  const { activeProfile } = useAuth();
  const scope = [activeProfile?.serverId, activeProfile?.deviceId, ...fileSourceKey(props.source)];
  return <ScopedFilesViewerPane key={JSON.stringify(scope)} {...props} scope={scope} />;
}

type RangeRequest = { startLine: number; endLine: number; revision?: string };
type FileView = {
  visitId: number;
  loaded: LoadedFileContent | null;
  request: RangeRequest | null;
};

function ScopedFilesViewerPane({
  source,
  sourceLabel,
  initialLocation = ROOT_DIRECTORY,
  navKey = 0,
  backActive = true,
  onBackFromRoot,
  onAskAi,
  scope,
}: FilesViewerPaneProps & { scope: Array<string | undefined> }) {
  const { apiClient, activeProfile } = useAuth();
  const queryClient = useQueryClient();
  const screenActive = useScreenActive() && backActive;
  const { theme } = useTheme();
  const { t, locale } = useI18n();
  const { colors, codeSurface, radius } = theme;
  const project = source.kind === "project" ? source : null;
  const workspace=source.kind==="project"||source.kind==="thread"?source:null;
  const rootLabel = sourceLabel ?? (project?project.rootId:source.kind==="thread"?"Working directory":source.kind==="repository-skill"?source.skillName:"Skill");

  const [history, setHistory] = useState(() => initialFileHistory(initialLocation, source));
  const { current, previous } = history;
  const { location, id: visitId } = current;
  const visitRef = useRef<number | null>(visitId);
  useLayoutEffect(() => {
    visitRef.current = visitId;
    return () => { visitRef.current = null; };
  }, [visitId]);
  const lastNavKey = useRef(navKey);
  useLayoutEffect(() => {
    if (navKey !== lastNavKey.current) {
      lastNavKey.current = navKey;
      setHistory(value => visitFileLocation(value, initialLocation));
    }
  }, [navKey, initialLocation]);
  const navigate = (next: FileLocation) => setHistory(value => visitFileLocation(value, next));

  const dirPath = location.kind === "directory" ? location.path : "";
  const openFilePath = location.kind === "file" ? location.path : null;
  const anchorLine = location.kind === "file" ? location.line : undefined;
  const [includeHidden, setIncludeHidden] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [mutationTarget, setMutationTarget] = useState<FileMutationTarget | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"name" | "content">("name");
  const [fileView, setFileView] = useState<FileView | null>(null);
  const [fileSelection, setFileSelection] = useState<{ visitId: number; start: number | null; end: number | null } | null>(null);
  const [markdownMode, setMarkdownMode] = useState<{ visitId: number; value: "render" | "source" } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [linkError, setLinkError] = useState<number | null>(null);
  const openLinkSequence = useRef(0);
  const breadcrumbScrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const [copiedVisitId, setCopiedVisitId] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);

  const selectionStart = fileSelection?.visitId === visitId ? fileSelection.start : anchorLine ?? null;
  const selectionEnd = fileSelection?.visitId === visitId ? fileSelection.end : anchorLine ?? null;
  const mdMode = markdownMode?.visitId === visitId ? markdownMode.value : anchorLine ? "source" : "render";
  const setRangeRequest = (request: RangeRequest) => setFileView(value => ({
    visitId,
    loaded: value?.visitId === visitId ? value.loaded : null,
    request,
  }));
  const initialRange = useMemo(() => initialFileRange(anchorLine), [anchorLine]);
  const projectId = source.kind==="project"||source.kind==="repository-skill"?source.projectId:undefined;
  const filesChange = useFilesChange(activeProfile?.serverId,activeProfile?.deviceId,source.kind==="thread"?"@unassigned":projectId);
  const lastFilesChange = useRef(filesChange);
  useLayoutEffect(() => {
    if (lastFilesChange.current !== filesChange) {
      lastFilesChange.current = filesChange;
      setFileView(null);
    }
  }, [filesChange]);
  const rangeRequest = fileView?.visitId === visitId ? fileView.request : initialRange;
  const loadedFile = fileView?.visitId === visitId ? fileView.loaded : null;

  const listOptions = (path: string) => ({
    queryKey: ["files", ...scope, path, includeHidden],
    staleTime: 15_000,
    queryFn: ({ signal }: { signal: AbortSignal }) => apiClient!.listFiles(source, path, signal, includeHidden),
  });

  const rangeCacheKey = JSON.stringify([...scope, openFilePath]);
  const metadata = useQuery({
    queryKey: ["files", ...scope, parentDirectory(openFilePath ?? ""), true],
    staleTime: 15_000,
    queryFn: ({ signal }: { signal: AbortSignal }) => apiClient!.listFiles(source, parentDirectory(openFilePath ?? ""), signal, true),
    enabled: Boolean(apiClient && screenActive && openFilePath),
  });
  const fileEntry = metadata.data?.entries.find((entry) => entry.path === openFilePath && entry.kind === "file");
  const sensitivity = fileEntry && (fileEntry.sensitivity ?? "ordinary");
  const metadataWrite = metadata.data?.write;
  const canManageEntry = (entry: FileEntry, write: FileMutationTarget["write"] | undefined) => Boolean(
    write?.entries.some(item => item.path === entry.path) && (entry.kind === "file" || write.move || write.trash)
  );

  const onMutationChanged = (operation?: FileMutation) => {
    if (activeProfile) {
      if(projectId)void invalidateFileMutation(queryClient,activeProfile.serverId,activeProfile.deviceId,projectId);
      else if(source.kind==="thread")void invalidateUnassignedFileMutation(queryClient,activeProfile.serverId,activeProfile.deviceId);
      else void invalidateSharedSkillMutation(queryClient,activeProfile.serverId,activeProfile.deviceId);
    }
    if (!operation || visitRef.current !== visitId || openFilePath !== operation.path) return;
    if (operation.action === "move" || operation.action === "trash") {
      setHistory(initialFileHistory({ kind: "directory", path: parentDirectory(openFilePath) }, source));
    }
  };
  const mutationSheet = mutationTarget && apiClient ? (
    <FileMutationSheet target={mutationTarget} client={apiClient} source={source}
      onClose={() => setMutationTarget(null)} onChanged={onMutationChanged} />
  ) : null;

  const goBack = useCallback(() => {
    if (location.kind === "file" && previous.length) setHistory(previousFileLocation);
    else if (location.kind === "file") onBackFromRoot?.();
    else if (optionsOpen) setOptionsOpen(false);
    else if (searchOpen) { setSearchOpen(false); setSearchQuery(""); Keyboard.dismiss(); }
    else if (previous.length) setHistory(previousFileLocation);
    else onBackFromRoot?.();
  }, [location.kind, onBackFromRoot, optionsOpen, previous.length, searchOpen]);
  const canGoBack = Boolean(previous.length || optionsOpen || searchOpen || onBackFromRoot);
  useAndroidBack(backActive && canGoBack ? goBack : null);

  const followRelativeLink = (target: string, inlineCode: boolean) => {
    const resolved = !project && openFilePath ? relativeFileTarget(openFilePath, target, inlineCode) : null;
    if (!resolved || !apiClient) return undefined;
    return () => {
      const sequence = ++openLinkSequence.current;
      const isCurrent = () => visitRef.current === visitId && sequence === openLinkSequence.current;
      setLinkError(null);
      if (!resolved.path) {
        navigate(ROOT_DIRECTORY);
        return;
      }
      void queryClient.fetchQuery(listOptions(parentDirectory(resolved.path))).then(listing => {
        if (!isCurrent()) return;
        const entry = listing.entries.find(item => item.path === resolved.path && item.sensitivity !== "sensitive");
        if (!entry) {
          setLinkError(visitId);
          return;
        }
        navigate(entry.kind === "dir" ? { kind: "directory", path: entry.path }
          : { kind: "file", path: entry.path, line: resolved.line });
      }).catch(() => { if (isCurrent()) setLinkError(visitId); });
    };
  };

  const offsets = useRef(new Map<string, number>());
  const restored = useRef<string | null>(null);
  useLayoutEffect(() => { restored.current = null; }, [visitId, mdMode, searchMode, searchQuery]);
  const listRef = useRef<FlatList<FileEntry | FileSearchMatch>>(null);
  const contentRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const scrollKey = JSON.stringify([visitId, openFilePath ? mdMode : searchOpen ? searchMode : "", openFilePath ? "" : searchQuery]);
  const listRestoration = useMemo(() => createFileListScrollRestoration(offsets.current.get(scrollKey)), [scrollKey]);
  const { fontScale } = useWindowDimensions();
  // Match the native row geometry, including the separator, before FlatList mounts.
  const rowHeight = PixelRatio.roundToNearestPixel(Math.max(44, Math.ceil(36 * fontScale) + 6) + StyleSheet.hairlineWidth);
  const restoreList = (measured: { viewportHeight?: number; contentHeight?: number }) => {
    const offset = listRestoration.layout(measured);
    if (offset !== null) listRef.current?.scrollToOffset({ offset, animated: false });
  };
  const restoreScroll = (scrollTo: (offset: number) => void) => {
    if (restored.current === scrollKey) return;
    const offset = offsets.current.get(scrollKey);
    if (offset !== undefined) {
      restored.current = scrollKey;
      scrollTo(offset);
    }
  };

  const openImageMime = openFilePath ? imageMimeForPath(openFilePath) : null;

  const imageQuery = useQuery({
    queryKey: ["file-image", ...scope, openFilePath],
    enabled: Boolean(apiClient && screenActive && openFilePath && openImageMime && sensitivity === "ordinary"),
    staleTime: 60_000,
    gcTime: 60_000,
    queryFn: async ({signal}) => {
      const scope=activeProfile!;
      const generation=previewGeneration(scope.serverId);
      const binary=await apiClient!.fetchAuthenticatedBinary(apiClient!.getFileDownloadUrl(source, openFilePath!),{...(openImageMime?{fallbackMimeType:openImageMime}:{}),signal});
      if(signal.aborted)throw new Error("Preview cancelled");
      return (await cacheBinary(binary,`preview-${openFilePath!.split("/").pop()??"image"}`,scope,generation)).uri;
    }
  });

  useEffect(()=>{if(apiClient&&screenActive&&sensitivity==="ordinary"&&imageQuery.data&&!previewExists(imageQuery.data)&&!imageQuery.isFetching&&!imageQuery.isError)void imageQuery.refetch();},[apiClient,screenActive,sensitivity,imageQuery.data,imageQuery.isFetching,imageQuery.isError]);

  const handleDownload = async (path: string) => {
    if (!apiClient || !activeProfile || sensitivity !== "ordinary") return;
    setDownloading(true);
    try {
      const generation = previewGeneration(activeProfile.serverId);
      const binary = await apiClient.fetchAuthenticatedBinary(apiClient.getFileDownloadUrl(source, path));
      if (visitRef.current !== visitId) return;
      await presentBinary(binary, path.split("/").pop() ?? "download", activeProfile, generation);
    } catch (error) {
      if (visitRef.current !== visitId) return;
      Alert.alert(
        locale === "ja" ? "ファイルを開けませんでした" : "Could not open file",
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      setDownloading(false);
    }
  };

  const listQuery = useQuery({
    ...listOptions(dirPath),
    enabled: Boolean(apiClient && screenActive && !openFilePath),
  });

  const debouncedSearch = useDebouncedValue(searchQuery.trim(), 250);
  const searchQueryRes = useQuery({
    queryKey: ["files-search", ...scope, searchMode, debouncedSearch],
    enabled: Boolean(apiClient && screenActive && !openFilePath && searchOpen && debouncedSearch.length > 0),
    gcTime: 30_000,
    staleTime: 10_000,
    queryFn: ({ signal }) => apiClient!.searchFiles(source, debouncedSearch, searchMode, signal)
  });

  const contentQuery = useQuery({
    queryKey: ["file-content-range", ...scope, openFilePath, rangeRequest, filesChange],
    enabled: Boolean(apiClient && screenActive && openFilePath && rangeRequest && !openImageMime && sensitivity === "ordinary"),
    gcTime: 30_000,
    queryFn: ({ signal }) => apiClient!.readFileContent(source, openFilePath!, { ...rangeRequest!, signal })
  });

  useEffect(() => {
    const incoming = contentQuery.data;
    if (!apiClient || !incoming || contentQuery.isFetching || sensitivity !== "ordinary" ||
        incoming.path !== openFilePath || incoming.rootId !== (workspace?.rootId ?? "primary") ||
        !rangeRequest || visitRef.current !== visitId) return;
    // A cached range can restore its previous scroll position only after the current revision is confirmed.
    const merged = mergeFileRange(fileRangeCache.get(rangeCacheKey), incoming);
    fileRangeCache.set(rangeCacheKey, merged);
    setFileView({ visitId, loaded: merged, request: null });
  }, [apiClient, contentQuery.data, contentQuery.isFetching, openFilePath, workspace?.rootId, rangeCacheKey, rangeRequest, sensitivity, visitId]);

  const handleTapLine = (line: number) => {
    if (selectionStart === null) setFileSelection({ visitId, start: line, end: line });
    else if (selectionStart === line && selectionEnd === line) setFileSelection({ visitId, start: null, end: null });
    else setFileSelection({ visitId, start: Math.min(selectionStart, line), end: Math.max(selectionStart, line) });
  };

  const rememberOffset = (offset: number) => { offsets.current.set(scrollKey, offset); };
  const restoreContent = () => restoreScroll(y => contentRef.current?.scrollTo({ y, animated: false }));

  if (openFilePath) {
    const isSensitive = sensitivity === "sensitive" || (
      contentQuery.error instanceof NexusApiError && contentQuery.error.code === "sensitive_reveal_required"
    );
    const sensitive = Boolean(project && isSensitive);
    const blockedSensitive = !project && isSensitive;
    const file = !isSensitive && sensitivity === "ordinary" && loadedFile?.path === openFilePath ? loadedFile : null;
    const isMarkdown = file?.language === "markdown";
    const selLo = selectionStart !== null && selectionEnd !== null ? Math.min(selectionStart, selectionEnd) : null;
    const selHi = selectionStart !== null && selectionEnd !== null ? Math.max(selectionStart, selectionEnd) : null;

    return (
      <View style={styles.root}>
        {mutationSheet}
        <View style={[styles.topBar, { borderBottomColor: colors.border.subtle, backgroundColor: colors.bg.subtle }]}>
          {previous.length ? <Pressable
            onPress={goBack}
            hitSlop={4}
            style={styles.backLink}
            accessibilityRole="button"
            accessibilityLabel={t("back")}
          >
            <ArrowLeft size={19} color={colors.accent.text} strokeWidth={1.75} />
          </Pressable> : null}
          <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "600", flex: 1, minWidth: 0 }}>
            {openFilePath}
          </Text>
          {isMarkdown ? (
            <View style={[styles.segment, { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle }]}>
              {(["render", "source"] as const).map((m) => (
                <Pressable
                  key={m}
                  onPress={() => setMarkdownMode({ visitId, value: m })}
                  style={[
                    styles.segBtn,
                    mdMode === m && { backgroundColor: colors.accent.soft }
                  ]}
                >
                  <Text style={{ color: mdMode === m ? colors.accent.text : colors.fg.secondary, fontSize: 12, fontWeight: "600" }}>
                    {m === "render" ? t("filesRender") : t("filesSource")}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {!workspace ? <Pressable accessibilityRole="button" accessibilityLabel={t("skillOpenFolder")}
            onPress={() => navigate(ROOT_DIRECTORY)} style={styles.optionsButton}>
            <FolderOpen size={18} color={colors.fg.secondary} />
          </Pressable> : null}
          {file && !file.isBinary ? (
            <Pressable
              onPress={() => {
                const isPartial = file.startLine > 1 || file.hasMore;
                void Clipboard.setStringAsync(file.lines.join("\n")).then(() => {
                  setCopiedVisitId(visitId);
                  if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                  copyTimerRef.current = setTimeout(() => {
                    setCopiedVisitId(current => (current === visitId ? null : current));
                  }, 1500);
                  if (isPartial) {
                    Alert.alert(
                      locale === "ja" ? "読み込み済み範囲をコピーしました" : "Copied loaded lines",
                      locale === "ja"
                        ? `${file.startLine}–${file.endLine} / ${file.totalLines} 行のみコピーされました。`
                        : `Only lines ${file.startLine}–${file.endLine} of ${file.totalLines} were loaded and copied.`
                    );
                  }
                }).catch(() => {});
              }}
              accessibilityRole="button"
              accessibilityLabel={copiedVisitId === visitId ? t("copied") : t("copy")}
              style={styles.optionsButton}
            >
              {copiedVisitId === visitId
                ? <Check size={16} color={colors.status.success} />
                : <Copy size={16} color={colors.fg.secondary} />}
            </Pressable>
          ) : null}
          {fileEntry && metadataWrite && canManageEntry(fileEntry, metadataWrite) ? (
            <Pressable accessibilityRole="button" accessibilityLabel={locale === "ja" ? "ファイル操作" : "File actions"}
              onPress={() => setMutationTarget({ directory: parentDirectory(fileEntry.path), entry: fileEntry, write: metadataWrite })}
              style={styles.optionsButton}>
              <Ellipsis size={18} color={colors.fg.secondary} />
            </Pressable>
          ) : null}
        </View>

        {sensitive ? (
          screenActive && apiClient ? (
            <SensitiveFileView key={JSON.stringify([rangeCacheKey, visitId])} client={apiClient}
              projectId={project!.projectId} rootId={project!.rootId} path={openFilePath} anchorLine={anchorLine} />
          ) : null
        ) : blockedSensitive ? (
          <View style={styles.center}>
            <Text style={{ color: colors.fg.secondary, fontSize: 14, textAlign: "center" }}>
              {locale === "ja" ? "この領域では機密ファイルを表示できません。" : "Sensitive files cannot be opened in this view."}
            </Text>
          </View>
        ) : sensitivity === undefined ? (
          <View style={styles.center}>
            {metadata.isPending ? <ActivityIndicator color={colors.fg.secondary} /> : (
              <Pressable onPress={() => void metadata.refetch()} accessibilityRole="button">
                <Text style={{ color: colors.status.danger }}>{t("loadFailed")} · {t("retry")}</Text>
              </Pressable>
            )}
          </View>
        ) : openImageMime ? (
          <View style={[styles.center, { gap: 12 }]}>
            {imageQuery.isLoading ? (
              <ActivityIndicator color={colors.fg.secondary} />
            ) : imageQuery.data ? (
              <Image
                source={{ uri: imageQuery.data }}
                resizeMode="contain"
                accessibilityLabel={openFilePath}
                style={styles.imagePreview}
              />
            ) : (
              <Text style={{ color: colors.fg.secondary, fontSize: 14, textAlign: "center" }}>
                {imageQuery.error instanceof Error ? imageQuery.error.message : t("missingField")}
              </Text>
            )}
            <Pressable
              disabled={downloading}
              onPress={() => void handleDownload(openFilePath)}
              style={[styles.downloadBtn, { borderColor: colors.border.default, borderRadius: radius.pill }]}
            >
              <Download size={15} color={colors.fg.primary} />
              <Text style={{ color: colors.fg.primary, fontWeight: "600", fontSize: 13 }}>
                {locale === "ja" ? "開く / 共有" : "Open / Share"}
              </Text>
            </Pressable>
          </View>
        ) : !file && !contentQuery.isError ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.fg.secondary} />
          </View>
        ) : contentQuery.isError && !file ? (
          <View style={styles.center}>
            <Pressable
              onPress={() => void contentQuery.refetch()}
              style={[styles.downloadBtn, { borderColor: colors.border.default, borderRadius: radius.pill }]}
            >
              <Text style={{ color: colors.status.danger }}>{t("loadFailed")} · {t("retry")}</Text>
            </Pressable>
          </View>
        ) : file?.isBinary ? (
          <View style={[styles.center, { gap: 12 }]}>
            <Text style={{ color: colors.fg.secondary, fontSize: 14 }}>
              {`Binary file (${Math.round(file.sizeBytes / 1024)} KB)`}
            </Text>
            <Pressable
              disabled={downloading}
              onPress={() => void handleDownload(file.path)}
              style={[styles.downloadBtn, { borderColor: colors.border.default, borderRadius: radius.pill }]}
            >
              {downloading ? (
                <ActivityIndicator size="small" color={colors.fg.secondary} />
              ) : (
                <Download size={15} color={colors.fg.primary} />
              )}
              <Text style={{ color: colors.fg.primary, fontWeight: "600", fontSize: 13 }}>
                {locale === "ja" ? "ダウンロードして開く / 共有" : "Download to open / share"}
              </Text>
            </Pressable>
          </View>
        ) : file && isMarkdown && mdMode === "render" ? (
          <ScrollView key={scrollKey} ref={contentRef} onContentSizeChange={restoreContent}
            onScroll={event => rememberOffset(event.nativeEvent.contentOffset.y)} scrollEventThrottle={32}
            contentContainerStyle={{ padding: 16, gap: 12 }}>
            {file.hasMoreBefore ? (
              <Pressable
                onPress={() => setRangeRequest({
                  startLine: Math.max(1, file.startLine - FILE_PAGE_LINES),
                  endLine: file.startLine - 1,
                  revision: file.revision
                })}
                style={[styles.loadMoreBtn, { borderColor: colors.border.subtle }]}
              >
                <Text style={{ color: colors.accent.text, fontWeight: "600", fontSize: 13 }}>{t("filesLoadMore")}</Text>
              </Pressable>
            ) : null}
            <MarkdownContent text={file.lines.join("\n")} relativeLink={project ? undefined : followRelativeLink} />
            {linkError === visitId ? <Text accessibilityRole="alert" style={{ color: colors.status.attention }}>{t("fileLinkUnavailable")}</Text> : null}
            {file.hasMore ? (
              <Pressable
                onPress={() => setRangeRequest({
                  startLine: file.endLine + 1,
                  endLine: file.endLine + FILE_PAGE_LINES,
                  revision: file.revision
                })}
                style={[styles.loadMoreBtn, { borderColor: colors.border.subtle }]}
              >
                <Text style={{ color: colors.accent.text, fontWeight: "600", fontSize: 13 }}>{t("filesLoadMore")}</Text>
              </Pressable>
            ) : null}
          </ScrollView>
        ) : file ? (
          <ScrollView key={scrollKey} ref={contentRef} onContentSizeChange={restoreContent}
            onScroll={event => rememberOffset(event.nativeEvent.contentOffset.y)} scrollEventThrottle={32}
            contentContainerStyle={{ paddingBottom: selLo !== null && selHi !== null && workspace && onAskAi ? 84 : 16 }}
            style={{ flex: 1, backgroundColor: colors.code.bg }}>
            <ScrollView horizontal={!codeSurface.wordBreak} showsHorizontalScrollIndicator>
              <View style={{ paddingVertical: 8 }}>
                {file.hasMoreBefore ? (
                  <Pressable
                    onPress={() => setRangeRequest({
                      startLine: Math.max(1, file.startLine - FILE_PAGE_LINES),
                      endLine: file.startLine - 1,
                      revision: file.revision
                    })}
                    style={[styles.loadMoreBtn, { borderColor: colors.border.subtle }]}
                  >
                    <Text style={{ color: colors.accent.text, fontWeight: "600", fontSize: 13 }}>
                      {`1–${file.startLine - 1} · ${t("filesLoadMore")}`}
                    </Text>
                  </Pressable>
                ) : null}
                {file.lines.map((line, i) => {
                  const lineNo = file.startLine + i;
                  const isSelected = selLo !== null && selHi !== null && lineNo >= selLo && lineNo <= selHi;
                  return (
                    <Pressable
                      key={lineNo}
                      onLayout={lineNo === anchorLine ? event => {
                        if (restored.current === scrollKey || offsets.current.has(scrollKey)) return;
                        restored.current = scrollKey;
                        contentRef.current?.scrollTo({ y: Math.max(0, event.nativeEvent.layout.y - codeSurface.rowHeight * 2), animated: false });
                      } : undefined}
                      onPress={() => handleTapLine(lineNo)}
                      style={[
                        styles.codeRow,
                        {
                          minHeight: codeSurface.rowHeight,
                          backgroundColor: isSelected ? colors.code.selectionBg : "transparent"
                        }
                      ]}
                    >
                      <View
                        style={[
                          styles.gutter,
                          { width: codeSurface.gutterWidth, backgroundColor: colors.code.gutterBg }
                        ]}
                      >
                        <Text
                          style={{
                            fontFamily: MONO_FONT_FAMILY,
                            fontSize: codeSurface.lineNumberFontSize,
                            lineHeight: codeSurface.lineHeight,
                            color: colors.code.lineNumber,
                            fontVariant: [...TABULAR_NUMS]
                          }}
                        >
                          {lineNo}
                        </Text>
                      </View>
                      <Text
                        selectable
                        style={{
                          fontFamily: MONO_FONT_FAMILY,
                          fontSize: codeSurface.fontSize,
                          lineHeight: codeSurface.lineHeight,
                          color: colors.fg.primary,
                          paddingHorizontal: 10,
                          flexShrink: codeSurface.wordBreak ? 1 : 0
                        }}
                      >
                        {line || " "}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>

            {file.hasMore ? (
              <Pressable
                onPress={() => setRangeRequest({
                  startLine: file.endLine + 1,
                  endLine: file.endLine + FILE_PAGE_LINES,
                  revision: file.revision
                })}
                style={[styles.loadMoreBtn, { borderTopColor: colors.border.subtle }]}
              >
                <Text style={{ color: colors.accent.text, fontWeight: "600", fontSize: 13 }}>
                  {`${file.startLine}–${file.endLine} / ${file.totalLines} · ${t("filesLoadMore")}`}
                </Text>
              </Pressable>
            ) : null}
          </ScrollView>
        ) : null}

        {selLo !== null && selHi !== null && file && workspace && onAskAi ? (
          <View
            style={[
              styles.askAiBar,
              { backgroundColor: colors.bg.raised, borderColor: colors.border.default, borderRadius: radius.pill }
            ]}
          >
            <Text style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "500", flex: 1 }}>
              {t("selectedLines", { start: selLo, end: selHi })}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cancel")}
              hitSlop={8}
              onPress={() => setFileSelection({ visitId, start: null, end: null })}
              style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
            >
              <X size={16} color={colors.fg.secondary} />
            </Pressable>
            <Pressable
              onPress={() => {
                const snippet = file.lines
                  .slice(selLo - file.startLine, selHi - file.startLine + 1)
                  .join("\n");
                onAskAi(
                  {
                    rootId: file.rootId,
                    path: file.path,
                    revision: file.revision,
                    startLine: selLo,
                    endLine: selHi
                  },
                  snippet
                );
              }}
              style={[styles.askAiBtn, { backgroundColor: colors.accent.solid, borderRadius: radius.pill }]}
            >
              <Sparkles size={14} color={colors.fg.onAccent} />
              <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 13 }}>{t("askAi")}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  }

  const retainOnError = (error: unknown) => error instanceof NexusApiError && error.kind === "network";
  const listing = apiClient && (!listQuery.isError || retainOnError(listQuery.error)) ? listQuery.data : undefined;
  const showingSearch = searchOpen && searchQuery.trim().length > 0;
  const currentSearch = searchQuery.trim() === debouncedSearch;
  const searchData = apiClient && currentSearch && (!searchQueryRes.isError || retainOnError(searchQueryRes.error)) ? searchQueryRes.data : undefined;
  const listRows: Array<FileEntry | FileSearchMatch> = showingSearch
    ? (searchData?.matches ?? [])
    : (listing?.entries ?? []);
  const listLoading = showingSearch
    ? !currentSearch || (searchQueryRes.isLoading && !searchData)
    : listQuery.isLoading && !listing;
  const listError = showingSearch ? currentSearch && searchQueryRes.isError : listQuery.isError;
  const hasListData = showingSearch ? !!searchData : !!listing;
  const mutationAllowed = !!listing?.write && !listQuery.isError && !listQuery.isFetching;
  return (
    <View style={styles.root}>
      {mutationSheet}
      <View style={[styles.topBar, { borderBottomColor: colors.border.subtle, backgroundColor: colors.bg.subtle }]}>
        {previous.length ? <Pressable accessibilityRole="button" onPress={goBack} style={styles.backLink}>
          <Text style={{ color: colors.accent.text, fontSize: 13, fontWeight: "600" }}>← {t("back")}</Text>
        </Pressable> : null}
        <ScrollView
          ref={breadcrumbScrollRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.breadcrumbs}
          onContentSizeChange={() => breadcrumbScrollRef.current?.scrollToEnd({ animated: false })}
        >
          {(listing?.breadcrumbs ?? [{ name: rootLabel, path: "" }]).map((crumb, idx, arr) => (
            <React.Fragment key={crumb.path}>
              <Pressable onPress={() => navigate({ kind: "directory", path: crumb.path })}>
                <Text
                  style={{
                    color: idx === arr.length - 1 ? colors.fg.primary : colors.accent.text,
                    fontSize: 13,
                    fontWeight: idx === arr.length - 1 ? "600" : "500"
                  }}
                >
                  {crumb.name}
                </Text>
              </Pressable>
              {idx < arr.length - 1 ? <ChevronRight size={14} color={colors.fg.muted} /> : null}
            </React.Fragment>
          ))}
        </ScrollView>
        <Pressable onPress={() => {
          setOptionsOpen(false);
          if (searchOpen) { Keyboard.dismiss(); setSearchQuery(""); }
          setSearchOpen(!searchOpen);
        }} hitSlop={8} accessibilityRole="button" accessibilityLabel={searchOpen ? t("close") : "Search files"}>
          {searchOpen ? <X size={18} color={colors.fg.secondary} /> : <Search size={18} color={colors.fg.secondary} />}
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={listError ? t("loadFailed") + " · " + t("retry") : (locale === "ja" ? "更新" : "Refresh")}
          onPress={() => void (showingSearch ? searchQueryRes.refetch() : listQuery.refetch())}
          style={styles.optionsButton}>
          <RefreshCw size={18} color={listError ? colors.status.danger : colors.fg.secondary} />
        </Pressable>
        {workspace || listing?.write ? <Pressable onPress={() => setOptionsOpen(!optionsOpen)} style={styles.optionsButton}
          accessibilityRole="button" accessibilityLabel={t("filesOptions")} accessibilityState={{ expanded: optionsOpen }}>
          <Ellipsis size={18} color={colors.fg.secondary} />
        </Pressable> : null}
      </View>

      {optionsOpen && listing?.write && !showingSearch ? (
        <Pressable accessibilityRole="button" disabled={!mutationAllowed} style={[styles.entryRow, { borderBottomColor: colors.border.subtle, opacity: mutationAllowed ? 1 : 0.5 }]}
          onPress={() => {
            setOptionsOpen(false);
            setMutationTarget({ directory: dirPath, write: listing.write! });
          }}>
          <Text style={{ color: colors.fg.primary }}>{locale === "ja" ? "新規作成 / アップロード" : "Create / Upload"}</Text>
        </Pressable>
      ) : null}

      {optionsOpen && workspace ? (
        <Pressable onPress={() => {
          if (includeHidden && listing?.normallyHidden) navigate(ROOT_DIRECTORY);
          setIncludeHidden(!includeHidden);
          setOptionsOpen(false);
        }} style={[styles.entryRow, { borderBottomColor: colors.border.subtle }]} accessibilityRole="button">
          <Text style={{ color: colors.fg.primary }}>{includeHidden ? t("filesHideHidden") : t("filesShowHidden")}</Text>
        </Pressable>
      ) : null}

      {searchOpen ? (
        <View style={[styles.searchBox, { borderBottomColor: colors.border.subtle }]}>
          <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: colors.bg.subtle, borderRadius: radius.sm }}>
            <TextInput
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder={locale === "ja" ? "ファイル名・本文を検索…" : "Search filename or text..."}
              placeholderTextColor={colors.fg.muted}
              returnKeyType="search"
              accessibilityLabel={locale === "ja" ? "ファイル検索" : "Search files"}
              style={[
                styles.searchInput,
                { flex: 1, color: colors.fg.primary }
              ]}
            />
            {searchQuery.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={locale === "ja" ? "検索をクリア" : "Clear search"}
                onPress={() => setSearchQuery("")}
                hitSlop={8}
                style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
              >
                <X size={16} color={colors.fg.muted} />
              </Pressable>
            ) : null}
          </View>
          <View style={styles.searchModes} accessibilityRole="radiogroup">
            {(["name", "content"] as const).map((m) => (
              <Pressable
                key={m}
                accessibilityRole="radio"
                accessibilityState={{ selected: searchMode === m }}
                onPress={() => setSearchMode(m)}
                style={[
                  styles.modeChip,
                  {
                    backgroundColor: searchMode === m ? colors.accent.soft : colors.bg.subtle,
                    borderRadius: radius.pill
                  }
                ]}
              >
                <Text style={{ color: searchMode === m ? colors.accent.text : colors.fg.secondary, fontSize: 12, fontWeight: "600" }}>
                  {m === "name" ? (locale === "ja" ? "名前" : "Name") : (locale === "ja" ? "本文" : "Content")}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      {listLoading ? (
        <ActivityIndicator style={{ marginTop: 24 }} color={colors.fg.secondary} />
      ) : listError && !hasListData ? (
        <Pressable
          onPress={() => void (showingSearch ? searchQueryRes.refetch() : listQuery.refetch())}
          style={{ padding: 20 }}
        >
          <Text style={{ color: colors.status.danger, textAlign: "center" }}>{t("loadFailed")} · {t("retry")}</Text>
        </Pressable>
      ) : (
        <FlatList
          key={scrollKey}
          ref={listRef}
          onScroll={event => {
            const offset = event.nativeEvent.contentOffset.y;
            if (listRestoration.acceptOffset(offset)) rememberOffset(offset);
          }}
          onScrollBeginDrag={event => {
            listRestoration.interrupt();
            rememberOffset(event.nativeEvent.contentOffset.y);
          }}
          scrollEventThrottle={32}
          onLayout={event => restoreList({ viewportHeight: event.nativeEvent.layout.height })}
          onContentSizeChange={(_width, height) => restoreList({ contentHeight: height })}
          data={listRows}
          initialScrollIndex={listRestoration.initialIndex(rowHeight, listRows.length)}
          getItemLayout={(_data, index) => ({ length: rowHeight, offset: rowHeight * index, index })}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: 24, flexGrow: listRows.length === 0 ? 1 : 0 }}
          keyExtractor={(item, index) => `${item.path}:${"kind" in item ? item.kind : item.lineNumber ?? index}`}
          ListEmptyComponent={
            <Text style={{ padding: 20, textAlign: "center", color: colors.fg.secondary }}>
              {showingSearch ? t("noSearchResults") : locale === "ja" ? "フォルダは空です" : "Folder is empty"}
            </Text>
          }
          renderItem={({ item }) => {
            if (!("kind" in item)) {
              return (
                <Pressable
                  onPress={() => {
                    Keyboard.dismiss();
                    navigate({ kind: "file", path: item.path, line: item.lineNumber });
                  }}
                  style={({ pressed }) => [
                    styles.entryRow,
                    { height: rowHeight, borderBottomColor: colors.border.subtle, backgroundColor: pressed ? colors.bg.pressed : "transparent" }
                  ]}
                >
                  <FileCode size={16} color={colors.fg.secondary} />
                  <View style={{ flex: 1 }}>
                    <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: colors.fg.primary, fontSize: 14 }}>
                      {item.path}{item.lineNumber ? `:${item.lineNumber}` : ""}
                    </Text>
                    {item.snippet ? (
                      <Text numberOfLines={1} style={{ color: colors.fg.muted, fontSize: 12, fontFamily: MONO_FONT_FAMILY }}>
                        {item.snippet}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            }
            return (
              <View style={[styles.manageableRow, { height: rowHeight, borderBottomColor: colors.border.subtle }]}>
                <Pressable
                  onPress={() => {
                    navigate({ kind: item.kind === "dir" ? "directory" : "file", path: item.path });
                  }}
                  style={({ pressed }) => [
                    styles.entryRow, styles.entryOpen,
                    { backgroundColor: pressed ? colors.bg.pressed : "transparent" }
                  ]}
                >
                  {item.kind === "dir" ? (
                    <Folder size={17} color={colors.accent.text} strokeWidth={1.75} />
                  ) : item.sensitivity === "sensitive" ? (
                    <LockKeyhole size={16} color={colors.fg.secondary} />
                  ) : (
                    <FileCode size={17} color={colors.fg.secondary} strokeWidth={1.75} />
                  )}
                  <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 14, flex: 1 }}>{item.name}</Text>
                  {item.sensitivity === "sensitive" ? (
                    <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{t("filesSensitive")}</Text>
                  ) : item.kind === "file" ? (
                    <Text style={{ color: colors.fg.muted, fontSize: 12, fontVariant: [...TABULAR_NUMS] }}>
                      {item.size < 1024 ? `${item.size} B` : `${(item.size / 1024).toFixed(1)} KB`}
                    </Text>
                  ) : <ChevronRight size={15} color={colors.fg.muted} />}
                </Pressable>
                {listing?.write && canManageEntry(item, listing.write) ? (
                  <Pressable accessibilityRole="button" disabled={!mutationAllowed} accessibilityLabel={locale === "ja" ? `${item.name} の操作` : `Actions for ${item.name}`}
                    onPress={() => setMutationTarget({ directory: dirPath, entry: item, write: listing.write! })} style={[styles.optionsButton, { opacity: mutationAllowed ? 1 : 0.5 }]}>
                    <Ellipsis size={18} color={colors.fg.secondary} />
                  </Pressable>
                ) : null}
              </View>
            );
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1
  },
  optionsButton: { minWidth: 36, minHeight: 44, alignItems: "center", justifyContent: "center" },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    minHeight: 44,
    borderBottomWidth: 1
  },
  backLink: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center"
  },
  breadcrumbs: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4
  },
  segment: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden"
  },
  segBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4
  },
  searchBox: {
    padding: 12,
    gap: 8,
    borderBottomWidth: 1
  },
  searchInput: {
    minHeight: 40,
    paddingHorizontal: 12,
    fontSize: 14
  },
  searchModes: {
    flexDirection: "row",
    gap: 8
  },
  modeChip: {
    paddingHorizontal: 12,
    paddingVertical: 5
  },
  entryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    minHeight: 44,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  manageableRow: { flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth, paddingRight: 6 },
  entryOpen: { flex: 1, alignSelf: "stretch", borderBottomWidth: 0 },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24
  },
  codeRow: {
    flexDirection: "row",
    alignItems: "flex-start"
  },
  gutter: {
    alignItems: "flex-end",
    paddingRight: 8
  },
  imagePreview: {
    width: "100%",
    height: 360
  },
  downloadBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    minHeight: 40,
    borderWidth: 1
  },
  loadMoreBtn: {
    padding: 14,
    alignItems: "center",
    borderTopWidth: 1
  },
  askAiBar: {
    position: "absolute",
    bottom: 14,
    left: 16,
    right: 16,
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 8,
    paddingLeft: 16,
    paddingRight: 8,
    borderWidth: 1,
    shadowColor: "#000",
    shadowOpacity: 0.14,
    shadowRadius: 8,
    elevation: 4
  },
  askAiBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8
  }
});
