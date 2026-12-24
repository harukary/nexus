import {useCallback,useEffect,useMemo,useState} from "react";
import {AppState} from "react-native";
import {useQuery,useQueryClient,replaceEqualDeep} from "@tanstack/react-query";
import {ConversationSseClient,type SseConnectionState} from "@nexus/client/sse";
import {applyConversationSync,mergeConversationSnapshot,mergeQueue} from "@nexus/client/conversationSync";
import type {ConversationSnapshot,ConversationQueue} from "@nexus/client/types";
import {useAuth} from "../../state/authStore";
import {useScreenActive} from "../../state/screenActivity";

const SSE_INVALIDATE_COALESCE_MS=250;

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
    // Do not share locks or pending ticks with a previous connection effect.
    let inFlight=false;
    let pending=false;
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const abort=new AbortController();
    const synchronize = async () => {
      if (inFlight || disposed) return;
      inFlight = true;
      pending = false;
      try {
        for (;;) {
          const current = queryClient.getQueryData<ConversationSnapshot>(snapshotKey);
          if (!current) break;
          const response = await apiClient.getConversationSync(conversationId, current.latestSeq,abort.signal);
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
      } catch {
        // A snapshot is the authority when cursor synchronization cannot be completed.
        if (!disposed) await queryClient.refetchQueries({ queryKey: snapshotKey, exact: true });
      } finally {
        inFlight = false;
        if (pending && !disposed) scheduleSync();
      }
    };
    const scheduleSync = () => {
      pending = true;
      if (disposed||syncTimer) return;
      syncTimer = setTimeout(() => {
        syncTimer = null;
        void synchronize();
      }, SSE_INVALIDATE_COALESCE_MS);
    };

    const client = new ConversationSseClient({
      origin: activeProfile.origin,
      token: activeToken,
      conversationId,
      initialSeq: queryClient.getQueryData<ConversationSnapshot>(snapshotKey)?.latestSeq??0,
      onEvent: scheduleSync,
      onStateChange: state=>{if(!disposed)setSseState(state);},
      onUnauthorized: () => {if(!disposed)void markRevoked(boundServerId);}
    });
    client.start();
    scheduleSync();
    // Covers interaction state that can change outside the conversation event log (for example approvals).
    let livePoll: ReturnType<typeof setInterval> | null = setInterval(scheduleSync, 10_000);
    const stopPoll = () => {
      if (livePoll) {
        clearInterval(livePoll);
        livePoll = null;
      }
    };
    const startPoll = () => {
      if (!livePoll && !disposed) livePoll = setInterval(scheduleSync, 10_000);
    };

    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        client.resume();
        startPoll();
        scheduleSync();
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
      if (syncTimer) clearTimeout(syncTimer);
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
