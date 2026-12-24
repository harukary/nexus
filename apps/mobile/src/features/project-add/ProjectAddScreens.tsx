import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Folder, FolderPlus, GitBranch, GitFork } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { NexusApiError } from "@nexus/client/client";
import { KeyboardAvoidingScreen, URL_INPUT_PROPS, useKeyboardVisible } from "../../components/keyboard";
import { useScreenActive } from "../../state/screenActivity";
import { useTheme } from "../../theme";
import { ProjectAddButton, ProjectAddField, ProjectAddNote, ProjectAddRow } from "./ProjectAddControls";
import { projectAddMethods, useProjectAdd, useProjectAddDraft, type ProjectAddMethod } from "./ProjectAddState";
import { ProjectFolderPicker } from "./ProjectFolderPicker";
import { projectAddError, useProjectAddCopy } from "./projectAddCopy";
import { isValidProjectFolderName } from "./projectFolderInput";

const methodIcon = { new: FolderPlus, local: Folder, git: GitBranch, github: GitFork };

function ProjectAddPage({ title, environment, children }: { title: string; environment?: string; children: React.ReactNode }) {
  const copy = useProjectAddCopy();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const { theme: { colors } } = useTheme();
  return (
    <KeyboardAvoidingScreen style={{ backgroundColor: colors.bg.canvas, paddingTop: insets.top }}>
      <View style={[styles.header, { borderBottomColor: colors.border.subtle }]}>
        <Pressable style={styles.back} accessibilityRole="button" accessibilityLabel={copy("back")}
          onPress={() => router.canGoBack() ? router.back() : router.replace("/(tabs)")}>
          <ArrowLeft size={22} color={colors.fg.primary} />
        </Pressable>
        <View style={{ flex: 1, paddingVertical: 8 }}>
          <Text accessibilityRole="header" style={{ color: colors.fg.primary, fontSize: 18, fontWeight: "700" }}>{title}</Text>
          {environment ? <Text style={{ color: colors.fg.secondary, fontSize: 13 }} numberOfLines={2}>{environment}</Text> : null}
        </View>
      </View>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.content, { paddingBottom: keyboardVisible ? 12 : Math.max(insets.bottom, 16) }]}>
        {children}
      </ScrollView>
    </KeyboardAvoidingScreen>
  );
}

function ProjectCreationProgress() {
  const { pending, pendingHost, operation, clearPending, openProject } = useProjectAdd();
  const screenActive = useScreenActive();
  const copy = useProjectAddCopy();
  const { theme: { colors } } = useTheme();
  const [actionError, setActionError] = useState<unknown>(null);
  const [recovering, setRecovering] = useState(false);
  const result = operation.data;

  useEffect(() => {
    if (!screenActive || !pending || result?.status !== "succeeded" || !result.project) return;
    void openProject(pending.serverId, result.project, true).catch(setActionError);
  }, [screenActive, pending, result]);

  if (!pending) return null;
  const terminal = result && (result.status === "failed" || result.status === "interrupted");
  const rejected = operation.error instanceof NexusApiError &&
    operation.error.statusCode !== undefined && operation.error.statusCode < 500;
  const resumeRegistration = result?.retainedDirectory && result.error === "project_registration_failed";
  const displayError = actionError ?? operation.error ?? result?.error ??
    (pendingHost?.client ? null : "offline");

  const recoverRegistration = async () => {
    if (!pendingHost?.client || !result || recovering) return;
    setRecovering(true);
    setActionError(null);
    try {
      const response = await pendingHost.client.createProject({ path: result.destination });
      await openProject(pending.serverId, response.project, true);
    } catch (error) {
      setActionError(error);
    } finally {
      setRecovering(false);
    }
  };

  return (
    <View style={{ gap: 12 }}>
      <ProjectAddNote>{copy("destination")}</ProjectAddNote>
      <Text selectable style={{ color: colors.fg.primary }}>{result?.destination ?? joinProjectPath(pending.request.parentPath, pending.request.folderName)}</Text>
      {displayError ? <ProjectAddNote error>{copy(displayError === "offline" ? "offline" : projectAddError(displayError))}</ProjectAddNote> : null}
      {!displayError && !terminal ? (
        <View accessibilityLiveRegion="polite" style={styles.progress}>
          <ActivityIndicator color={colors.fg.secondary} />
          <ProjectAddNote>{copy(result?.stage ?? "preparing")}</ProjectAddNote>
        </View>
      ) : null}
      {result?.retainedDirectory ? <ProjectAddNote>{copy("retained")}</ProjectAddNote> : null}
      {resumeRegistration ? <ProjectAddButton label={copy("add")}
        onPress={() => { void recoverRegistration(); }} busy={recovering} disabled={!pendingHost?.client} /> : null}
      {actionError && result?.status === "succeeded" && result.project ? (
        <ProjectAddButton label={copy("retry")} onPress={() => {
          void openProject(pending.serverId, result.project!, true).catch(setActionError);
        }} />
      ) : null}
      {terminal || rejected ? <ProjectAddButton label={copy("editDestination")} secondary={Boolean(resumeRegistration)}
        onPress={() => { void clearPending().catch(setActionError); }} disabled={recovering} /> : null}
      {displayError && !terminal && !rejected && result?.status !== "succeeded" && pendingHost?.client ? (
        <ProjectAddButton label={copy("retry")} onPress={() => { setActionError(null); void operation.refetch(); }} secondary />
      ) : null}
      {!pendingHost && !terminal ? (
        <ProjectAddButton label={copy("editDestination")} secondary onPress={() => { void clearPending().catch(setActionError); }} />
      ) : null}
    </View>
  );
}

export function ProjectAddChoices() {
  const copy = useProjectAddCopy();
  const router = useRouter();
  const { theme: { colors } } = useTheme();
  const { ready, environments, target, selectHost, rememberHost, pending } = useProjectAdd();
  if (pending) {
    return <ProjectAddPage title={copy("add")} environment={target?.host.profile.displayName}><ProjectCreationProgress /></ProjectAddPage>;
  }
  const available = target?.state === "usable";
  return (
    <ProjectAddPage title={copy("add")} environment={environments.length === 1 ? environments[0].host.profile.displayName : undefined}>
      {environments.length > 1 ? (
        <View>
          <ProjectAddNote>{copy("environment")}</ProjectAddNote>
          {environments.map(({ host, state, retry }) => (
            <View key={host.profile.serverId}>
              <ProjectAddRow label={host.profile.displayName} detail={state === "usable" ? undefined : copy(state)}
                onPress={() => selectHost(host.profile.serverId)} disabled={state !== "usable" || !ready}
                selected={host.profile.serverId === target?.host.profile.serverId} />
              {state === "offline" && host.client ? (
                <ProjectAddButton label={copy("retry")} secondary onPress={() => { void retry(); }} />
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      {!ready ? <ActivityIndicator color={colors.fg.secondary} accessibilityLabel={copy("loading")} /> : null}
      {environments.length === 1 && environments[0].state !== "usable" ? (
        <View style={{ gap: 8 }}>
          <ProjectAddNote>{copy(environments[0].state)}</ProjectAddNote>
          {environments[0].state === "offline" && environments[0].host.client ? (
            <ProjectAddButton label={copy("retry")} onPress={() => { void environments[0].retry(); }} secondary />
          ) : null}
        </View>
      ) : null}
      {target?.oldServer ? <ProjectAddNote>{copy("olderServer")}</ProjectAddNote> : null}
      <View>
        {projectAddMethods.map((method) => {
          const Icon = methodIcon[method];
          return <ProjectAddRow key={method} label={copy(method)}
            icon={<Icon size={20} color={colors.fg.secondary} />}
            disabled={!ready || !available || (target.oldServer && method !== "local")}
            onPress={() => {
              if (!target) return;
              rememberHost(target.host.profile.serverId);
              router.push({ pathname: "/project-add/[method]", params: { method } });
            }} />;
        })}
      </View>
    </ProjectAddPage>
  );
}

function joinProjectPath(parent: string, folder: string) {
  return `${parent.replace(/\/+$/, "")}/${folder}`;
}

function ProjectAddForm({ method }: { method: ProjectAddMethod }) {
  const copy = useProjectAddCopy();
  const router = useRouter();
  const { theme: { colors } } = useTheme();
  const { target, scope, latestScope, editDraft, start, openProject } = useProjectAdd();
  const draft = useProjectAddDraft(method);
  const client = target?.host.client;
  const local = method === "local";
  const isClone = method === "git" || method === "github";
  const [saving, setSaving] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saveError, setSaveError] = useState(false);
  const [folderName, setFolderName] = useState(draft.folderName);
  const actionInProgress = useRef(false);
  const lookupRequest = useRef<AbortController | null>(null);
  const path = draft.path?.path;
  const requireLookup = isClone && !draft.lookup;
  const validFolderName = isValidProjectFolderName(draft.folderName);
  const available = target?.state === "usable" && Boolean(client);
  useEffect(() => {
    const timer = setTimeout(() => setFolderName(draft.folderName), 200);
    return () => clearTimeout(timer);
  }, [draft.folderName]);
  useEffect(() => () => { lookupRequest.current?.abort(); }, []);

  const previewReady = Boolean(available && path && !local && validFolderName && folderName === draft.folderName && !requireLookup);
  const preview = useQuery({
    queryKey: ["project-destination", target?.host.profile.serverId, target?.host.profile.deviceId, path, folderName],
    enabled: previewReady,
    queryFn: ({ signal }) => client!.listProjectFolders({ path, folderName }, signal),
    retry: false
  });
  const destination = !local && path && draft.folderName ? joinProjectPath(path, draft.folderName) : null;
  const collision = previewReady && Boolean(preview.data?.destinationExists);
  const showLookup = async () => {
    if (!client || lookupRequest.current) return;
    const controller = new AbortController();
    lookupRequest.current = controller;
    setLookingUp(true);
    setError(null);
    try {
      const repository = draft.remote.trim();
      const lookup = await client.lookupProjectRepository(
        method === "github" ? { kind: "github", repository } : { kind: "git", url: repository },
        controller.signal
      );
      if (latestScope.current === scope && !controller.signal.aborted) {
        editDraft(method, { lookup, folderName: lookup.folderName });
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      if (lookupRequest.current === controller) {
        lookupRequest.current = null;
        setLookingUp(false);
      }
    }
  };

  const submit = async () => {
    if (!path || !client || !target || !available || actionInProgress.current) return;
    actionInProgress.current = true;
    setSaving(true);
    setError(null);
    setSaveError(false);
    try {
      if (local) {
        const result = await client.createProject({ path, name: draft.name.trim() || undefined });
        if (latestScope.current === scope) await openProject(target.host.profile.serverId, result.project);
      } else {
        if (!previewReady || preview.data?.destinationExists !== false) return;
        await start(target.host, {
          source: draft.lookup ? { kind: "clone", remoteUrl: draft.lookup.remoteUrl } : { kind: "new" },
          parentPath: preview.data.currentPath ?? path, folderName: draft.folderName
        });
      }
    } catch (failure) {
      if (local) setError(failure);
      else setSaveError(true);
    } finally {
      actionInProgress.current = false;
      setSaving(false);
    }
  };

  if (!target || !client) return <ProjectAddNote error>{copy("offline")}</ProjectAddNote>;
  return (
    <View style={{ gap: 16 }}>
      {!available ? <ProjectAddNote error>{copy(target.state === "usable" ? "offline" : target.state)}</ProjectAddNote> : null}
      {isClone ? (
        <View style={{ gap: 10 }}>
          <ProjectAddField {...URL_INPUT_PROPS} label={copy(method)} value={draft.remote} maxLength={2048}
            editable={!saving}
            onChangeText={(remote) => {
              lookupRequest.current?.abort();
              lookupRequest.current = null;
              setLookingUp(false);
              setError(null);
              editDraft(method, { remote, lookup: null, folderName: "" });
            }} />
          {draft.lookup ? (
            <View style={{ gap: 3 }}>
              {draft.lookup.github ? <>
                <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>{draft.lookup.github.repository}</Text>
                <ProjectAddNote>{[copy(draft.lookup.github.visibility), draft.lookup.github.defaultBranch].filter(Boolean).join(" · ")}</ProjectAddNote>
                <Text selectable style={{ color: colors.fg.secondary }}>{draft.lookup.github.url}</Text>
              </> : <Text selectable style={{ color: colors.fg.secondary }}>{draft.lookup.remoteUrl}</Text>}
            </View>
          ) : <ProjectAddButton label={copy("lookup")} busy={lookingUp} disabled={!available || !draft.remote.trim()}
            onPress={() => { void showLookup(); }} />}
        </View>
      ) : null}
      {!requireLookup && available ? (
        <>
          {!path ? (
            <ProjectFolderPicker client={client} serverId={target.host.profile.serverId} deviceId={target.host.profile.deviceId}
              allowManual={local} onSelect={(folder) => editDraft(method, { path: folder })} />
          ) : (
            <View style={{ gap: 12 }}>
              <ProjectAddRow label={copy(local ? "folder" : "parent")} detail={path} disabled={saving}
                onPress={() => { setError(null); editDraft(method, { path: null }); }} />
              {local && draft.path?.registered ? (
                <ProjectAddNote>{copy("registered")} · {draft.path.registered.name}</ProjectAddNote>
              ) : local ? (
                <ProjectAddField label={copy("displayName")} value={draft.name} maxLength={128}
                  onChangeText={(name) => editDraft(method, { name })} editable={!saving} />
              ) : (
                <ProjectAddField {...URL_INPUT_PROPS} label={copy("folderName")} value={draft.folderName} maxLength={255}
                  onChangeText={(name) => { setError(null); editDraft(method, { folderName: name }); }} editable={!saving} />
              )}
              {destination ? <View style={{ gap: 4 }}>
                <ProjectAddNote>{copy("destination")}</ProjectAddNote>
                <Text selectable style={{ color: colors.fg.primary }}>{destination}</Text>
              </View> : null}
              {collision ? (
                <>
                  <ProjectAddNote error>{copy("destinationExists")}</ProjectAddNote>
                  <ProjectAddButton label={copy("local")} secondary onPress={() => {
                    router.replace({ pathname: "/project-add/[method]", params: { method: "local" } });
                  }} />
                </>
              ) : null}
              {previewReady && preview.error ? <ProjectAddNote error>{copy(projectAddError(preview.error))}</ProjectAddNote> : null}
              {previewReady && preview.error ? (
                <ProjectAddButton label={copy("retry")} onPress={() => { void preview.refetch(); }} secondary />
              ) : null}
              <ProjectAddButton
                label={copy(local ? draft.path?.registered ? "openRegistered" : "add" : isClone ? "clone" : "create")}
                onPress={() => { void submit(); }} busy={saving}
                disabled={!local && (!previewReady || preview.isFetching || preview.data?.destinationExists !== false || Boolean(preview.error))} />
            </View>
          )}
        </>
      ) : null}
      {error ? <ProjectAddNote error>{copy(projectAddError(error))}</ProjectAddNote> : null}
      {saveError ? <ProjectAddNote error>{copy("saveFailed")}</ProjectAddNote> : null}
    </View>
  );
}

export function ProjectAddMethodScreen({ method }: { method: ProjectAddMethod }) {
  const copy = useProjectAddCopy();
  const { target, pending, scope } = useProjectAdd();
  return (
    <ProjectAddPage title={copy(method)} environment={target?.host.profile.displayName}>
      {pending ? <ProjectCreationProgress /> : <ProjectAddForm key={scope} method={method} />}
    </ProjectAddPage>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", paddingRight: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { minWidth: 56, minHeight: 52, alignItems: "center", justifyContent: "center" },
  content: { paddingHorizontal: 18, paddingTop: 14, gap: 18, maxWidth: 640, width: "100%", alignSelf: "center" },
  progress: { flexDirection: "row", gap: 10, alignItems: "center" }
});
