import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowUp, Folder } from "lucide-react-native";

import { NexusApiError, type NexusApiClient } from "@nexus/client/client";
import type { RegisteredProjectReference } from "@nexus/client/types";
import { URL_INPUT_PROPS } from "../../components/keyboard";
import { useTheme } from "../../theme";
import { ProjectAddButton, ProjectAddField, ProjectAddNote, ProjectAddRow } from "./ProjectAddControls";
import { isOldProjectServer, projectAddError, useProjectAddCopy } from "./projectAddCopy";
import { folderQueryForInput } from "./projectFolderInput";

export type ProjectFolderSelection = { path: string; registered: RegisteredProjectReference | null };
const folderStorageKey = (serverId: string) => `nexus.project-folders.last.${serverId}`;
const trailingSlash = (value: string) => value.replace(/\/?$/, "/");

export function ProjectFolderPicker({ client, serverId, deviceId, initialPath, onSelect, allowManual = false }: {
  client: NexusApiClient; serverId: string; deviceId: string; initialPath?: string;
  onSelect: (folder: ProjectFolderSelection) => void; allowManual?: boolean;
}) {
  const copy = useProjectAddCopy();
  const { theme: { colors } } = useTheme();
  const [input, setInput] = useState(initialPath ? trailingSlash(initialPath) : "");
  const [debounced, setDebounced] = useState(input);
  const [loadingSaved, setLoadingSaved] = useState(!initialPath);
  const [fromStorage, setFromStorage] = useState(false);
  const [selectionError, setSelectionError] = useState<unknown>(null);
  const [selecting, setSelecting] = useState(false);
  const selectionRequest = useRef<AbortController | null>(null);
  useEffect(() => () => { selectionRequest.current?.abort(); }, []);

  useEffect(() => {
    if (initialPath) return;
    let active = true;
    void AsyncStorage.getItem(folderStorageKey(serverId)).then((stored) => {
      if (active && stored) {
        setInput(trailingSlash(stored));
        setDebounced(trailingSlash(stored));
        setFromStorage(true);
      }
    }).catch(() => undefined).finally(() => { if (active) setLoadingSaved(false); });
    return () => { active = false; };
  }, [initialPath, serverId]);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(input), 200);
    return () => clearTimeout(timer);
  }, [input]);

  const query = folderQueryForInput(debounced);
  const matchesInput = input === debounced;
  const folders = useInfiniteQuery({
    queryKey: ["project-folders", serverId, deviceId, query?.path ?? null, query?.prefix ?? null],
    queryFn: ({ signal, pageParam }) => client.listProjectFolders({ ...query, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(query) && matchesInput && !loadingSaved,
    retry: false
  });
  useEffect(() => {
    const stale = folders.error instanceof NexusApiError &&
      ["project_path_not_directory", "project_path_not_allowed", "project_path_unreadable"].includes(folders.error.code ?? "");
    if (fromStorage && stale && matchesInput) {
      setInput("");
      setDebounced("");
      setFromStorage(false);
      void AsyncStorage.removeItem(folderStorageKey(serverId)).catch(() => undefined);
    }
  }, [folders.error, fromStorage, matchesInput, serverId]);

  const update = (value: string, browse = false) => {
    setFromStorage(false);
    setSelectionError(null);
    setInput(value);
    if (browse) setDebounced(value);
  };
  const first = matchesInput ? folders.data?.pages[0] : undefined;
  const olderServer = isOldProjectServer(folders.error);
  const manualPath = input.trim();
  const validManual = Boolean(manualPath && folderQueryForInput(manualPath));

  const select = async () => {
    if (selectionRequest.current) return;
    setSelectionError(null);
    if (olderServer && allowManual && validManual) {
      onSelect({ path: manualPath, registered: null });
      return;
    }
    const selectedPath = manualPath || first?.currentPath;
    if (!selectedPath) return;
    const controller = new AbortController();
    selectionRequest.current = controller;
    setSelecting(true);
    try {
      const result = await client.listProjectFolders({ path: selectedPath }, controller.signal);
      if (!result.currentPath || controller.signal.aborted) return;
      void AsyncStorage.setItem(folderStorageKey(serverId), result.currentPath).catch(() => undefined);
      onSelect({ path: result.currentPath, registered: result.registered });
    } catch (error) {
      if (!controller.signal.aborted) setSelectionError(error);
    } finally {
      selectionRequest.current = null;
      if (!controller.signal.aborted) setSelecting(false);
    }
  };

  const entries = matchesInput ? folders.data?.pages.flatMap((page) => page.entries) ?? [] : [];
  const error = selectionError ?? (matchesInput ? folders.error : null);
  return (
    <View style={{ gap: 10 }}>
      <ProjectAddField {...URL_INPUT_PROPS} label={copy("path")} value={input}
        editable={!loadingSaved && !selecting} onChangeText={update} maxLength={2048} placeholder="~/workspace/" />
      {olderServer ? <ProjectAddNote>{copy("olderServer")}</ProjectAddNote> : null}
      {!olderServer && error ? <ProjectAddNote error>{copy(projectAddError(error))}</ProjectAddNote> : null}
      {!olderServer && error && !selectionError ? (
        <ProjectAddButton label={copy("retry")} onPress={() => { void folders.refetch(); }} secondary />
      ) : null}
      {!query && matchesInput ? <ProjectAddNote>{copy("pathInvalid")}</ProjectAddNote> : null}
      {loadingSaved || (!olderServer && (!matchesInput || folders.isFetching && !first)) ? (
        <ActivityIndicator accessibilityLabel={copy("loading")} color={colors.fg.secondary} />
      ) : null}
      {first?.currentPath ? <ProjectAddNote>{first.currentPath}</ProjectAddNote> : null}
      <ProjectAddButton label={copy("selectFolder")} onPress={() => { void select(); }} busy={selecting}
        disabled={loadingSaved || (olderServer ? !allowManual || !validManual : !validManual && !first?.currentPath)} />
      {first?.roots && first.roots.length > 1 ? first.roots.map((root) => (
        <ProjectAddRow key={root} label={root} selected={root === first.currentPath}
          onPress={() => update(trailingSlash(root), true)} disabled={selecting} />
      )) : null}
      {first?.parentPath ? <ProjectAddRow label={copy("parentFolder")}
        icon={<ArrowUp size={17} color={colors.fg.secondary} />}
        onPress={() => update(trailingSlash(first.parentPath!), true)} disabled={selecting} /> : null}
      {first && !first.currentPath ? <ProjectAddNote>{copy("noRoots")}</ProjectAddNote> : null}
      {first?.currentPath && entries.length === 0 && !folders.isFetching ? <ProjectAddNote>{copy("noFolders")}</ProjectAddNote> : null}
      {entries.map((entry) => <ProjectAddRow key={entry.name} label={entry.name}
        detail={entry.registered ? `${copy("registered")} · ${entry.registered.name}` : undefined}
        icon={<Folder size={17} color={colors.fg.secondary} />}
        onPress={() => update(trailingSlash(entry.path), true)} disabled={selecting} />)}
      {folders.hasNextPage && matchesInput ? (
        <ProjectAddButton label={copy("loadMore")} onPress={() => { void folders.fetchNextPage(); }} secondary busy={folders.isFetchingNextPage} />
      ) : null}

    </View>
  );
}
