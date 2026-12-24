import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";

import { NexusApiError } from "@nexus/client/client";
import type { ProjectCreationOperation, ProjectCreationRequest, ProjectRepositoryLookup, RegisteredProjectReference } from "@nexus/client/types";
import { useAuth, type HostConnection } from "../../state/authStore";
import { useScreenActive } from "../../state/screenActivity";
import type { ProjectFolderSelection } from "./ProjectFolderPicker";
import { reconcileProjectCreation, type PendingProjectCreation } from "./projectCreationRequest";

export const projectAddMethods = ["new", "local", "git", "github"] as const;
export type ProjectAddMethod = typeof projectAddMethods[number];
type Draft = {
  path: ProjectFolderSelection | null;
  remote: string;
  lookup: ProjectRepositoryLookup | null;
  folderName: string;
  name: string;
};
const EMPTY_DRAFT: Draft = { path: null, remote: "", lookup: null, folderName: "", name: "" };
const PENDING_KEY = "nexus.projects.pending-creation.v1";
const LAST_HOST_KEY = "nexus.projects.last-add-host.v1";
export const ADDED_PROJECT_QUERY_KEY = ["project-add-completed"];
export type AddedProject = { serverId: string; projectId: string };

function readPending(raw: string | null): PendingProjectCreation | null {
  if (!raw) return null;
  const value = JSON.parse(raw) as Partial<PendingProjectCreation> | null;
  const request = value?.request;
  if (!value || typeof value.serverId !== "string" || typeof value.deviceId !== "string" ||
      typeof value.savedAt !== "number" || typeof value.acknowledged !== "boolean" ||
      !request || typeof request.requestId !== "string" || typeof request.folderName !== "string" ||
      typeof request.parentPath !== "string" || !(request.source?.kind === "new" ||
        request.source?.kind === "clone" && typeof request.source.remoteUrl === "string")) return null;
  return {
    serverId: value.serverId, deviceId: value.deviceId, savedAt: value.savedAt,
    acknowledged: value.acknowledged, request
  };
}

function useProjectAddState() {
  const { hosts, activeProfile } = useAuth();
  const screenActive = useScreenActive();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [serverId, setServerId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<ProjectAddMethod, Draft>>>({});
  const [lastHost, setLastHost] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [initialHostChosen, setInitialHostChosen] = useState(false);
  const [pending, setPending] = useState<PendingProjectCreation | null>(null);
  const saving = useRef(false);
  const latestScope = useRef("");
  const mutablePending = useRef<PendingProjectCreation | null>(null);
  const initialSubmission = useRef<{ requestId: string; response: Promise<ProjectCreationOperation> } | null>(null);
  const opening = useRef(false);

  useEffect(() => {
    let active = true;
    void Promise.allSettled([AsyncStorage.getItem(LAST_HOST_KEY), AsyncStorage.getItem(PENDING_KEY)]).then(([last, saved]) => {
      if (!active) return;
      if (last.status === "fulfilled") setLastHost(last.value);
      if (saved.status === "fulfilled") {
        try {
          const restored = readPending(saved.value);
          mutablePending.current = restored;
          setPending(restored);
          if (restored) {
            setServerId(restored.serverId);
            setInitialHostChosen(true);
          }
        } catch {
          // A malformed record has no resumable identity.
        }
      }
      setReady(true);
    });
    return () => { active = false; };
  }, []);

  const projectQueries = useQueries({ queries: hosts.map((host) => ({
    queryKey: ["projects", host.profile.serverId, host.profile.deviceId],
    queryFn: ({ signal }: { signal: AbortSignal }) => host.client!.listProjects(signal),
    enabled: Boolean(host.client && screenActive), retry: false, staleTime: 30_000
  })) });
  const environments = hosts.map((host, index) => {
    const result = projectQueries[index];
    const roots = result.data?.projectCreation?.roots ?? result.data?.deviceProjectRoots;
    const state = !host.client || result.isError ? "offline" : roots === undefined ? "loading" : roots.length ? "usable" : "noRoots";
    return { host, state, oldServer: result.data !== undefined && result.data.projectCreation === undefined, retry: result.refetch } as const;
  });
  const target = environments.find(({ host }) => host.profile.serverId === (pending?.serverId ?? serverId));
  const targetId = target?.host.profile.deviceId;
  const scope = JSON.stringify([target?.host.profile.serverId, targetId, target?.host.epoch]);
  latestScope.current = scope;

  useEffect(() => {
    if (!ready || initialHostChosen) return;
    const usable = environments.filter(({ state }) => state === "usable");
    const preferredIds = [lastHost, activeProfile?.serverId];
    for (const preferredId of preferredIds) {
      const preferred = environments.find(({ host }) => host.profile.serverId === preferredId);
      if (preferred?.state === "loading") return;
      if (preferred?.state === "usable") {
        setServerId(preferred.host.profile.serverId);
        setInitialHostChosen(true);
        return;
      }
    }
    if (environments.some(({ state }) => state === "loading")) return;
    if (usable.length === 1) setServerId(usable[0].host.profile.serverId);
    setInitialHostChosen(true);
  }, [ready, initialHostChosen, environments, lastHost, activeProfile?.serverId]);

  useEffect(() => {
    setDrafts((current) => {
      const next: Partial<Record<ProjectAddMethod, Draft>> = {};
      for (const method of projectAddMethods) {
        const draft = current[method];
        if (draft) next[method] = { ...draft, path: null, lookup: null };
      }
      return next;
    });
  }, [serverId, targetId]);

  const editDraft = (method: ProjectAddMethod, change: Partial<Draft>) => {
    setDrafts((current) => ({ ...current, [method]: { ...(current[method] ?? EMPTY_DRAFT), ...change } }));
  };

  const selectHost = (id: string) => {
    if (saving.current || mutablePending.current) return;
    setServerId(id);
    setInitialHostChosen(true);
  };

  const rememberHost = (id: string) => {
    void AsyncStorage.setItem(LAST_HOST_KEY, id).catch(() => undefined);
  };

  const pendingHost = pending && target?.host.profile.deviceId === pending.deviceId ? target.host : null;
  const operation = useQuery({
    queryKey: ["project-creation", pending?.serverId, pending?.deviceId, pending?.request.requestId],
    enabled: Boolean(screenActive && pending && pendingHost?.client),
    retry: false,
    queryFn: async ({ signal }) => {
      const saved = mutablePending.current!;
      const client = pendingHost!.client!;
      const initial = initialSubmission.current;
      const result = initial?.requestId === saved.request.requestId
        ? await initial.response.finally(() => {
            if (initialSubmission.current === initial) initialSubmission.current = null;
          })
        : await reconcileProjectCreation(client, saved, signal);
      if (!signal.aborted && !saved.acknowledged && mutablePending.current?.request.requestId === saved.request.requestId) {
        const updated = { ...saved, acknowledged: true };
        mutablePending.current = updated;
        await AsyncStorage.setItem(PENDING_KEY, JSON.stringify(updated)).catch(() => undefined);
      }
      return result;
    },
    refetchInterval: (query) => {
      if (!screenActive || query.state.data && query.state.data.status !== "running") return false;
      if (query.state.error instanceof NexusApiError && query.state.error.statusCode && query.state.error.statusCode < 500) return false;
      return 1800;
    }
  });

  const start = async (host: HostConnection, input: Omit<ProjectCreationRequest, "requestId">) => {
    if (saving.current || mutablePending.current || !host.client) return;
    saving.current = true;
    try {
      const next: PendingProjectCreation = {
        serverId: host.profile.serverId, deviceId: host.profile.deviceId,
        savedAt: Date.now(), acknowledged: false,
        request: {
          ...input,
          requestId: `mob_${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`
        }
      };
      await AsyncStorage.setItem(PENDING_KEY, JSON.stringify(next));
      // The write has its own lifetime. Leaving this route only detaches progress observation.
      const response = host.client.submitProjectCreation(next.request);
      initialSubmission.current = { requestId: next.request.requestId, response };
      void response.catch(() => undefined);
      mutablePending.current = next;
      setPending(next);
    } finally {
      saving.current = false;
    }
  };

  const clearPending = async () => {
    await AsyncStorage.removeItem(PENDING_KEY);
    mutablePending.current = null;
    setPending(null);
  };

  const openProject = async (hostId: string, project: RegisteredProjectReference, fromOperation = false) => {
    if (opening.current) return;
    opening.current = true;
    try {
      if (fromOperation) await clearPending();
      for (const key of ["projects", "conversations", "activity"]) {
        void queryClient.invalidateQueries({ queryKey: [key, hostId] });
      }
      queryClient.setQueryData<AddedProject>(ADDED_PROJECT_QUERY_KEY, { serverId: hostId, projectId: project.id });
      router.replace({ pathname: "/project/[projectId]", params: { serverId: hostId, projectId: project.id, name: project.name } });
    } catch (error) {
      opening.current = false;
      throw error;
    }
  };

  return {
    ready, environments, target, scope, latestScope, selectHost, rememberHost, drafts, editDraft,
    pending, pendingHost, operation, start, clearPending, openProject
  };
}

const ProjectAddContext = createContext<ReturnType<typeof useProjectAddState> | null>(null);

export function ProjectAddProvider({ children }: { children: React.ReactNode }) {
  const state = useProjectAddState();
  return <ProjectAddContext.Provider value={state}>{children}</ProjectAddContext.Provider>;
}

export function useProjectAdd() {
  const value = useContext(ProjectAddContext);
  if (!value) throw new Error("Project add provider is missing");
  return value;
}

export function useProjectAddDraft(method: ProjectAddMethod) {
  return useProjectAdd().drafts[method] ?? EMPTY_DRAFT;
}
