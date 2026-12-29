import {useCallback,useEffect,useMemo,useState} from "react";
import {AppState} from "react-native";
import {useQuery,useQueryClient,replaceEqualDeep} from "@tanstack/react-query";
import {ConversationSseClient,type SseConnectionState} from "@nexus/client/sse";
import {applyConversationSync,mergeConversationSnapshot,mergeQueue,readConversationSync} from "@nexus/client/conversationSync";
import {NexusApiError} from "@nexus/client/client";
import type {ConversationSnapshot,ConversationQueue} from "@nexus/client/types";
import {useAuth} from "../../state/authStore";
import {useScreenActive} from "../../state/screenActivity";
import {THREAD_SYNC_POLL_MS,THREAD_SYNC_THROTTLE_MS} from "../../utils/pollingPolicy";
import {createSyncScheduler,createSyncUrgency} from "./syncScheduler";

/** Own the recent snapshot cache and its connection-scoped delta subscription.
 * Historical pages and scroll state are deliberately not part of this cache.
 */
export function useThreadSync(conversationId:string){
  const {apiClient,activeProfile,activeToken,markRevoked}=useAuth();
  const screenActive=useScreenActive();
  const queryClient=useQueryClient();
  const serverId=activeProfile?.serverId??"default";
  const snapshotKey = useMemo(() => ["snapshot", serverId, conversationId,activeProfile?.deviceId,"timeline"] as const, [serverId, conversationId,activeProfile?.deviceId]);
  const [sseState, setSseState] = useState<SseConnectionState>("connecting");
  const [lastSyncTime, setLastSyncTime] = useState<string>(new Date().toTimeString().slice(0, 5));
  const snapshotQuery = useQuery({
    queryKey: snapshotKey,
    enabled: Boolean(apiClient&&screenActive),
    staleTime:30_000,
    queryFn: async ({signal}) => {
      const snap = await apiClient!.getSnapshot(conversationId,signal);
      if(!signal.aborted)setLastSyncTime(new Date().toTimeString().slice(0, 5));
      if(snap.conversation.conversationId!==conversationId)throw new Error("Invalid Thread snapshot");
      return snap;
    },
    // Merge at cache commit time, rather than at request completion, so a
    // concurrent queue mutation or cursor delta cannot be overwritten.
    structuralSharing:(oldData,newData)=>replaceEqualDeep(oldData,mergeConversationSnapshot(oldData as ConversationSnapshot|undefined,newData as ConversationSnapshot))
  });

  const snapshot=snapshotQuery.data;
  // Live SSE streaming; cursor deltas update the bounded recent cache without reloading history.
  const snapshotLoaded = Boolean(snapshot);
  useEffect(() => {
    if (!activeProfile || !activeToken || !snapshotLoaded || !screenActive || !apiClient) return;
    const boundServerId = activeProfile.serverId;
    let disposed = false;
    const abort=new AbortController();
    const synchronize = async () => {
      try {
        for (;;) {
          const current = queryClient.getQueryData<ConversationSnapshot>(snapshotKey);
          if (!current) break;
          const response = await readConversationSync(conversationId,
            ()=>queryClient.getQueryData<ConversationSnapshot>(snapshotKey)?.extrasBasis,
            revision=>apiClient.getConversationSync(conversationId, current.latestSeq,abort.signal,revision));
          if (disposed) return;
          if (response.resetRequired) {
            // Only the still-current request may invalidate its cursor basis.
            if(queryClient.getQueryData<ConversationSnapshot>(snapshotKey)===current){
              await queryClient.resetQueries({queryKey:snapshotKey,exact:true});
            }
            break;
          }
          queryClient.setQueryData<ConversationSnapshot>(snapshotKey, (cached) =>
            cached ? applyConversationSync(cached, response) : cached
          );
          setLastSyncTime(new Date().toTimeString().slice(0, 5));
          if (!response.hasMore) break;
          if ((queryClient.getQueryData<ConversationSnapshot>(snapshotKey)?.latestSeq??0)<=current.latestSeq){
            await queryClient.refetchQueries({queryKey:snapshotKey,exact:true});
            break;
          }
        }
      } catch (error) {
        // A rejected credential cannot be recovered by reading the snapshot.
        if (error instanceof NexusApiError && error.kind === "unauthenticated") return;
        // A snapshot is the authority when cursor synchronization cannot be completed.
        if (!disposed) await queryClient.refetchQueries({ queryKey: snapshotKey, exact: true });
      }
    };
    // Lock and pending ticks belong to this connection effect only.
    const scheduler=createSyncScheduler(synchronize,THREAD_SYNC_THROTTLE_MS);
    const urgencyOf=createSyncUrgency();
    const syncNow=()=>scheduler.request("immediate");
    // The first connection is covered by the sync issued on start.
    let initialConnection=true;

    const client = new ConversationSseClient({
      origin: activeProfile.origin,
      token: activeToken,
      conversationId,
      initialSeq: queryClient.getQueryData<ConversationSnapshot>(snapshotKey)?.latestSeq??0,
      onEvent: event=>scheduler.request(urgencyOf(event)),
      onStateChange: state=>{
        if(disposed)return;
        setSseState(state);
        if(state==="connected"&&!initialConnection)syncNow();
        if(state!=="connecting")initialConnection=false;
      },
      onUnauthorized: () => {if(!disposed)void markRevoked(boundServerId);}
    });
    client.start();
    syncNow();
    // Covers interaction state that can change outside the conversation event log (for example approvals).
    let livePoll: ReturnType<typeof setInterval> | null = setInterval(syncNow, THREAD_SYNC_POLL_MS);
    const stopPoll = () => {
      if (livePoll) {
        clearInterval(livePoll);
        livePoll = null;
      }
    };
    const startPoll = () => {
      if (!livePoll && !disposed) livePoll = setInterval(syncNow, THREAD_SYNC_POLL_MS);
    };

    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        client.resume();
        startPoll();
        syncNow();
      } else {
        client.pause();
        stopPoll();
      }
    });

    return () => {
      disposed = true;
      abort.abort();
      sub.remove();
      client.close();
      stopPoll();
      scheduler.dispose();
    };
  }, [activeProfile, activeToken, apiClient, conversationId, markRevoked, queryClient, snapshotKey, snapshotLoaded,screenActive]);

  const updateQueue=useCallback((incoming:ConversationQueue)=>{
    queryClient.setQueryData<ConversationSnapshot>(snapshotKey,cached=>cached?{...cached,queue:mergeQueue(cached.queue,incoming)}:cached);
  },[queryClient,snapshotKey]);

  const invalidateConversation = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: snapshotKey });
    void queryClient.invalidateQueries({ queryKey: ["activity", serverId] });
    void queryClient.invalidateQueries({ queryKey: ["branches", serverId, conversationId] });
  }, [queryClient, serverId, snapshotKey, conversationId]);

  const readSnapshot=()=>{
    const state=queryClient.getQueryState<ConversationSnapshot>(snapshotKey);
    return state?.status==="success"?state.data:undefined;
  };
  return {snapshotQuery,snapshot,snapshotKey,sseState,lastSyncTime,updateQueue,invalidateConversation,readSnapshot};
}
