import { ZoomableImage } from "../../components/ZoomableImage";
import { BackendIcon } from "../../components/BackendIcon";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {openInteractions} from "../../utils/openInteractions";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useScreenActive } from "../../state/screenActivity";
import {BRANCHES_POLL_MS,BRANCHES_STALE_MS,CLIENT_INFO_STALE_MS} from "../../utils/pollingPolicy";
import { previewGeneration, previewScopeFromProfile } from "../../state/previewCache";
import * as Clipboard from "expo-clipboard";
import {
  Archive,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  FileDiff,
  Folder,
  FolderGit2,
  GitBranch,
  Image as ImageIcon,
  MoreHorizontal,
  Paperclip,
  Pin,
  RotateCcw,
  Share2,
  SlidersHorizontal,
  Target,
  X
} from "lucide-react-native";
import { NexusApiError } from "@nexus/client/client";
import {canForkMessage,interactionViewKey} from "@nexus/client/threadActions";
import {groupApprovals} from "@nexus/client/approvalView";
import {
  BACKEND_LABELS,
  type BackendKind,
  type ConversationGoal,
  type ConversationMessage,
  type FileRef,
  type FileSource,
  type InvocationRef,
  type CompletionReference,
  type ForkBoundary,
  type ForkIntent,
  type ReasoningEffort,
  type RegenerateCandidate,
  type WorkTargetSelection
} from "@nexus/client/types";
import { KeyboardAvoidingScreen, useKeyboardVisible } from "../../components/keyboard";
import {RetainedPane} from "../../components/RetainedPane";
import type { SseConnectionState } from "@nexus/client/sse";
import { useAndroidBack } from "../../utils/useAndroidBack";
import { conversationDisplayName } from "../../utils/conversationName";
import {invocationKey,invocationLabel} from "../../utils/invocationReference";
import { useAuth } from "../../state/authStore";
import { useCloudAccount } from "../../state/cloudAccount";
import { dismissReadNotifications } from "../notifications/dismissRead";
import {
  useConversationLocalStore,
  type ConversationTabMode,
  type PendingForkRequest
} from "../../state/localStore";
import { TABULAR_NUMS, useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { StatusBadge } from "../../components/StatusBadge";
import type { OpenPageLink } from "@nexus/client/pages";
import { openPage } from "../pages/pageQueries";
import { MarkdownContent, PageLinkContext, ThreadLinkContext } from "../../components/MarkdownContent";
import { ApprovalCard, QuestionCard } from "../../components/InteractionCards";
import { FloatingComposer } from "../../components/FloatingComposer";
import { File } from "expo-file-system";
import { extractArtifactRefIds } from "@nexus/client/artifactRef";
import {
  hasCanonicalPendingMessage,
  shouldClearAcceptedBubble,
  shouldRenderPendingBubble,
  shouldShowPendingSpinner,
  shouldSuppressPendingBanner,
  type PendingMessageBubble
} from "@nexus/client/pendingMessage";
import { AttachmentThumbnail } from "../../components/AttachmentThumbnail";
import { AudioAttachmentCard } from "../../components/AudioAttachmentCard";
import { isPlayableAudioMeta } from "../../utils/audioMedia";
import { AiSettingsSheet } from "../../components/AiSettingsSheet";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { ScheduledTasksSheet } from "../tabs/ScheduledTasksSheet";
import {useProjectWorkTargets,WorkTargetPicker} from "../worktrees/WorkTargetPicker";
import {sameWorkTarget,validTarget} from "../worktrees/workTarget";
import {UnassignedDirectoryPicker} from "../worktrees/UnassignedDirectoryPicker";
import { WorkLogAccordion, ToolCallsAccordion } from "../../components/WorkLogAccordion";
import { AutomatedInput } from "../../components/AutomatedInput";
import { FilesViewerPane, cacheBinary, presentBinary } from "../files/FilesViewerPane";
import { GitChangesPane } from "../changes/GitChangesPane";
import { formatMonthDayTime } from "@nexus/client/time";
import { useThreadSync } from "./useThreadSync";
import {useThreadComposer,makeClientRequestId} from "./useThreadComposer";
import {resolveMobilePendingBubble} from "./pendingBubble";
import {useThreadOperation} from "./useThreadOperation";
import {useThreadActions} from "./useThreadActions";
import {containsMessage,entryKey,isLiveReply,unreadStartKey,type TimelineEntry} from "@nexus/client/timeline";
import {replyBoundary,seenQueue,clearBotUnread} from "./botSeen";
import {type BotSummary,botSilentReply,botUnreadLabel,type BotUnreadFrom} from "@nexus/client/bots";
import {automatedInputLabel} from "@nexus/client/automatedInput";
import {useThreadTimeline} from "./useThreadTimeline";
import {parseCloudReadBoundaryMs} from "../../utils/timelineScroll";
import {inputActions,currentRunningTurn,threadCommand,type ComposerAction} from "@nexus/client/queueUi";
import type {SideQuestion} from "@nexus/client/sideQuestion";
import {SideQuestionCard} from "./SideQuestionCard";
import {QueueSummary} from "./QueueSheet";
import {QuotaStopNotice} from "./QuotaStopNotice";
import {findThreadQuotaStop} from "../../../../packages/client/src/usageRecovery";


function formatMessageTime(iso: string): string {
  const formatted = formatMonthDayTime(iso);
  return formatted === iso ? "" : formatted;
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}



const GOAL_VISIBLE_STATUSES = new Set(["active", "waiting", "paused", "blocked", "usage_limited"]);

export function ConversationShell({
  conversationId,
  anchorMessageId,
  focus,
  onBack,
  embedded,
  hideBottomInset,
  onOpenDashboard,
  onOpenBot,
  onOpenConversation
}: {
  conversationId: string;
  anchorMessageId?: number;
  focus?: "interaction" | "latest";
  onBack?: () => void;
  /** The tab supplies both safe areas. Keep the Thread header for file navigation. */
  embedded?: {
    header: (state: { sseState: SseConnectionState; isRunning: boolean }) => React.ReactNode;
    onBack: () => void;
    aboveComposer?: (timeline: readonly TimelineEntry[]) => React.ReactNode;
  };
  /** Set when a footer tab bar below this screen owns the bottom safe area inset. */
  hideBottomInset?: boolean;
  onOpenDashboard?: () => void;
  onOpenBot?: (botId: string) => void;
  onOpenConversation: (id: string, anchorMessageId?: number, replace?: boolean) => void;
}) {
  const { apiClient, activeProfile } = useAuth();
  const { client: cloudClient, accountId: cloudAccountId, plusActive, queryScope: cloudQueryScope } = useCloudAccount();
  const ackedCloudReadKeyRef = useRef<string>("");
  const inFlightCloudReadKeyRef = useRef<string>("");
  const local=useConversationLocalStore(activeProfile?.serverId??"default",conversationId);
  const {isHydrated,hydrationError,retryHydration,getDraft,setDraft,markReadSeq,getPendingSend,getUiMemory,updateUiMemory}=local;
  const screenActive=useScreenActive();
  const { theme } = useTheme();
  const { t, locale } = useI18n();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const { width } = useWindowDimensions();
  const queryClient = useQueryClient();
  const { colors, radius } = theme;
  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);

  const serverId = activeProfile?.serverId ?? "default";
  const draft = getDraft(serverId, conversationId);
  const pendingSend = getPendingSend(serverId, conversationId);
  const uiMemory = getUiMemory(serverId, conversationId);


  const [activeTab, setActiveTabState] = useState<ConversationTabMode>("chat");
  const [mountedPanes, setMountedPanes] = useState<Record<ConversationTabMode, boolean>>({
    chat: true,
    files: false,
    changes: false
  });
  const [filesNav, setFilesNav] = useState<{ path: string; kind?:"file"|"directory"; line?: number; rootId: string | null; key: number }>({
    path: uiMemory.filesPath,
    rootId: null,
    key: 0
  });
  const [copiedMessageId, setCopiedMessageId] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);
  const copyMessage = (messageId: number, text: string) => {
    void Clipboard.setStringAsync(text).then(() => {
      setCopiedMessageId(messageId);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedMessageId(current => (current === messageId ? null : current));
      }, 1500);
    }).catch(() => {});
  };
  const [viewer, setViewer] = useState<{ title: string; uri: string | null } | null>(null);

  // Sheets & modals
  const [aiSheetOpen, setAiSheetOpen] = useState(false);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [workspaceSheetOpen,setWorkspaceSheetOpen]=useState(false);
  const [scheduledTasksOpen,setScheduledTasksOpen]=useState(false);
  const [attachSheetOpen, setAttachSheetOpen] = useState(false);
  const [regenCandidates, setRegenCandidates] = useState<RegenerateCandidate[] | null>(null);
  const [goalSheetOpen, setGoalSheetOpen] = useState(false);
  const [goalObjective,setGoalObjective]=useState("");
  const [interactionHistoryOpen,setInteractionHistoryOpen]=useState(false);
  const [interactionHistoryKind,setInteractionHistoryKind]=useState<"approval"|"question">("approval");
  const [interactionHistoryBefore,setInteractionHistoryBefore]=useState<string|undefined>(undefined);
  const interactionHistory=useQuery({
    queryKey:["interaction-history",serverId,conversationId,activeProfile?.deviceId,interactionHistoryKind,interactionHistoryBefore??null],
    enabled:Boolean(apiClient&&interactionHistoryOpen),
    queryFn:({signal})=>apiClient!.getInteractionHistory(conversationId,{kind:interactionHistoryKind,before:interactionHistoryBefore,limit:20,signal}),
    staleTime:0,gcTime:0
  });
  const [actionMessage, setActionMessage] = useState<ConversationMessage | null>(null);
  const [selectTextContent, setSelectTextContent] = useState<string | null>(null);
  const [editPromptText, setEditPromptText] = useState("");
  const [editInvocations,setEditInvocations]=useState<InvocationRef[]>([]);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const operation=useThreadOperation(screenActive);
  const busyAction=operation.busy!==null||operation.uploading;
  const [forkPlan,setForkPlan]=useState<{
    boundary:ForkBoundary;
  }&(
    {projectId:string;original:WorkTargetSelection|null;target:WorkTargetSelection}|
    {projectId:null;originalCwd:string|null;cwd:string|null}
  )|null>(null);
  const [forkBrowsing,setForkBrowsing]=useState(false);

  const setActiveTab = useCallback((next: ConversationTabMode) => {
    setActiveTabState(next);
    setMountedPanes((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
  }, []);

  const showChatPane = useCallback(() => setActiveTabState("chat"), []);
  const clientInfoQuery = useQuery({
    queryKey: ["client-info", serverId,activeProfile?.deviceId],
    enabled: Boolean(apiClient&&screenActive),
    staleTime:CLIENT_INFO_STALE_MS,
    queryFn: ({signal}) => apiClient!.getClientInfo(signal)
  });
  const hostThumbnails = clientInfoQuery.data
    ? clientInfoQuery.data.capabilities.artifactThumbnails === true
    : clientInfoQuery.isError ? false : undefined;

  const {snapshotQuery,snapshot,sseState,lastSyncTime,updateQueue,invalidateConversation,readSnapshot}=useThreadSync(conversationId);
  const readBoundaryMs = parseCloudReadBoundaryMs([
    snapshot?.conversation?.updatedAt,
    ...(snapshot?.turns ?? [])
      .filter((turn) => turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
      .map((turn) => turn.updatedAt),
  ]);
  // Looking at a Bot's Home marks its reports as read. An older Host rejects this, which changes nothing.
  const botHomeId=snapshot?.conversation.botRole==="home"?snapshot.conversation.botId??null:null;
  const boundary=replyBoundary(snapshot?.turns??[]);
  const seenVisit=useRef<ReturnType<typeof seenQueue>|null>(null);
  const [unread,setUnread]=useState<{botId:string;from:BotUnreadFrom}|null>(null);
  useEffect(()=>{
    setUnread(null);
    if(!screenActive||!botHomeId||!apiClient)return;
    const key=["bots",serverId,activeProfile?.deviceId,"list"];
    const mark=seenQueue(async passive=>{
      if(seenVisit.current!==mark)return;
      const target=queryClient.getQueryData<{bots:BotSummary[]}>(key)?.bots.find(b=>b.id===botHomeId&&b.homeConversationId===conversationId);
      const result=await apiClient.markBotSeen(botHomeId,passive);
      if(seenVisit.current!==mark)return;
      if(!passive&&result.unreadFrom)setUnread({botId:botHomeId,from:result.unreadFrom});
      if(target)queryClient.setQueryData<{bots:BotSummary[]}>(key,list=>clearBotUnread(list,target));
    });
    seenVisit.current=mark;
    return()=>{seenVisit.current=null;};
  },[apiClient,screenActive,botHomeId,conversationId,serverId,activeProfile?.deviceId,queryClient]);
  useEffect(()=>{
    const mark=seenVisit.current;
    queueMicrotask(()=>{if(mark===seenVisit.current)void mark?.(boundary);});
  },[apiClient,screenActive,botHomeId,conversationId,serverId,activeProfile?.deviceId,queryClient,boundary]);
  // A replaced Home is archived. Refetch the Bot so its chat moves to the new one.
  const replacedHome=snapshot?.conversation.botRole==="home"&&Boolean(snapshot.conversation.archivedAt);
  useEffect(()=>{if(replacedHome&&screenActive)void queryClient.invalidateQueries({queryKey:["bots",serverId,activeProfile?.deviceId]});},[replacedHome,screenActive,conversationId,queryClient,serverId,activeProfile?.deviceId]);
  const replacedHomeBotsQuery=useQuery({
    queryKey:["bots",serverId,activeProfile?.deviceId,"list"],
    enabled:Boolean(apiClient&&screenActive&&replacedHome&&!embedded&&botHomeId),
    staleTime:0,
    retry:false,
    queryFn:({signal})=>apiClient!.listBots(signal)
  });
  const replacedHomeBot=botHomeId?replacedHomeBotsQuery.data?.bots.find(bot=>bot.id===botHomeId)??null:null;
  const unreadQuery = useQuery({
    queryKey: [...cloudQueryScope, "unread"],
    enabled: Boolean(cloudClient && plusActive && screenActive),
    queryFn: ({ signal }) => cloudClient!.getUnreadCount(signal),
    staleTime: 60_000,
    retry: false
  });
  // Approval, question, Goal and queue events change no turn. While something is
  // unread, the time this snapshot was received bounds what is on screen.
  const unreadCount = unreadQuery.data ?? 0;
  const seenAtMs = unreadCount > 0 ? snapshotQuery.dataUpdatedAt : 0;
  const seenKey = unreadCount > 0 ? `${unreadCount}:${Math.floor(seenAtMs / 15_000)}` : "0";
  const markReadAndSyncCloud = useCallback((s: string, id: string, seq: number) => {
    markReadSeq(s, id, seq);
    if (!cloudClient || !plusActive || readBoundaryMs === null) return;
    const botReadTarget = botHomeId && !replacedHome && botHomeId !== id ? botHomeId : null;
    const key = `${s}:${id}:${botReadTarget ?? ""}:${seq}:${readBoundaryMs}:${seenKey}`;
    if (ackedCloudReadKeyRef.current === key || inFlightCloudReadKeyRef.current) return;
    inFlightCloudReadKeyRef.current = key;
    const boundary = Math.min(Math.max(readBoundaryMs, seenAtMs), Date.now());
    const targets = botReadTarget ? [id, botReadTarget] : [id];
    void Promise.all(targets.map((targetId) => cloudClient.markTargetRead(s, targetId, boundary))).then((counts) => {
      const count = counts.at(-1)!;
      ackedCloudReadKeyRef.current = key;
      queryClient.setQueryData([...cloudQueryScope, "unread"], count);
      void queryClient.invalidateQueries({ queryKey: [...cloudQueryScope, "inbox"] });
      if (cloudAccountId) void dismissReadNotifications(cloudClient, cloudAccountId);
    }).catch(() => undefined).finally(() => {
      if (inFlightCloudReadKeyRef.current === key) inFlightCloudReadKeyRef.current = "";
    });
  }, [botHomeId, cloudAccountId, cloudClient, cloudQueryScope, markReadSeq, plusActive, queryClient, readBoundaryMs, replacedHome, seenAtMs, seenKey]);
  const branchesQuery = useQuery({
    queryKey: ["branches", serverId, conversationId,activeProfile?.deviceId],
    enabled: Boolean(apiClient&&screenActive),
    staleTime: BRANCHES_STALE_MS,
    refetchInterval: screenActive?BRANCHES_POLL_MS:false,
    queryFn: ({signal}) => apiClient!.listBranches(conversationId,signal)
  });

  const settings = snapshot?.aiSettings.effective ?? null;
  const defaultModelQuery = useQuery({
    queryKey: ["models", serverId, settings?.backend,activeProfile?.deviceId],
    enabled: Boolean(apiClient && screenActive && settings && !settings.model),
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: () => apiClient!.getModels(settings!.backend)
  });
  const defaultModelName = defaultModelQuery.data?.data.find(model => model.isDefault)?.name ?? null;
  const projectId = snapshot?.project?.id ?? snapshot?.workTarget?.projectId ?? null;
  const rootId = snapshot?.workTarget?.rootId ?? "primary";
  const openPageLink = useCallback<OpenPageLink>((link) => {
    const target = link.projectId ?? projectId;
    if (target) openPage(serverId, { projectId: target, rootId: link.rootId, path: link.path });
    else Alert.alert("Unable to open this page", "This page link does not name a project.");
  }, [projectId, serverId]);
  const fileSource:FileSource|null=projectId?{kind:"project",projectId,rootId}:
    snapshot?.workTarget?.projectId===null&&snapshot.workTarget.rootId?
      {kind:"thread",conversationId,rootId:snapshot.workTarget.rootId}:null;
  const hasFileScope=Boolean(fileSource&&snapshot?.workTarget?.workingDirectory!=null);
  const forkTargets=useProjectWorkTargets(forkPlan?.projectId??null,Boolean(forkPlan));
  const gitStatusQuery = useQuery({
    queryKey: ["git-status", serverId, projectId, rootId,activeProfile?.deviceId],
    enabled: Boolean(apiClient && screenActive && projectId),
    staleTime:15_000,
    queryFn: ({signal}) => apiClient!.getGitStatus(projectId!, rootId,signal)
  });

  const {timelineWindow,timeline,atBottom,anchorWindow,loadingHistory,loadingOlder,openingError,setOpeningError,
    setIgnoreOpeningAnchor,anchorUnavailable,setAnchorUnavailable,canLoadOlder,canLoadNewer,revealedMessageId,
    scrollRef,scrollTarget,maintainVisibleContentPosition,viewabilityConfig,onViewableItemsChanged,inputNavigating,canJumpInput,jumpInput,
    timelineRefreshError,setTimelineRefreshError,setTimelineRefreshTick,returnToLatest,loadHistory,historyErrors,
    onScrollToIndexFailed,onScroll,onScrollBeginDrag,onScrollEndDrag,onMomentumScrollBegin,onMomentumScrollEnd,onLayout,onContentSizeChange,followAfterSend}=useThreadTimeline({
      conversationId,anchorMessageId,focus,activeTab,snapshot,markReadSeq:markReadAndSyncCloud,keyboardVisible
    });
  const children = (branchesQuery.data?.branches ?? []).filter(branch => branch.relation === "child");
  const selfBranch = branchesQuery.data?.branches.find(branch => branch.relation === "self");
  const parentBranch = branchesQuery.data?.branches.find(branch => branch.relation === "parent");
  const renderBranchLinks = (firstId:number,lastId:number,before:boolean) => children
    .filter(branch => branch.forkBoundaryMessageId !== null && branch.forkBoundaryMessageId>=firstId&&branch.forkBoundaryMessageId<=lastId && (branch.forkBoundaryKind === "beforeInput") === before)
    .map(branch => (
      <Pressable key={branch.conversationId} accessibilityRole="link" onPress={() => onOpenConversation(branch.conversationId)} style={{flexDirection:"row",alignItems:"center",gap:8,paddingVertical:8,alignSelf:"stretch"}}>
        <GitBranch size={15} color={colors.fg.secondary}/>
        <Text numberOfLines={1} style={{flex:1,color:colors.accent.text,fontSize:13}}>{branch.title || (branch.forkIntent === "edit" ? "Edited prompt" : branch.forkIntent === "retry" ? "Regenerated response" : "Fork")} · {formatMessageTime(branch.createdAt)}</Text>
        <ArrowUpRight size={14} color={colors.fg.muted}/>
      </Pressable>
    ));
  const activeTurn = currentRunningTurn(snapshot);
  const isRunning = Boolean(activeTurn);
  const interactions = openInteractions(snapshot?.interactions ?? []);
  const approvals = interactions.filter((i) => i.kind === "approval");
  const pendingApprovals = approvals.filter((i) => i.status === "pending" && i.actionable!==false);
  const questions = interactions.filter((i) => i.kind === "question");
  const hasOpenQuestion=questions.some(i=>i.status==="open"&&i.actionable!==false);
  const goal: ConversationGoal | null = snapshot?.goal ?? null;
  const goalVisible = Boolean(goal && GOAL_VISIBLE_STATUSES.has(goal.status));
  const queue=snapshot?.queue;
  const botHome=snapshot?.conversation.botRole==="home";
  const actions=inputActions(snapshot,draft);
  const {editable,canSubmit,canAttach,checkingPending,pendingBubble,clearPendingBubble,handleSend,handleCheckPendingDelivery,reconcilePendingSend,retryPendingQueue,retryFreshThread,
    handleQueueMutation,restorePendingToDraft,submitFork,forgetPendingFork,forgetPendingFreshThread,attachFile,attachImage,attachPastedImage,artifactNameMap,artifactPreviewMap}=useThreadComposer({
      conversationId,snapshot:snapshotQuery.isError?undefined:snapshot,local,updateQueue,invalidateConversation,followAfterSend,
      getTimelineTail:()=>timelineWindow&&!timelineWindow.hasMoreNewer?{lastMessageId:timelineWindow.blocks.at(-1)?.lastId??0,latestSeq:timelineWindow.latestSeq}:null,
      operation,
      onFreshThread:(id,sourceArchived)=>{
        void queryClient.invalidateQueries({queryKey:["conversations",serverId]});
        if(botHome){
          void queryClient.invalidateQueries({queryKey:["bots"]});
          if(embedded)return;
        }
        onOpenConversation(id,undefined,sourceArchived);
        if(!sourceArchived)Alert.alert(L("元のスレッドを保持しました","Previous thread kept"),L("元のスレッドはアーカイブできなかったため保持しました。","The previous thread could not be archived and was kept."));
      }
    });
  const quotaStop = embedded ? null : findThreadQuotaStop(snapshotQuery.isError ? undefined : snapshot, timelineWindow);
  const viewingLatest = Boolean(timelineWindow && !timelineWindow.hasMoreNewer);
  const mobilePendingBubble = resolveMobilePendingBubble(pendingSend, pendingBubble, operation.busy === "send");
  const showPendingBubble = shouldRenderPendingBubble(timeline, mobilePendingBubble, viewingLatest);
  const showPendingSpinner = shouldShowPendingSpinner(mobilePendingBubble);
  const suppressSendingBar = shouldSuppressPendingBanner(mobilePendingBubble, timeline, viewingLatest);
  useEffect(() => {
    if (!pendingBubble || pendingBubble.phase !== "accepted") return;
    if (
      hasCanonicalPendingMessage(timeline, pendingBubble) ||
      shouldClearAcceptedBubble(timeline, pendingBubble, timelineWindow?.latestSeq ?? null)
    ) {
      clearPendingBubble(pendingBubble.clientRequestId);
    }
  }, [clearPendingBubble, pendingBubble, timeline, timelineWindow?.latestSeq]);
  const threadActions=useThreadActions({conversationId,readSnapshot,operation,invalidateConversation});

  const handleStop=async()=>{
    if(activeTurn)await threadActions.stop(activeTurn.turnId,t("stop"));
  };
  const closeForkSheets=()=>{
    setActionMessage(null);setEditModalOpen(false);setRegenCandidates(null);setForkPlan(null);
  };
  const executeFork=async(request:PendingForkRequest,retry=false,onSuccess?:()=>void)=>{
    try{
      const result=await submitFork(request,retry);
      if(!result||!operation.isActive())return;
      closeForkSheets();
      onSuccess?.();
      void queryClient.invalidateQueries({queryKey:["conversations",serverId]});
      // An archived source is replaced, so Back does not return to it.
      onOpenConversation(result.conversation.conversationId,undefined,result.sourceArchived===true);
      if(result.sourceArchived===false)Alert.alert(L("元のスレッドを保持しました","Previous thread kept"),L("元のスレッドはアーカイブできなかったため保持しました。","The previous thread could not be archived and was kept."));
    }catch(error){
      if(!operation.isActive())return;
      if(!retry&&!getPendingSend(serverId,conversationId)&&error instanceof NexusApiError&&
        error.statusCode===409&&error.code==="regenerate_ambiguous_input"&&
        error.details&&typeof error.details==="object"&&
        Array.isArray((error.details as {candidates?:unknown}).candidates)){
        setActionMessage(null);setEditModalOpen(false);
        setRegenCandidates((error.details as {candidates:RegenerateCandidate[]}).candidates);
        return;
      }
      if(getPendingSend(serverId,conversationId)?.fork)closeForkSheets();
      Alert.alert("Fork failed",error instanceof Error?error.message:String(error));
    }
  };
  const handleFork=(boundary:ForkBoundary|undefined,intent:ForkIntent,
    prepared?:{target?:WorkTargetSelection;cwd?:string},editedInvocations?:InvocationRef[],onSuccess?:()=>void)=>{
    const current=readSnapshot();
    if(!current||operation.isBusy()||getPendingSend(serverId,conversationId))return;
    if(actionMessage&&!canForkMessage(current,actionMessage)){
      Alert.alert("Cannot fork","This message is outside the current committed context.");
      return;
    }
    void executeFork({
      ...(boundary?{boundary}:{}),intent,clientRequestId:makeClientRequestId(),
      ...(prepared?.target?{target:prepared.target}:{}),...(prepared?.cwd!==undefined?{cwd:prepared.cwd}:{}),
      ...(editedInvocations!==undefined?{invocations:editedInvocations}:{})},false,onSuccess);
  };

  const chooseForkTarget=(message?:ConversationMessage)=>{
    if(!snapshot||operation.isBusy()||pendingSend)return;
    if(message&&!canForkMessage(snapshot,message)){
      Alert.alert("Cannot fork","This message is outside the current committed context.");
      return;
    }
    const boundary:ForkBoundary=message?{kind:"afterMessage",messageId:message.messageId,revision:message.revision}:{kind:"latest",expectedSeq:snapshot.latestSeq};
    setForkBrowsing(false);
    const common={boundary};
    if(projectId){
      const original=snapshot.workTarget?.workingDirectory!=null?{rootId,workingDirectory:snapshot.workTarget.workingDirectory}:null;
      setForkPlan({...common,projectId,original,target:original??{rootId}});
    }else{
      const cwd=snapshot.workTarget?.projectId===null?snapshot.workTarget.workingDirectory:null;
      setForkPlan({...common,projectId:null,originalCwd:cwd,cwd});
    }
    setActionMessage(null);
  };

  const forkTargetReady=forkPlan!==null&&!forkBrowsing&&
    (forkPlan.projectId===null||(forkTargets.isSuccess&&validTarget(forkPlan.target,forkTargets.data)));
  const [aside,setAside]=useState<SideQuestion|null>(null);
  const askAside=async(question:string)=>{
    if(!apiClient)return;
    const id=makeClientRequestId(),base={id,threadId:conversationId,question};
    setAside({...base,status:"asking"});
    let next:SideQuestion;
    try{next={...base,status:"answered",answer:(await apiClient.askSideQuestion(conversationId,question)).answer};}
    catch(error){next={...base,status:"failed",error:error instanceof Error?error.message:String(error)};}
    // A closed or replaced question never reappears.
    setAside(current=>current?.id===id?next:current);
  };
  const forkAside=(question:string)=>{
    const current=readSnapshot();
    if(current)handleFork({kind:"latest",expectedSeq:current.latestSeq},{kind:"fork",text:question},undefined,undefined,()=>setAside(null));
  };
  const handleComposerAction=async(action:ComposerAction)=>{
    if(!canSubmit||operation.isBusy()||getPendingSend(serverId,conversationId))return;
    if(action!=="fork"&&action!=="compact"&&action!=="btw"){await handleSend(action);return;}
    const current=readSnapshot(),command=threadCommand(draft,botHome);
    // Once admitted, a side question does not hold the Thread lock.
    if(command?.name==="btw"){
      setDraft(serverId,conversationId,{text:""});void askAside(command.question);
      return;
    }
    if(!apiClient||!current||!command||command.name!==action)return;
    const clearDraft=()=>setDraft(serverId,conversationId,{text:""});
    if(command.name==="fork"){clearDraft();chooseForkTarget();return;}
    if(!operation.begin("action"))return;
    try{await apiClient.compactConversation(conversationId,makeClientRequestId());clearDraft();}
    catch(error){Alert.alert(L("圧縮できませんでした","Could not compact"),error instanceof Error?error.message:String(error));}
    finally{operation.end();invalidateConversation();}
  };
  const submitForkPlan=()=>{
    if(!forkPlan||!snapshot||operation.isBusy()||pendingSend||!forkTargetReady)return;
    handleFork(forkPlan.boundary,{kind:"fork"},{
      ...(forkPlan.projectId===null?
        (forkPlan.cwd!==null&&forkPlan.cwd!==forkPlan.originalCwd?{cwd:forkPlan.cwd}:{}):
        (sameWorkTarget(forkPlan.original,forkPlan.target)?{}:{target:forkPlan.target}))
    });
  };
  const closeForkPlan=()=>{if(!operation.isBusy())setForkPlan(null);};
  const handleAttachImage=async()=>{
    setAttachSheetOpen(false);
    await attachImage();
  };
  const handleAttachFile=async()=>{
    setAttachSheetOpen(false);
    await attachFile();
  };
  const handleApplyAiSettings=async(next:{expectedRevision:number;backend:BackendKind;model:string|null;reasoningEffort:ReasoningEffort|null})=>{
    if(snapshot&&await threadActions.settings(next)&&operation.isActive())
      setAiSheetOpen(false);
  };

  const appendReference=(ref:FileRef,nextText:string)=>{
    if(!editable)return;
    const draft=getDraft(serverId,conversationId);
    if(!hasFileScope||ref.rootId!==rootId){
      Alert.alert(L("参照先が異なります","Different work target"),L("現在のThreadの作業先から選択してください。","Choose a reference in the current Thread working target."));
      return;
    }
    const index=draft.fileRefs.findIndex(item=>item.rootId===ref.rootId&&item.path===ref.path&&
      (item.kind??"file")===(ref.kind??"file")&&item.startLine===ref.startLine&&item.endLine===ref.endLine);
    if(index<0&&draft.fileRefs.length>=20){Alert.alert(L("参照は20件までです","Maximum 20 references"));return;}
    setDraft(serverId,conversationId,{text:nextText,fileRefs:index<0?[...draft.fileRefs,ref]:draft.fileRefs.map((item,i)=>i===index?ref:item)});
  };
  const appendCompletion=(ref:CompletionReference,nextText:string)=>{
    if(!editable)return;
    const draft=getDraft(serverId,conversationId);
    if("rootId" in ref){appendReference(ref,nextText);return;}
    const selected=draft.invocations??[];
    const index=selected.findIndex(item=>invocationKey(item)===invocationKey(ref));
    if(index<0&&selected.length>=20){Alert.alert(L("呼び出しは20件までです","Maximum 20 invocations"));return;}
    setDraft(serverId,conversationId,{text:nextText,invocations:index<0?[...selected,ref]:selected.map((item,i)=>i===index?ref:item)});
  };
  const handleAskAiFromFile = (ref: FileRef, _snippet: string) => {
    appendReference(ref,getDraft(serverId,conversationId).text);
    setActiveTab("chat");
  };

  const openFileRef = useCallback((ref: FileRef,sourceTarget?:ConversationMessage["sourceWorkTarget"]) => {
    if(!hasFileScope||ref.rootId!==rootId||(sourceTarget&&(sourceTarget.projectId!==projectId||sourceTarget.rootId!==rootId))){
      Alert.alert(locale==="ja"?"別の作業先の参照です":"Reference belongs to another work target");
      return;
    }
    setFilesNav((prev) => ({ path: ref.path, kind:ref.kind??"file",line: ref.startLine, rootId: ref.rootId, key: prev.key + 1 }));
    updateUiMemory(serverId, conversationId, { filesPath: ref.path });
    setActiveTab("files");
  }, [conversationId, serverId, setActiveTab, updateUiMemory,projectId,rootId,hasFileScope,locale]);

  const openContent = async (url: string, title: string, cachedUri?: string) => {
    if (cachedUri) {
      setViewer({ title, uri: cachedUri });
      return;
    }
    if (!apiClient||!activeProfile) return;
    const generation=previewGeneration(activeProfile.serverId);
    if (!apiClient.isSameOrigin(url)) {
      // Foreign media never receives the device token; open it externally only over HTTPS.
      if (/^https:\/\//i.test(url)) await Linking.openURL(url);
      return;
    }
    setViewer({ title, uri: null });
    try {
      const binary = await apiClient.fetchAuthenticatedBinary(url);
      if (binary.mimeType.startsWith("image/")) {
        setViewer({ title, uri: (await cacheBinary(binary,title,activeProfile,generation)).uri });
      } else {
        setViewer(null);
        await presentBinary(binary,title,activeProfile,generation);
      }
    } catch (error) {
      setViewer(null);
      Alert.alert(
        L("開けませんでした", "Could not open"),
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  const handleGoalAction = async (action: "start" | "pause" | "resume" | "cancel") => {
    if (!apiClient || !snapshot || snapshot.conversation.archivedAt || busyAction) return;
    if(action==="start" && (!goalObjective.trim()||goalVisible))return;
    const run=async()=>{
      if(await threadActions.goal(action,action==="start"?goalObjective.trim():undefined)&&operation.isMounted()){
        if(action==="start")setGoalObjective("");
        setGoalSheetOpen(false);
      }
    };
    if (action === "cancel") {
      Alert.alert(t("goalCancel"), L("Goal を中止しますか？", "Cancel this goal?"), [
        { text: t("cancel"), style: "cancel" },
        { text: t("goalCancel"), style: "destructive", onPress: () => void run() }
      ]);
      return;
    }
    await run();
  };

  const renderArtifactItem = (msg: ConversationMessage, id: string, onAccent: boolean, compact: boolean, fallbackLabel?: string) => {
    const meta = (msg.artifacts ?? []).find((item) => item.id === id);
    const name = meta?.fileName ?? fallbackLabel?.trim() ?? artifactNameMap[id] ?? `artifact ${id.slice(0, 8)}`;
    const scope = activeProfile ? previewScopeFromProfile(activeProfile) : null;
    const openAudioShare = async (title: string, cachedUri?: string) => {
      if (!apiClient || !activeProfile) return;
      const generation = previewGeneration(activeProfile.serverId);
      try {
        if (cachedUri) {
          const file = new File(cachedUri);
          if (file.exists) {
            if (await file.canPreview()) await file.preview();
            else await Share.share({ url: file.uri, title });
            return;
          }
        }
        const binary = await apiClient.fetchAuthenticatedBinary(apiClient.getArtifactContentUrl(id));
        await presentBinary(binary, title, activeProfile, generation);
      } catch (error) {
        Alert.alert(
          L("開けませんでした", "Could not open"),
          error instanceof Error ? error.message : String(error)
        );
      }
    };
    if (isPlayableAudioMeta(meta)) {
      return (
        <AudioAttachmentCard
          key={`a-${id}`}
          apiClient={apiClient}
          scope={scope}
          artifactId={id}
          meta={meta}
          displayName={name}
          onAccent={onAccent}
          onShare={(title, cachedUri) => void openAudioShare(title, cachedUri)}
        />
      );
    }
    return (
      <AttachmentThumbnail
        key={`a-${id}`}
        apiClient={apiClient}
        scope={scope}
        artifactId={id}
        meta={meta}
        displayName={name}
        onAccent={onAccent}
        compact={compact}
        hostThumbnails={hostThumbnails}
        onOpen={(title, cachedUri) => apiClient && void openContent(apiClient.getArtifactContentUrl(id), title, cachedUri)}
      />
    );
  };

  // The renderer keeps its identity while the message and what it reads are
  // unchanged, so memoized Markdown is not parsed again on every screen render.
  const latestArtifactItem = useRef(renderArtifactItem);
  latestArtifactItem.current = renderArtifactItem;
  const inlineArtifactRenderer = useMemo(() => {
    const cache = new WeakMap<ConversationMessage, (artifactId: string, alt: string) => React.ReactNode>();
    return (msg: ConversationMessage) => {
      let render = cache.get(msg);
      if (!render) {
        render = (artifactId, alt) =>
          msg.artifactIds.includes(artifactId) ? latestArtifactItem.current(msg, artifactId, false, false, alt) : null;
        cache.set(msg, render);
      }
      return render;
    };
  }, [apiClient, activeProfile, artifactNameMap, locale, hostThumbnails]);

  const renderAttachments = (msg: ConversationMessage, onAccent: boolean, excludeIds?: ReadonlySet<string>) => {
    const visibleIds = excludeIds ? msg.artifactIds.filter((id) => !excludeIds.has(id)) : msg.artifactIds;
    if (visibleIds.length === 0 && msg.mediaUrls.length === 0) return null;
    const fg = onAccent ? colors.fg.onAccent : colors.fg.secondary;
    const chipStyle = [
      styles.attachmentChip,
      {
        borderColor: onAccent ? colors.fg.onAccent : colors.border.default,
        borderRadius: radius.pill
      }
    ];
    const compact = visibleIds.length + msg.mediaUrls.length > 1;
    return (
      <View style={styles.bubbleChipRow}>
        {visibleIds.map((id) => renderArtifactItem(msg, id, onAccent, compact))}
        {msg.mediaUrls.map((url, idx) => {
          const name = url.split("?")[0]?.split("/").pop() || `media ${idx + 1}`;
          return (
            <Pressable
              key={`m-${idx}-${url}`}
              onPress={() => void openContent(url, name)}
              accessibilityRole="button"
              accessibilityLabel={name}
              style={chipStyle}
            >
              <ImageIcon size={12} color={fg} />
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: fg, fontSize: 11, fontWeight: "600", maxWidth: 160 }}>
                {name}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  const dirtyCount = gitStatusQuery.data?.files.length ?? 0;
  const maxContentWidth = width >= 768 ? 760 : undefined;
  const showChat = activeTab === "chat" || (activeTab==="files"?!hasFileScope:!projectId);
  // Keep this handler stable so the composer's later completion listener gets first refusal.
  useAndroidBack(!screenActive ? null : embedded
    ? (showChat ? embedded.onBack : showChatPane)
    : activeTab === "changes" ? showChatPane : null);
  const composerArtifacts = draft.artifactIds.map((id) => ({
    id,
    name: artifactNameMap[id] ?? `artifact ${id.slice(0, 8)}`,
    ...(artifactPreviewMap[id] ? { previewUri: artifactPreviewMap[id] } : {})
  }));
  const goalStatusColor = ["paused","blocked","usage_limited"].includes(goal?.status??"")
    ? colors.status.attention : colors.status.running;
  const goalStatusLabel = goal?.status==="paused"?t("goalPaused")
    :goal?.status==="waiting"?L("Goal 待機中","Goal waiting")
    :goal?.status==="blocked"?L("Goal 停止中","Goal blocked")
    :goal?.status==="usage_limited"?L("Goal 利用枠待ち","Goal usage limited")
    :t("goalRunning");
  const goalMetrics = goal
    ? [
        goal.turnCount !== undefined ? `${goal.turnCount} ${L("ターン", "turns")}` : null,
        goal.elapsedMs !== undefined ? formatDuration(goal.elapsedMs) : null
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const unreadFrom=botHomeId&&unread?.botId===botHomeId?unread.from:null;
  const unreadKey=unreadStartKey(timeline,unreadFrom,timelineWindow?.hasMoreOlder??false);
  const renderTimelineEntry = ({ item: entry }: { item: TimelineEntry }) => <View>
    {unreadFrom&&entryKey(entry)===unreadKey?<View accessible accessibilityLabel={botUnreadLabel(unreadFrom.count)} style={styles.unreadDivider}>
      <View style={[styles.unreadRule,{backgroundColor:colors.accent.text}]}/>
      <Text style={{color:colors.accent.text,fontSize:12,fontWeight:"600"}}>{botUnreadLabel(unreadFrom.count)}</Text>
      <View style={[styles.unreadRule,{backgroundColor:colors.accent.text}]}/>
    </View>:null}
    {renderEntry(entry)}
  </View>;

  const renderEntry = (entry: TimelineEntry) => {
    if(entry.kind==="work"){
      const reveal=revealedMessageId!==undefined&&containsMessage(entry,revealedMessageId)?revealedMessageId:undefined;
      return <View>
        {renderBranchLinks(entry.firstId,entry.lastId,true)}
        <WorkLogAccordion summaryLabel={`${L("作業ログ","Work log")} · ${entry.count}${entry.backend?` · ${BACKEND_LABELS[entry.backend].short}`:""}`}
          summaryIcon={entry.backend?<BackendIcon backend={entry.backend} size={14} decorative/>:undefined}
          isRunning={entry.running} reveal={reveal}>
          {entry.parts.map(part=>part.kind==="work"?apiClient?<ToolCallsAccordion key={part.firstId}
            client={apiClient} serverId={serverId} deviceId={activeProfile?.deviceId} conversationId={conversationId} group={part}
            reveal={reveal!==undefined&&reveal>=part.firstId&&reveal<=part.lastId?reveal:undefined}
            labels={{tools:L("ツール実行","Tool calls"),loadMore:L("さらに読み込む","Load more"),retry:t("retry"),loadFailed:t("loadFailed")}}/>:null:
            <View key={part.message.messageId}>
              <MarkdownContent text={part.message.text} fileRefs={part.message.fileRefs} onPressFileRef={openFileRef}/>
              {renderAttachments(part.message,false)}
            </View>)}
        </WorkLogAccordion>
        {renderBranchLinks(entry.firstId,entry.lastId,false)}
      </View>;
    }
    const msg = entry.msg;
    if(botHomeId&&entry.kind==="assistant"&&botSilentReply(msg))return <View>
      {renderBranchLinks(msg.messageId,msg.messageId,true)}
      <Text style={{color:colors.fg.muted,fontSize:12,paddingVertical:6}}>{L("返信不要","No reply needed")} · {formatMessageTime(msg.createdAt)}</Text>
      {renderBranchLinks(msg.messageId,msg.messageId,false)}
    </View>;
    const inputMeta = entry.kind === "assistant" ? null : (
      <View style={styles.userMetaRow}>
        <Text style={{ color: colors.fg.muted, fontSize: 11, fontVariant: [...TABULAR_NUMS] }}>
          {formatMessageTime(msg.createdAt)}{msg.phase==="unconfirmed"?` · ${L("受理未確認","Delivery unconfirmed")}`:""}
        </Text>
        <Pressable onPress={() => copyMessage(msg.messageId, msg.text)} hitSlop={15} accessibilityRole="button" accessibilityLabel={copiedMessageId === msg.messageId ? t("copied") : t("copy")}>
          {copiedMessageId === msg.messageId ? <Check size={13} color={colors.status.success} /> : <Copy size={13} color={colors.fg.muted} />}
        </Pressable>
        <Pressable onPress={() => setActionMessage(msg)} hitSlop={15} accessibilityRole="button" accessibilityLabel="Message actions">
          <MoreHorizontal size={14} color={colors.fg.muted} />
        </Pressable>
      </View>
    );
    if (entry.kind === "automated") {
      return (
        <View>
          {renderBranchLinks(msg.messageId,msg.messageId,true)}
          <AutomatedInput botWake={msg.automated==="bot_wake"} label={automatedInputLabel(msg,L)} text={msg.text} revealed={revealedMessageId===msg.messageId}>
            {inputMeta}
          </AutomatedInput>
          {renderBranchLinks(msg.messageId,msg.messageId,false)}
        </View>
      );
    }
    if (entry.kind === "user") {
      return (
        <View>
          {renderBranchLinks(msg.messageId,msg.messageId,true)}
          <View style={styles.userTurnWrap}>
            <View style={styles.userBubbleRow}>
              <View style={styles.inputJumpControls}>
                {(["previous","next"] as const).map(direction=>{
                  const disabled=inputNavigating||scrollTarget!==undefined||!canJumpInput(msg.messageId,direction);
                  const Icon=direction==="previous"?ChevronUp:ChevronDown;
                  return <Pressable key={direction} accessibilityRole="button"
                    accessibilityLabel={direction==="previous"?L("前の入力へ","Previous input"):L("次の入力へ","Next input")}
                    accessibilityState={{disabled}} disabled={disabled}
                    onPress={()=>void jumpInput(msg.messageId,direction)} style={({pressed})=>[styles.inputJumpButton,{opacity:disabled?0.25:pressed?0.6:1}]}>
                    <Icon size={19} color={colors.fg.secondary}/>
                  </Pressable>;
                })}
              </View>
            <View
              style={[styles.userBubble, { backgroundColor: colors.accent.solid, borderRadius: radius.lg }]}
            >
              {msg.fileRefs.length > 0 ? (
                <View style={styles.bubbleChipRow}>
                  {msg.fileRefs.map((ref, index) => (
                    <Text
                      key={`${ref.rootId}:${ref.path}:${index}`}
                      onPress={() => openFileRef(ref,msg.sourceWorkTarget)}
                      style={{ color: colors.fg.onAccent, opacity: 0.85, fontSize: 11, fontWeight: "600" }}
                    >
                      {`@${ref.path.split("/").pop()}${ref.kind==="directory"?"/":ref.startLine?`:L${ref.startLine}`:""}`}
                    </Text>
                  ))}
                </View>
              ) : null}
              {msg.invocations?.length?<View style={styles.bubbleChipRow}>
                {msg.invocations.map((ref,index)=><Text key={invocationKey(ref)+":"+index}
                  style={{color:colors.fg.onAccent,opacity:0.85,fontSize:11,fontWeight:"600"}}>
                  {invocationLabel(ref)}
                </Text>)}
              </View>:null}
              <Text selectable style={{
                color: colors.fg.onAccent,
                fontSize: theme.typography.baseFontSize,
                lineHeight: theme.typography.bodyLineHeight
              }}>
                {msg.text}
              </Text>
              {renderAttachments(msg, true)}
            </View>
            </View>
            {inputMeta}
          </View>
          {renderBranchLinks(msg.messageId,msg.messageId,false)}
        </View>
      );
    }

    const streaming = entry.running || msg.phase === "streaming" || msg.phase === "partial" || msg.phase === "delta";
    const inlinedIds = msg.artifactIds.length > 0 ? new Set(extractArtifactRefIds(msg.text)) : undefined;
    const renderInlineArtifact = msg.artifactIds.length > 0 ? inlineArtifactRenderer(msg) : undefined;
    const live = isLiveReply(entry);
    return (
      <View>
        {renderBranchLinks(msg.messageId,msg.messageId,true)}
        <View style={styles.assistantTurnWrap}>
          <MarkdownContent
            text={msg.text}
            fileRefs={msg.fileRefs}
            onPressFileRef={openFileRef}
            allowHtmlPreview={msg.kind === "assistant"}
            streaming={streaming}
            renderArtifact={renderInlineArtifact}
          />
          {renderAttachments(msg, false, inlinedIds)}
          {live ? null : <View style={styles.assistantMetaRow}>
            <Text style={{ color: colors.fg.muted, fontSize: 11, fontVariant: [...TABULAR_NUMS] }}>
              {formatMessageTime(msg.createdAt)}{msg.phase==="partial" ? ` · ${L("途中出力","Partial output")}` : ""}
            </Text>
            <Pressable onPress={() => copyMessage(msg.messageId, msg.text)} hitSlop={15} accessibilityRole="button" accessibilityLabel={copiedMessageId === msg.messageId ? t("copied") : t("copy")}>
              {copiedMessageId === msg.messageId ? <Check size={13} color={colors.status.success} /> : <Copy size={13} color={colors.fg.muted} />}
            </Pressable>
            <Pressable onPress={() => setActionMessage(msg)} hitSlop={15} accessibilityRole="button" accessibilityLabel="Message actions">
              <MoreHorizontal size={14} color={colors.fg.muted} />
            </Pressable>
          </View>}
        </View>
        {renderBranchLinks(msg.messageId,msg.messageId,false)}
      </View>
    );
  };

  const timelineHeader = (
    <>
      {canLoadOlder&&historyErrors.older?<Pressable accessibilityRole="button" disabled={loadingOlder||inputNavigating||scrollTarget!==undefined} onPress={()=>void loadHistory("older",true)} style={styles.loadOlderBtn}><Text style={{color:colors.accent.text}}>{L("以前の履歴を取得できませんでした · 再試行","Could not load earlier history · Retry")}</Text></Pressable>:null}
      {parentBranch ? (
        <Pressable accessibilityRole="link" onPress={() => onOpenConversation(parentBranch.conversationId, selfBranch?.forkBoundaryMessageId ?? undefined)} style={styles.forkHeaderRow}>
          <GitBranch size={15} color={colors.fg.secondary}/>
          <Text style={{color:colors.accent.text,fontSize:13}}>Parent conversation{parentBranch.title ? ` · ${parentBranch.title}` : ""}</Text>
          <ArrowUpRight size={14} color={colors.fg.muted}/>
        </Pressable>
      ) : null}
      {timelineRefreshError?<Pressable accessibilityRole="button" onPress={()=>{setTimelineRefreshError(false);setTimelineRefreshTick(value=>value+1);}} style={styles.loadOlderBtn}><Text style={{color:colors.accent.text}}>{L("履歴の更新に失敗しました · 再試行","History update failed · Retry")}</Text></Pressable>:null}
      {anchorUnavailable ? <Text style={{color:colors.fg.secondary,fontSize:12}}>{L("指定したメッセージへ移動できませんでした。","Could not jump to the requested message.")}</Text> : null}
      {anchorWindow?<Pressable accessibilityRole="button" onPress={returnToLatest} style={styles.loadOlderBtn}><Text style={{color:colors.accent.text}}>Viewing earlier context · Jump to latest</Text></Pressable>:null}
      {children.filter((branch) => branch.forkBoundaryMessageId === null).map((branch) => (
        <Pressable key={branch.conversationId} accessibilityRole="link" onPress={() => onOpenConversation(branch.conversationId)} style={styles.forkHeaderRow}>
          <GitBranch size={15} color={colors.fg.secondary}/>
          <Text style={{color:colors.accent.text,fontSize:13}}>{branch.title || "Fork"} · {formatMessageTime(branch.createdAt)} · original position unavailable</Text>
        </Pressable>
      ))}
    </>
  );

  const renderPendingBubble = (bubble: PendingMessageBubble) => {
    const synthetic: ConversationMessage = {
      messageId: -1,
      conversationId,
      inContext: false,
      turnId: null,
      direction: "inbound",
      kind: "user",
      phase: bubble.phase,
      text: bubble.text,
      fileRefs: bubble.fileRefs,
      artifactIds: bubble.artifactIds,
      ...(bubble.invocations?.length ? { invocations: bubble.invocations } : {}),
      mediaUrls: [],
      sourceConversationId: null,
      sourceMessageId: null,
      committedSeq: null,
      revision: 0,
      createdAt: "",
      updatedAt: ""
    };
    return (
      <View
        style={[
          styles.userTurnWrap,
          approvals.length > 0 || questions.length > 0 ? { marginBottom: 18 } : null
        ]}
        testID="pending-user-message"
      >
        <View style={styles.userBubbleRow}>
          <View
            style={[
              styles.userBubble,
              {
                backgroundColor: colors.accent.solid,
                borderRadius: radius.lg,
                opacity: bubble.phase === "uncertain" ? 0.82 : 1
              }
            ]}
          >
            {bubble.fileRefs.length > 0 ? (
              <View style={styles.bubbleChipRow}>
                {bubble.fileRefs.map((ref, index) => (
                  <Text
                    key={`${ref.rootId}:${ref.path}:${index}`}
                    style={{ color: colors.fg.onAccent, opacity: 0.85, fontSize: 11, fontWeight: "600" }}
                  >
                    {`@${ref.path.split("/").pop()}${ref.kind === "directory" ? "/" : ref.startLine ? `:L${ref.startLine}` : ""}`}
                  </Text>
                ))}
              </View>
            ) : null}
            {bubble.invocations?.length ? (
              <View style={styles.bubbleChipRow}>
                {bubble.invocations.map((ref, index) => (
                  <Text
                    key={invocationKey(ref) + ":" + index}
                    style={{ color: colors.fg.onAccent, opacity: 0.85, fontSize: 11, fontWeight: "600" }}
                  >
                    {invocationLabel(ref)}
                  </Text>
                ))}
              </View>
            ) : null}
            {bubble.text.length > 0 ? (
              <Text
                selectable
                style={{
                  color: colors.fg.onAccent,
                  fontSize: theme.typography.baseFontSize,
                  lineHeight: theme.typography.bodyLineHeight
                }}
              >
                {bubble.text}
              </Text>
            ) : null}
            {renderAttachments(synthetic, true)}
          </View>
        </View>
        {showPendingSpinner ? (
          <View style={styles.pendingSpinnerRow}>
            <ActivityIndicator
              size="small"
              color={colors.fg.secondary}
              accessibilityLabel={L("送信中", "Sending")}
            />
          </View>
        ) : bubble.phase === "uncertain" ? (
          <View style={styles.pendingSpinnerRow}>
            <Text style={{ color: colors.fg.muted, fontSize: 11 }}>
              {L("受理未確認", "Delivery unconfirmed")}
            </Text>
          </View>
        ) : null}
      </View>
    );
  };

  const timelineFooter = (
    <>
      {canLoadNewer&&historyErrors.newer?<Pressable accessibilityRole="button" disabled={loadingOlder||inputNavigating||scrollTarget!==undefined} onPress={()=>void loadHistory("newer",true)} style={styles.loadOlderBtn}><Text style={{color:colors.accent.text}}>{L("新しい履歴を取得できませんでした · 再試行","Could not load newer history · Retry")}</Text></Pressable>:null}
      {showPendingBubble && mobilePendingBubble ? renderPendingBubble(mobilePendingBubble) : null}
      {groupApprovals(approvals.filter((i) => i.kind === "approval")).map((group) => (
        <ApprovalCard
          key={group[0]!.capabilities?.group ?? interactionViewKey(group[0]!)}
          approvals={group}
          busy={busyAction||snapshotQuery.isError}
          // A failed send is already reported; rejecting stops the rest of a batch.
          onResolve={async(requestId,answer)=>{if(!await threadActions.resolve(requestId,answer,t("approvalRequired")))throw new Error("approval_not_sent");}}
        />
      ))}
      {questions.map((question) => question.kind === "question" ? (
        <QuestionCard
          key={interactionViewKey(question)}
          question={question}
          busy={busyAction||snapshotQuery.isError}
          onSubmit={async(requestId,expectedRevision,answers)=>{
            await threadActions.resolve(requestId,{kind:"question",decision:"answer",expectedRevision,answers},t("submitAnswers"));
          }}
        />
      ) : null)}
    </>
  );

  return (
    <ThreadLinkContext.Provider value={onOpenConversation}>
    <PageLinkContext.Provider value={openPageLink}>
    <KeyboardAvoidingScreen style={{ backgroundColor: colors.bg.chrome, paddingTop: embedded ? 0 : insets.top }}>
      {/* 1-line quiet chrome header (52pt) */}
      {embedded && showChat ? embedded.header({ sseState, isRunning }) : <View style={styles.header}>
        {onBack || embedded ? (
          <Pressable
            onPress={() => {
              if (activeTab !== "chat") setActiveTab("chat");
              else onBack?.();
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Back"
            style={styles.headerIconBtn}
          >
            <ArrowLeft size={22} color={colors.fg.primary} strokeWidth={1.75} />
          </Pressable>
        ) : null}

        <View style={styles.headerCenter}>
          <Text numberOfLines={1} maxFontSizeMultiplier={1.35} style={[styles.headerTitle, { color: colors.fg.primary }]}>
            {snapshot
              ? conversationDisplayName(snapshot.conversation, t("untitledConversation"))
              : snapshotQuery.isError ? t("loadFailed") : t("loading")}
          </Text>
          <Text numberOfLines={1} maxFontSizeMultiplier={1.25} style={{ color: colors.fg.secondary, fontSize: 12 }}>
            {sseState === "reconnecting" ? t("reconnecting") : sseState === "offline" ? t("offlineSynced", { time: lastSyncTime }) : [snapshot?.project?.name ?? (snapshot ? t("otherConversations") : undefined), activeProfile?.displayName, gitStatusQuery.data?.branch].filter(Boolean).join(" · ") || " "}
          </Text>
        </View>

        <View style={styles.headerActions}>
          {hasFileScope||projectId?<Pressable
            onPress={()=>setWorkspaceSheetOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={L("作業領域","Workspace")+(dirtyCount>0?" · "+dirtyCount+" changes":"")}
            accessibilityState={{selected:activeTab!=="chat"}}
            style={[styles.headerIconBtn,activeTab!=="chat"&&{backgroundColor:colors.accent.soft,borderRadius:radius.sm}]}>
            {projectId
              ?<FolderGit2 size={21} color={activeTab!=="chat"?colors.accent.text:colors.fg.secondary} strokeWidth={1.75}/>
              :<Folder size={21} color={activeTab!=="chat"?colors.accent.text:colors.fg.secondary} strokeWidth={1.75}/>}
            {dirtyCount>0?<View style={[styles.dirtyBadge,{backgroundColor:colors.status.attention,borderColor:colors.bg.chrome}]}/>:null}
          </Pressable>:null}
          <Pressable
            disabled={!snapshot}
            accessibilityState={{ disabled: !snapshot }}
            onPress={() => setMoreSheetOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="More options"
            style={styles.headerIconBtn}
          >
            <MoreHorizontal size={21} color={colors.fg.secondary} strokeWidth={1.75} />
          </Pressable>
        </View>
      </View>}

      {/* Main 24pt top-rounded canvas sheet */}
      <View
        style={[
          styles.canvas,
          {
            backgroundColor: colors.bg.canvas,
            borderTopLeftRadius: radius.sheet,
            borderTopRightRadius: radius.sheet
          }
        ]}
      >
        {/* Fixed 36pt Goal status strip (measured values only, no synthetic progress) */}
        {goal && goalVisible ? (
          <Pressable
            onPress={() => setGoalSheetOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={`${goalStatusLabel}: ${goal.objective}`}
            style={[styles.goalStrip, { borderBottomColor: colors.border.subtle }]}
          >
            <View style={[styles.goalDot, { backgroundColor: goalStatusColor }]} />
            <Text style={{ color: goalStatusColor, fontSize: 12, fontWeight: "600" }}>{goalStatusLabel}</Text>
            <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "500", flex: 1 }}>
              {goal.objective}
            </Text>
            <ChevronDown size={14} color={colors.fg.secondary} />
          </Pressable>
        ) : null}

        {/* Connection status stays in the header to preserve the timeline position. */}

        {/* Panes stay mounted after first visit so their state survives tab switches. */}
        <View style={{flex:1,position:"relative"}}>
        {hasFileScope && fileSource && mountedPanes.files ? (
          <RetainedPane active={activeTab==="files"} style={{paddingBottom:keyboardVisible||embedded||hideBottomInset?0:insets.bottom}}>
            <FilesViewerPane
              source={fileSource}
              sourceLabel={fileSource.kind==="thread"?snapshot?.workTarget?.workingDirectory?.split("/").filter(Boolean).at(-1):undefined}
              initialLocation={filesNav.path&&(!filesNav.rootId||filesNav.rootId===rootId)?filesNav.kind==="directory"?{kind:"directory",path:filesNav.path}:{kind:"file",path:filesNav.path,line:filesNav.line}:undefined}
              navKey={filesNav.key}
              backActive={!embedded && screenActive && activeTab === "files"}
              onBackFromRoot={showChatPane}
              onAskAi={handleAskAiFromFile}
            />
          </RetainedPane>
        ) : null}

        {projectId && mountedPanes.changes ? (
          <RetainedPane active={activeTab==="changes"} style={{paddingBottom:keyboardVisible||embedded||hideBottomInset?0:insets.bottom}}>
            <GitChangesPane projectId={projectId} rootId={rootId} visible={activeTab==="changes"} onAskAi={handleAskAiFromFile} />
          </RetainedPane>
        ) : null}

        <RetainedPane active={showChat}>
          {/* Timeline overlays stay inside the viewport, above fixed status bars. */}
          <View style={{flex:1,position:"relative"}}>
          {timelineWindow===null?(
            <View style={{flex:1,alignItems:"center",gap:12,paddingVertical:48}}>
              {(openingError||snapshotQuery.isError&&!snapshot)?<>
                <Text style={{color:colors.fg.secondary}}>{t("loadFailed")}</Text>
                <Pressable accessibilityRole="button" onPress={()=>{
                  if(openingError)setOpeningError(false);
                  else void snapshotQuery.refetch();
                }} style={{minHeight:44,justifyContent:"center",paddingHorizontal:16}}>
                  <Text style={{color:colors.accent.text,fontWeight:"600"}}>{t("retry")}</Text>
                </Pressable>
                {openingError&&anchorMessageId!==undefined&&snapshot?<Pressable accessibilityRole="button"
                  onPress={()=>{setIgnoreOpeningAnchor(true);setOpeningError(false);setAnchorUnavailable(true);}}
                  style={{minHeight:44,justifyContent:"center",paddingHorizontal:16}}>
                  <Text style={{color:colors.accent.text}}>{L("最近の履歴を開く","Open recent history")}</Text>
                </Pressable>:null}
              </>:<ActivityIndicator color={colors.fg.secondary}/>}
            </View>
          ):<FlatList
            ref={scrollRef}
            data={timeline}
            keyExtractor={entryKey}
            renderItem={renderTimelineEntry}
            ListHeaderComponent={timelineHeader}
            ListFooterComponent={timelineFooter}
            // Android's default removeClippedSubviews=true detaches visible cells
            // during layout/keyboard/scroll transitions; the window is bounded to 20 blocks.
            removeClippedSubviews={false}
            keyboardShouldPersistTaps="handled"
            maintainVisibleContentPosition={maintainVisibleContentPosition}
            initialNumToRender={16}
            maxToRenderPerBatch={10}
            windowSize={9}
            viewabilityConfig={viewabilityConfig}
            onViewableItemsChanged={onViewableItemsChanged}
            onScrollToIndexFailed={onScrollToIndexFailed}
            onScroll={onScroll}
            onScrollBeginDrag={onScrollBeginDrag}
            onScrollEndDrag={onScrollEndDrag}
            onMomentumScrollBegin={onMomentumScrollBegin}
            onMomentumScrollEnd={onMomentumScrollEnd}
            onLayout={onLayout}
            onContentSizeChange={onContentSizeChange}
            scrollEventThrottle={32}
            contentContainerStyle={[
              styles.timelineContent,
              maxContentWidth ? { maxWidth: maxContentWidth, alignSelf: "center", width: "100%" } : null
            ]}
          />}

          {loadingHistory?<View pointerEvents="none" style={{position:"absolute",left:0,right:0,alignItems:"center",...(loadingHistory==="older"?{top:8}:{bottom:8})}}>
            <View style={{backgroundColor:colors.bg.raised,borderRadius:radius.pill,padding:8}}>
              <ActivityIndicator size="small" color={colors.fg.secondary}/>
            </View>
          </View>:null}
          {/* Scroll-to-bottom FAB when reading history */}
          {timelineWindow!==null&&!atBottom ? (
            <Pressable
              onPress={returnToLatest}
              accessibilityLabel="Scroll to bottom"
              style={[styles.scrollFab, { backgroundColor: colors.bg.raised, borderColor: colors.border.default }]}
            >
              <ChevronDown size={20} color={colors.fg.primary} />
            </Pressable>
          ) : null}
          </View>
          {snapshot?.recoveryRequired?<Pressable accessibilityRole="button" onPress={()=>chooseForkTarget()}
            style={[styles.uncertainBar,{backgroundColor:colors.status.attentionBg,borderTopColor:colors.border.subtle}]}>
            <Text style={{flex:1,color:colors.fg.primary,fontSize:13}}>{L("このスレッドでは実行を継続できません。確定履歴から分岐できます。","Execution cannot continue here. Fork committed history into a new thread.")}</Text>
            <Text style={{color:colors.accent.text,fontSize:13,fontWeight:"600"}}>{L("分岐","Fork")}</Text>
          </Pressable>:null}
          {/* Unresolved send status bar (reserved / uncertain / rejected). Never auto-resends.
              Hidden during normal in-flight sending when integrated into the timeline bubble. */}
          {pendingSend && !suppressSendingBar &&
          (pendingSend.status === "reserved" || pendingSend.status === "uncertain" || pendingSend.status === "rejected") ? (
            <View
              style={[
                styles.uncertainBar,
                {
                  backgroundColor:
                    pendingSend.status === "rejected"
                      ? colors.status.dangerBg
                      : pendingSend.status === "uncertain"
                        ? colors.status.attentionBg
                        : colors.status.runningBg,
                  borderTopColor: colors.border.subtle
                },
                pendingSend.queue||pendingSend.fork?{flexDirection:"column",alignItems:"stretch"}:null
              ]}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <StatusBadge
                  compact
                  kind={
                    pendingSend.status === "rejected"
                      ? "danger"
                      : pendingSend.status === "uncertain"
                        ? "uncertain"
                        : "running"
                  }
                  label={
                    pendingSend.freshThreadRevision!==undefined?(botHome?L("Home の更新結果未確認","Home refresh unconfirmed"):L("新規スレッド作成結果未確認","New thread creation unconfirmed")):
                    pendingSend.fork?L("分岐結果未確認","Fork result unconfirmed"):
                    pendingSend.status === "rejected"
                      ? pendingSend.queue?L("Queue登録失敗","Queue registration failed"):t("sendRejected")
                      : pendingSend.status === "uncertain"
                        ? pendingSend.queue?L("Queue受付未確認","Queue receipt unconfirmed"):t("deliveryUncertain")
                        : pendingSend.queue?L("Queue登録中","Registering queue input"):t("sending")
                  }
                />
                <Text numberOfLines={1} style={{ color: colors.fg.secondary, fontSize: 12 }}>
                  {pendingSend.errorMessage??(pendingSend.fork?L("分岐一覧を確認するか、同じ要求を再試行してください。","Check branches or retry the exact original request."):pendingSend.text)}
                </Text>
              </View>
              <View style={{ flexDirection: "row", gap: 12, alignItems: "center",flexWrap:"wrap",justifyContent:"flex-end" }}>
                {pendingSend.freshThreadRevision!==undefined?<Pressable disabled={busyAction||!snapshot||snapshotQuery.isError||pendingSend.deviceId!==activeProfile?.deviceId}
                  onPress={()=>void retryFreshThread()} accessibilityRole="button" hitSlop={6}>
                  <Text style={{color:colors.accent.text,fontSize:12,fontWeight:"600"}}>{botHome?L("更新を再試行","Retry refresh"):L("同じ要求を再試行","Retry same new thread")}</Text>
                </Pressable>:pendingSend.fork?<Pressable
                  disabled={busyAction||pendingSend.replayBlocked||pendingSend.deviceId!==activeProfile?.deviceId}
                  onPress={()=>void executeFork(pendingSend.fork!,true)}
                  accessibilityRole="button" hitSlop={6}>
                  <Text style={{color:colors.accent.text,fontSize:12,fontWeight:"600"}}>Retry same fork</Text>
                </Pressable>:<Pressable
                  disabled={busyAction}
                  onPress={() => void handleCheckPendingDelivery()}
                  hitSlop={6}
                >
                  {checkingPending ? (
                    <ActivityIndicator size="small" color={colors.fg.secondary} />
                  ) : (
                    <Text style={{ color: colors.accent.text, fontSize: 12, fontWeight: "600" }}>
                      {t("checkDeliveryStatus")}
                    </Text>
                  )}
                </Pressable>}
                {pendingSend.queue&&!pendingSend.replayBlocked&&pendingSend.status!=="rejected"?<Pressable disabled={busyAction||pendingSend.queue.deviceId!==activeProfile?.deviceId} onPress={()=>void retryPendingQueue()} hitSlop={6}
                  accessibilityRole="button" accessibilityLabel={L("同じIDで登録を再試行","Retry same queue registration")}>
                  <Text style={{color:colors.accent.text,fontSize:12,fontWeight:"600"}}>{L("登録再試行","Retry")}</Text>
                </Pressable>:null}
                <Pressable disabled={busyAction} onPress={()=>pendingSend.freshThreadRevision!==undefined?forgetPendingFreshThread(pendingSend):pendingSend.fork?forgetPendingFork(pendingSend):restorePendingToDraft(pendingSend)} hitSlop={6} accessibilityRole="button">
                  <Text style={{ color: colors.fg.primary, fontSize: 12, fontWeight: "600" }}>{pendingSend.freshThreadRevision!==undefined||pendingSend.fork?L("要求を解除","Clear receipt"):t("restoreToDraft")}</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* Pending approval jump banner */}
          {timelineWindow!==null&&!atBottom && (pendingApprovals.length > 0 || hasOpenQuestion) ? (
            <Pressable
              onPress={returnToLatest}
              style={[styles.jumpBanner, { backgroundColor: colors.status.attentionBg }]}
            >
              <Text style={{ color: colors.status.attention, fontSize: 13, fontWeight: "600" }}>
                {pendingApprovals.length?t("pendingApprovalJump", { count: pendingApprovals.length }):L("質問に答える","Answer question")}
              </Text>
            </Pressable>
          ) : null}

        </RetainedPane>
        </View>
      </View>

      {showChat&&hydrationError?<Pressable accessibilityRole="button" onPress={()=>void retryHydration()} style={{padding:12}}><Text style={{color:colors.status.attention}}>Could not load local draft · Retry</Text></Pressable>:null}
      {showChat&&queue&&(queue.items.length>0||queue.paused)?<QueueSummary queue={queue} snapshot={snapshot} busy={busyAction}
        recoveryRequired={Boolean(snapshot?.recoveryRequired)} archived={Boolean(snapshot?.conversation.archivedAt)}
        onMutate={handleQueueMutation}/>:null}
      {showChat&&aside?.threadId===conversationId?<SideQuestionCard item={aside} close={()=>setAside(null)}
        retry={()=>void askAside(aside.question)} fork={()=>forkAside(aside.question)}/>:null}
      {showChat && embedded?.aboveComposer?.(timeline)}
      {showChat&&replacedHome?(()=>{
        if(embedded){
          return <View style={[styles.uncertainBar,{backgroundColor:colors.status.attentionBg,borderTopColor:colors.border.subtle}]}>
            <Text style={{flex:1,color:colors.fg.primary,fontSize:13}}>{L("この Bot チャットはリセットされました。最新チャットへ切り替えています…","This Bot chat was reset. Switching to the current chat…")}</Text>
            <Pressable accessibilityRole="button" onPress={()=>void queryClient.invalidateQueries({queryKey:["bots"]})} style={{minHeight:44,justifyContent:"center",paddingHorizontal:6}}>
              <Text style={{color:colors.accent.text,fontSize:13,fontWeight:"600"}}>{L("再読み込み","Refresh")}</Text>
            </Pressable>
          </View>;
        }
        const botDeleted=replacedHomeBotsQuery.isSuccess&&!replacedHomeBot;
        const openCurrent=!botDeleted&&botHomeId&&onOpenBot
          ?()=>onOpenBot(botHomeId)
          :!botDeleted&&replacedHomeBot?.homeConversationId&&replacedHomeBot.homeConversationId!==conversationId
            ?()=>onOpenConversation(replacedHomeBot.homeConversationId!,undefined,true)
            :null;
        return <View style={[styles.uncertainBar,{backgroundColor:colors.status.attentionBg,borderTopColor:colors.border.subtle}]}>
          <Text style={{flex:1,color:colors.fg.primary,fontSize:13}}>
            {botDeleted
              ?L("この Bot は削除済みのため読み取り専用です。","This Bot was deleted. This chat is read-only.")
              :L("この Bot チャットはリセット済みのため読み取り専用です。","This Bot chat was reset and is read-only.")}
          </Text>
          {openCurrent?<Pressable accessibilityRole="button" onPress={openCurrent} style={{minHeight:44,justifyContent:"center",paddingHorizontal:6}}>
            <Text style={{color:colors.accent.text,fontSize:13,fontWeight:"600"}}>{L("最新を開く","Open latest")}</Text>
          </Pressable>:null}
        </View>;
      })():null}
      {showChat&&quotaStop?<QuotaStopNotice key={quotaStop.failureMessageId} stop={quotaStop}
        onReviewHistory={()=>void returnToLatest()} onOpenDashboard={onOpenDashboard}
        onChooseModel={!isHydrated||busyAction||pendingSend?undefined:()=>setAiSheetOpen(true)}/>:null}
      {/* Floating pill composer (shown on Chat) */}
      {showChat ? (
        <FloatingComposer
          text={draft.text}
          conversationId={conversationId}
          completionScope={snapshot?JSON.stringify([snapshot.workTarget??null,snapshot.aiSettings.effective.backend]):null}
          hasFileScope={hasFileScope}
          botHome={botHome}
          onSelectReference={appendCompletion}
          invocations={draft.invocations}
          onRemoveInvocation={index=>setDraft(serverId,conversationId,{invocations:(draft.invocations??[]).filter((_,i)=>i!==index)})}
          onChangeText={(value) => setDraft(serverId, conversationId, { text: value })}
          fileRefs={draft.fileRefs}
          artifactNames={composerArtifacts}
          onPreviewArtifact={(art) => {
            if (apiClient) void openContent(apiClient.getArtifactContentUrl(art.id), art.name, art.previewUri);
          }}
          onRemoveFileRef={(idx) =>
            setDraft(serverId, conversationId, {
              fileRefs: draft.fileRefs.filter((_, i) => i !== idx)
            })
          }
          onRemoveArtifact={(id) => {
            setDraft(serverId, conversationId, {
              artifactIds: getDraft(serverId,conversationId).artifactIds.filter((a) => a !== id)
            });
          }}
          onPressPlus={() => setAttachSheetOpen(true)}
          onPressSettings={() => setAiSheetOpen(true)}
          onPasteImage={payload=>void attachPastedImage(payload)}
          actions={actions}
          onSend={action=>void handleComposerAction(action)}
          onStop={() => void handleStop()}
          settings={settings}
          defaultModelName={defaultModelName}
          executionContext={snapshot?.executionContext}
          runningBackend={activeTurn?.backendKind ?? null}
          isRunning={isRunning}
          editable={editable}
          canSubmit={canSubmit}
          canAttach={canAttach}
          bottomInset={keyboardVisible || embedded || hideBottomInset ? 0 : insets.bottom}
        />
      ) : null}

      {/* AI Settings Sheet */}
      {aiSheetOpen && snapshot ? (
        <AiSettingsSheet
          visible
          onClose={() => setAiSheetOpen(false)}
          currentSettings={snapshot.aiSettings}
          configuredBackends={clientInfoQuery.data?.backends.configured ?? ["codex", "claude", "antigravity", "opencode"]}
          runningBackend={activeTurn?.backendKind ?? null}
          onApply={handleApplyAiSettings}
          saving={busyAction}
        />
      ) : null}

      {/* Goal detail sheet */}
      <BottomSheetModal visible={goalSheetOpen} title="Goal" onClose={() => setGoalSheetOpen(false)}>
        {goal && goalVisible ? (
          <>
            <View style={styles.goalSheetStatus}>
              <View style={[styles.goalDot, { backgroundColor: goalStatusColor }]} />
              <Text style={{ color: colors.fg.secondary, fontSize: 13, fontWeight: "600" }}>{goalStatusLabel}</Text>
            </View>
            <Text selectable style={{ color: colors.fg.primary, fontSize: 15, lineHeight: 22 }}>
              {goal.objective}
            </Text>
            {goalMetrics ? (
              <Text style={{ color: colors.fg.muted, fontSize: 12, fontVariant: [...TABULAR_NUMS] }}>{goalMetrics}</Text>
            ) : null}
            {goal.stopReason ? (
              <Text style={{ color: colors.fg.secondary, fontSize: 13 }}>
                {`${L("停止理由", "Stop reason")}: ${goal.stopReason}`}
              </Text>
            ) : null}
            <View style={styles.goalActions}>
              {goal.status === "active" || goal.status === "waiting" ? (
                <Pressable
                  disabled={busyAction}
                  accessibilityRole="button"
                  onPress={() => void handleGoalAction("pause")}
                  style={[styles.goalBtn, { borderColor: colors.border.default, borderRadius: radius.pill }]}
                >
                  <Text style={{ color: colors.fg.primary, fontWeight: "600", fontSize: 14 }}>{t("goalPause")}</Text>
                </Pressable>
              ) : (
                <Pressable
                  disabled={busyAction}
                  accessibilityRole="button"
                  onPress={() => void handleGoalAction("resume")}
                  style={[styles.goalBtn, { backgroundColor: colors.accent.solid, borderColor: colors.accent.solid, borderRadius: radius.pill }]}
                >
                  <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 14 }}>{t("goalResume")}</Text>
                </Pressable>
              )}
              <Pressable
                disabled={busyAction}
                accessibilityRole="button"
                onPress={() => void handleGoalAction("cancel")}
                style={[styles.goalBtn, { borderColor: colors.status.danger, borderRadius: radius.pill }]}
              >
                <Text style={{ color: colors.status.danger, fontWeight: "600", fontSize: 14 }}>{t("goalCancel")}</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <>
            <Text style={{color:colors.fg.secondary,fontSize:13}}>{L("達成したい目標を入力します。AIが目標の達成まで継続して作業します。","Enter an objective for the AI to work toward.")}</Text>
            <TextInput multiline value={goalObjective} onChangeText={setGoalObjective} maxLength={1500}
              editable={!busyAction} accessibilityLabel={L("目標","Goal objective")} placeholder={L("達成したい目標","Objective")}
              placeholderTextColor={colors.fg.muted} style={[styles.modalInput,{minHeight:120,textAlignVertical:"top",color:colors.fg.primary,borderColor:colors.border.default,backgroundColor:colors.bg.subtle,borderRadius:radius.md}]}/>
            {(()=>{
              const canStartGoal=Boolean(goalObjective.trim()&&!busyAction&&!snapshot?.recoveryRequired&&!snapshot?.conversation.archivedAt);
              return <Pressable disabled={!canStartGoal}
                accessibilityRole="button" accessibilityState={{disabled:!canStartGoal,busy:busyAction}} onPress={()=>void handleGoalAction("start")}
                style={[styles.modalPrimaryBtn,{backgroundColor:canStartGoal?colors.accent.solid:colors.bg.subtle,borderRadius:radius.pill}]}>
                {busyAction?<ActivityIndicator size="small" color={colors.fg.secondary}/>:
                  <Text style={{color:canStartGoal?colors.fg.onAccent:colors.fg.muted,fontSize:15,fontWeight:"600"}}>{L("Goal を開始","Start goal")}</Text>}
              </Pressable>;
            })()}
          </>
        )}
      </BottomSheetModal>

      {/* Attach / @File Sheet */}
      <BottomSheetModal visible={attachSheetOpen} title="Attach" onClose={() => setAttachSheetOpen(false)}>
        <Pressable
          accessibilityRole="button"
          onPress={() => void handleAttachImage()}
          style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
        >
          <ImageIcon size={17} color={colors.fg.secondary} />
          <Text style={{ color: colors.fg.primary, fontSize: 15 }}>Image</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => void handleAttachFile()}
          style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
        >
          <Paperclip size={17} color={colors.fg.secondary} />
          <Text style={{ color: colors.fg.primary, fontSize: 15 }}>Upload file</Text>
        </Pressable>
        {hasFileScope ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setAttachSheetOpen(false);
              setActiveTab("files");
            }}
            style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
          >
            <Text style={{ color: colors.fg.primary, fontSize: 15 }}>@ Reference workspace file</Text>
          </Pressable>
        ) : null}
      </BottomSheetModal>

      <BottomSheetModal visible={interactionHistoryOpen} title={L("承認・質問の履歴","Interaction history")} expanded onClose={()=>setInteractionHistoryOpen(false)}>
        <View style={{flexDirection:"row",gap:8,flexWrap:"wrap"}}>
          {(["approval","question"] as const).map(kind=><Pressable key={kind} accessibilityRole="button"
            accessibilityState={{selected:interactionHistoryKind===kind}} onPress={()=>{setInteractionHistoryKind(kind);setInteractionHistoryBefore(undefined);}}
            style={[styles.goalBtn,{borderColor:colors.border.default,backgroundColor:interactionHistoryKind===kind?colors.accent.soft:colors.bg.subtle,borderRadius:radius.pill}]}>
            <Text style={{color:colors.fg.primary}}>{kind==="approval"?L("承認","Approvals"):L("質問","Questions")}</Text>
          </Pressable>)}
          {interactionHistoryBefore?<Pressable accessibilityRole="button" style={[styles.goalBtn,{borderColor:colors.border.default,borderRadius:radius.pill}]}
            onPress={()=>setInteractionHistoryBefore(undefined)}><Text style={{color:colors.accent.text}}>{L("最新","Latest")}</Text></Pressable>:null}
        </View>
        {interactionHistory.isPending?<ActivityIndicator color={colors.fg.secondary}/>:interactionHistory.isError?
          <Pressable accessibilityRole="button" onPress={()=>void interactionHistory.refetch()}><Text style={{color:colors.status.danger}}>{interactionHistory.error.message} · Retry</Text></Pressable>:
          <>
            {interactionHistory.data?.interactions.length===0?<Text style={{color:colors.fg.secondary}}>{L("履歴はありません","No history")}</Text>:null}
            {interactionHistory.data?.interactions.map(item=>item.kind==="approval"
              ?<ApprovalCard key={item.id} approvals={[{...item,actionable:false}]} busy={false} onResolve={async()=>{}}/>
              :<QuestionCard key={item.id} question={{...item,actionable:false}} busy={false} onSubmit={async()=>{}}/>)}
            {interactionHistory.data?.nextCursor?<Pressable accessibilityRole="button" style={[styles.goalBtn,{borderColor:colors.border.default,borderRadius:radius.pill}]}
              onPress={()=>setInteractionHistoryBefore(interactionHistory.data?.nextCursor??undefined)}>
              <Text style={{color:colors.accent.text}}>{L("以前の履歴","Older history")}</Text>
            </Pressable>:null}
          </>}
      </BottomSheetModal>

      {/* More Sheet */}
      {scheduledTasksOpen&&apiClient&&snapshot&&activeProfile?<ScheduledTasksSheet client={apiClient} serverId={serverId} deviceId={activeProfile.deviceId} conversation={{id:conversationId,title:conversationDisplayName(snapshot.conversation,"Untitled")}} allowCreate={!snapshot.conversation.archivedAt&&!conversationId.startsWith("system:")} onClose={()=>setScheduledTasksOpen(false)}/>:null}
      <BottomSheetModal visible={workspaceSheetOpen} title={L("作業領域","Workspace")} onClose={()=>setWorkspaceSheetOpen(false)}>
        {activeTab!=="chat"?<Pressable accessibilityRole="button" onPress={()=>{setWorkspaceSheetOpen(false);setActiveTab("chat");}} style={styles.menuRow}><Text style={{color:colors.fg.primary,fontSize:15}}>{L("チャットに戻る","Back to chat")}</Text></Pressable>:null}
        {hasFileScope?<Pressable accessibilityRole="button" accessibilityState={{selected:activeTab==="files"}} onPress={()=>{setWorkspaceSheetOpen(false);setActiveTab("files");}} style={styles.menuRow}><Folder size={17} color={colors.fg.secondary}/><Text style={{color:colors.fg.primary,fontSize:15}}>{L("ファイル","Files")}</Text></Pressable>:null}
        {projectId?<Pressable accessibilityRole="button" accessibilityState={{selected:activeTab==="changes"}} onPress={()=>{setWorkspaceSheetOpen(false);setActiveTab("changes");}} style={styles.menuRow}><FileDiff size={17} color={colors.fg.secondary}/><Text style={{color:colors.fg.primary,fontSize:15}}>{L("変更とコミット","Changes & Commits")}{dirtyCount>0?" · "+dirtyCount:""}</Text></Pressable>:null}
      </BottomSheetModal>
      <BottomSheetModal visible={moreSheetOpen} title="Thread" onClose={() => setMoreSheetOpen(false)}>
        <Text accessibilityRole="header" style={{fontSize:12,fontWeight:"600",color:colors.fg.secondary,paddingTop:8}}>{L("実行","Execution")}</Text>
        <Pressable accessibilityRole="button" onPress={()=>{setMoreSheetOpen(false);setInteractionHistoryBefore(undefined);setInteractionHistoryOpen(true);}}
          style={[styles.menuRow,{borderBottomColor:colors.border.subtle}]}>
          <Clock size={17} color={colors.fg.secondary}/>
          <Text style={{color:colors.fg.primary,fontSize:15}}>{L("承認・質問の履歴","Interaction history")}</Text>
        </Pressable>
        {!conversationId.startsWith("system:")?<Pressable accessibilityRole="button" onPress={()=>{setMoreSheetOpen(false);setScheduledTasksOpen(true);}} style={[styles.menuRow,{borderBottomColor:colors.border.subtle}]}>
          <Clock size={17} color={colors.fg.secondary}/>
          <Text style={{color:colors.fg.primary,fontSize:15}}>Scheduled Tasks{(snapshot?.conversation.scheduledTaskCount??0)>0?" · "+snapshot?.conversation.scheduledTaskCount:""}</Text>
        </Pressable>:null}
        {snapshot && !snapshot.conversation.archivedAt && !conversationId.startsWith("system:") ? (
          <Pressable
            onPress={() => {
              setMoreSheetOpen(false);
              if(!goalVisible)setGoalObjective("");
              setGoalSheetOpen(true);
            }}
            style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
          >
            <Target size={17} color={colors.fg.secondary} />
            <Text style={{ color: colors.fg.primary, fontSize: 15 }}>Goal</Text>
          </Pressable>
        ) : null}
        <Text accessibilityRole="header" style={{fontSize:12,fontWeight:"600",color:colors.fg.secondary,paddingTop:16}}>{L("スレッド設定","Thread settings")}</Text>
        <Pressable
          onPress={() => {
            setMoreSheetOpen(false);
            setRenameText(snapshot?.conversation.title ?? "");
            setRenameModalOpen(true);
          }}
          style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
        >
          <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{t("rename")}</Text>
        </Pressable>

        <Pressable
          onPress={async () => {
            if (!apiClient || !snapshot) return;
            setMoreSheetOpen(false);
            await threadActions.attributes({expectedRevision:snapshot.conversation.attrRevision,pinned:!snapshot.conversation.pinned},t("pin"));
          }}
          style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
        >
          <Pin size={17} color={colors.fg.secondary} />
          <Text style={{ color: colors.fg.primary, fontSize: 15 }}>
            {snapshot?.conversation.pinned ? t("unpin") : t("pin")}
          </Text>
        </Pressable>



        <Pressable
          onPress={async () => {
            if (!apiClient || !snapshot) return;
            const archived = Boolean(snapshot.conversation.archivedAt);
            if (!archived && !snapshot.recoveryRequired && (isRunning || approvals.some(a=>a.current&&["pending","forwarding","timing_out","uncertain"].includes(a.status)) || questions.some(q=>q.current&&["open","forwarding","uncertain"].includes(q.status)))) {
              Alert.alert("Conversation is active", "Wait for work and pending requests before archiving.");
              return;
            }
            setMoreSheetOpen(false);
            const abandon=!archived&&!!snapshot.recoveryRequired&&!snapshot.conversation.executionClosedAt;
            const archive=()=>threadActions.attributes({expectedRevision:snapshot.conversation.attrRevision,archived:!archived,...(abandon?{abandonExecution:true as const}:{})},"Archive failed");
            if(abandon){Alert.alert(L("未確定の実行を終了","Abandon unresolved execution"),L("未確定の実行を永久に終了してアーカイブします。外部への変更や送信結果は取り消せません。","Archive and permanently abandon unresolved execution. Earlier effects and uncertain delivery cannot be undone."),[{text:t("cancel"),style:"cancel"},{text:L("アーカイブ","Archive"),style:"destructive",onPress:()=>void archive()}]);return;}
            await archive();
          }}
          style={[styles.menuRow, {borderBottomColor: colors.border.subtle}]}
        >
          <Archive size={17} color={colors.fg.secondary}/>
          <Text style={{color:colors.fg.primary,fontSize:15}}>{snapshot?.conversation.archivedAt ? "Unarchive" : "Archive"}</Text>
        </Pressable>

        <Pressable
          onPress={() => {
            setMoreSheetOpen(false);
            setAiSheetOpen(true);
          }}
          style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
        >
          <SlidersHorizontal size={17} color={colors.fg.secondary} />
          <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{t("aiSettings")}</Text>
        </Pressable>

      </BottomSheetModal>

      {/* Message Long-Press / Accessibility Action Sheet */}
      <BottomSheetModal visible={Boolean(actionMessage)} title="Message Actions" onClose={() => setActionMessage(null)}>
        {actionMessage ? (
          <>
            <Pressable
              onPress={async () => {
                await Clipboard.setStringAsync(actionMessage.text);
                setActionMessage(null);
              }}
              style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
            >
              <Copy size={17} color={colors.fg.secondary} />
              <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{t("copy")}</Text>
            </Pressable>

            <Pressable
              onPress={() => {
                setSelectTextContent(actionMessage.text);
                setActionMessage(null);
              }}
              style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
            >
              <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{L("テキストを選択", "Select text")}</Text>
            </Pressable>

            <Text style={{ color: colors.fg.muted, fontSize: 12, paddingTop: 10 }}>
              {isRunning ? `${t("forkRunningPrefixNotice")} · ${t("forkFileWarning")}` : t("forkFileWarning")}
            </Text>

            <Pressable
              disabled={busyAction||!!pendingSend||!canForkMessage(snapshot,actionMessage)}
              onPress={()=>chooseForkTarget(actionMessage)}
              style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
            >
              <GitBranch size={17} color={colors.fg.secondary} />
              <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{t("forkFromHere")}</Text>
            </Pressable>

            {busyAction||pendingSend||!canForkMessage(snapshot,actionMessage)?null:actionMessage.direction === "inbound" ? (
              <Pressable
                onPress={() => {
                  setEditPromptText(actionMessage.text);
                  setEditInvocations(actionMessage.invocations??[]);
                  setEditModalOpen(true);
                }}
                style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
              >
                <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{t("editAndRetry")}</Text>
              </Pressable>
            ) : (
              <Pressable
                onPress={() => {
                  void handleFork(undefined, { kind: "regenerate", assistantMessageId: actionMessage.messageId });
                }}
                style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
              >
                <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{t("regenerate")}</Text>
              </Pressable>
            )}

            <Pressable
              onPress={async () => {
                await Share.share({ message: actionMessage.text });
                setActionMessage(null);
              }}
              style={styles.menuRow}
            >
              <Share2 size={17} color={colors.fg.secondary} />
              <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{t("share")}</Text>
            </Pressable>
          </>
        ) : null}
      </BottomSheetModal>

      <BottomSheetModal
        visible={selectTextContent !== null}
        expanded
        title={L("テキストを選択", "Select text")}
        onClose={() => setSelectTextContent(null)}
      >
        <ScrollView
          style={[
            styles.modalInput,
            {
              flex: 1,
              borderColor: colors.border.subtle,
              backgroundColor: colors.bg.subtle,
              borderRadius: radius.md,
            }
          ]}
          contentContainerStyle={{ paddingBottom: 16 }}
        >
          <Text
            selectable
            style={{
              color: colors.fg.primary,
              fontSize: 15,
              lineHeight: 22
            }}
          >
            {selectTextContent ?? ""}
          </Text>
        </ScrollView>
      </BottomSheetModal>

      {forkPlan?<BottomSheetModal visible expanded={forkBrowsing} title={t("forkFromHere")} onClose={closeForkPlan}>
        <Text style={{color:colors.fg.secondary,fontSize:13}}>{t("forkFileWarning")}</Text>
        {forkPlan.projectId===null?
          <UnassignedDirectoryPicker value={forkPlan.cwd} allowDefault={forkPlan.originalCwd===null}
            disabled={busyAction||!!pendingSend} onBrowsingChange={setForkBrowsing}
            onChange={cwd=>setForkPlan(current=>current&&current.projectId===null?{...current,cwd}:current)}/>:
          <WorkTargetPicker query={forkTargets} value={forkPlan.target} disabled={busyAction||!!pendingSend}
            onChange={target=>setForkPlan(current=>current&&current.projectId!==null?{...current,target}:current)}/>}
        {(forkPlan.projectId===null?forkPlan.cwd!==forkPlan.originalCwd:!sameWorkTarget(forkPlan.original,forkPlan.target))?<Text style={{color:colors.fg.secondary,fontSize:13}}>The new thread will use the selected working directory. Only committed conversation history is carried over.</Text>:null}
        <Pressable accessibilityRole="button" disabled={busyAction||!!pendingSend||!forkTargetReady}
          onPress={submitForkPlan} style={[styles.modalPrimaryBtn,{backgroundColor:colors.accent.solid,borderRadius:radius.pill,opacity:busyAction?0.6:1}]}>
          {busyAction?<ActivityIndicator color={colors.fg.onAccent}/>:<Text style={{fontWeight:"600",fontSize:15,color:colors.fg.onAccent}}>Fork thread</Text>}
        </Pressable>
      </BottomSheetModal>:null}

      {/* Edit & Retry Fork Sheet */}
      <BottomSheetModal visible={editModalOpen} title={t("editAndRetry")} onClose={()=>{if(!operation.isBusy())setEditModalOpen(false);}}>
        <TextInput
          multiline
          value={editPromptText}
          editable={!busyAction&&!pendingSend}
          onChangeText={setEditPromptText}
          style={[
            styles.modalInput,
            { color: colors.fg.primary, borderColor: colors.border.default, backgroundColor: colors.bg.subtle, borderRadius: radius.md }
          ]}
        />
        {editInvocations.map((ref,index)=><View key={invocationKey(ref)+":"+index} style={{flexDirection:"row",alignItems:"center",gap:8}}>
          <Text style={{color:colors.fg.primary,flex:1}}>{invocationLabel(ref)}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${invocationLabel(ref)}`} disabled={busyAction||!!pendingSend} onPress={()=>setEditInvocations(items=>items.filter((_,i)=>i!==index))} style={{padding:8}}>
            <X size={16} color={colors.fg.secondary}/>
          </Pressable>
        </View>)}
        <Pressable
          disabled={busyAction || !!pendingSend || (!editPromptText.trim()&&!editInvocations.length) || !actionMessage}
          onPress={() => {
            if (!actionMessage) return;
            const edited = editPromptText.trim();
            void handleFork(
              { kind: "beforeInput", messageId: actionMessage.messageId, revision: actionMessage.revision },
              { kind: "edit", text: edited },
              undefined,editInvocations
            );
          }}
          style={[styles.modalPrimaryBtn, { backgroundColor: colors.accent.solid, borderRadius: radius.pill }]}
        >
          <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 15 }}>{t("editAndRetry")}</Text>
        </Pressable>
      </BottomSheetModal>

      {/* Regenerate ambiguous candidate picker (HTTP 409 regenerate_ambiguous_input) */}
      <BottomSheetModal
        visible={Boolean(regenCandidates && regenCandidates.length > 0)}
        title={L("再生成する入力を選択", "Choose input to retry")}
        onClose={()=>{if(!operation.isBusy())setRegenCandidates(null);}}
      >
        <Text style={{ color: colors.fg.secondary, fontSize: 13 }}>
          {L(
            "この応答には複数の入力（Steer を含む）が紐付いています。再試行する入力を選んでください。",
            "Multiple inputs contributed to this turn. Pick the exact input to retry."
          )}
        </Text>
        {(regenCandidates ?? []).map((candidate) => (
          <Pressable
            key={`${candidate.messageId}:${candidate.revision}`}
            disabled={busyAction}
            onPress={() =>
              void handleFork(
                { kind: "beforeInput", messageId: candidate.messageId, revision: candidate.revision },
                { kind: "retry" }
              )
            }
            style={[styles.menuRow, { borderBottomColor: colors.border.subtle }]}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text numberOfLines={2} style={{ color: colors.fg.primary, fontSize: 14, fontWeight: "500" }}>
                {candidate.textPreview}
              </Text>
              <Text style={{ color: colors.fg.muted, fontSize: 12 }}>
                {formatMessageTime(candidate.createdAt)}
              </Text>
            </View>
          </Pressable>
        ))}
      </BottomSheetModal>

      {/* Rename Sheet */}
      <BottomSheetModal visible={renameModalOpen} title={t("rename")} onClose={() => setRenameModalOpen(false)}>
        <TextInput
          value={renameText}
          onChangeText={setRenameText}
          style={[
            styles.modalInput,
            { color: colors.fg.primary, borderColor: colors.border.default, backgroundColor: colors.bg.subtle, borderRadius: radius.md }
          ]}
        />
        <Pressable
          onPress={async () => {
            if (!apiClient || !snapshot) return;
            if(await threadActions.attributes({expectedRevision:snapshot.conversation.attrRevision,title:renameText.trim()||null},t("rename"))&&operation.isMounted())
              setRenameModalOpen(false);
          }}
          style={[styles.modalPrimaryBtn, { backgroundColor: colors.accent.solid, borderRadius: radius.pill }]}
        >
          <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 15 }}>{t("apply")}</Text>
        </Pressable>
      </BottomSheetModal>

      {/* Image / artifact viewer */}
      <Modal visible={Boolean(viewer)} animationType="fade" onRequestClose={() => setViewer(null)}>
        <View style={[styles.viewerRoot, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
          <View style={styles.viewerHeader}>
            <Text numberOfLines={1} style={{ color: "#FFFFFF", fontSize: 14, fontWeight: "600", flex: 1 }}>
              {viewer?.title ?? ""}
            </Text>
            <Pressable onPress={() => setViewer(null)} hitSlop={10} accessibilityLabel={t("close")}>
              <X size={22} color="#FFFFFF" />
            </Pressable>
          </View>
          {/* The viewer is black in every theme; unmounting on close restores the theme's style. */}
          {Platform.OS === "android" ? <StatusBar style="light" /> : null}
          {viewer?.uri ? (
            <ZoomableImage key={viewer.uri} uri={viewer.uri} label={viewer.title} />
          ) : (
            <ActivityIndicator style={{ flex: 1 }} color="#FFFFFF" />
          )}
        </View>
      </Modal>
    </KeyboardAvoidingScreen>
    </PageLinkContext.Provider>
    </ThreadLinkContext.Provider>
  );
}

const styles = StyleSheet.create({
  unreadDivider: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 },
  unreadRule: { flex: 1, height: StyleSheet.hairlineWidth, opacity: 0.6 },
  header: {
    height: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    gap: 8
  },
  headerIconBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center"
  },
  headerCenter: {
    flex: 1,
    minWidth: 0
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: "600"
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2
  },
  dirtyBadge: {
    position: "absolute",
    top: 9,
    right: 9,
    width: 9,
    height: 9,
    borderRadius: 5,
    borderWidth: 1.5
  },
  canvas: {
    flex: 1,
    overflow: "hidden"
  },
  goalStrip: {
    height: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  goalDot: {
    width: 8,
    height: 8,
    borderRadius: 4
  },
  goalSheetStatus: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  goalActions: {
    flexDirection: "row",
    gap: 10,
    marginTop: 6
  },
  goalBtn: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1
  },
  banner: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderBottomWidth: 1
  },
  timelineContent: {
    padding: 16,
    gap: 18,
    paddingBottom: 40
  },
  loadOlderBtn: {
    alignSelf: "center",
    paddingHorizontal: 14,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "transparent"
  },
  forkHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: 4
  },
  userTurnWrap: {
    alignItems: "flex-end",
    gap: 4
  },
  userBubbleRow:{flexDirection:"row",alignItems:"center",justifyContent:"flex-end",gap:6,width:"100%"},
  inputJumpControls:{alignSelf:"flex-start",alignItems:"center",justifyContent:"center"},
  inputJumpButton:{width:44,height:44,alignItems:"center",justifyContent:"center"},
  userBubble: {
    maxWidth: "82%",
    flexShrink:1,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 6
  },
  bubbleChipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6
  },
  attachmentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    minHeight: 26,
    borderWidth: 1
  },
  userMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 4
  },
  pendingSpinnerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    paddingHorizontal: 4
  },
  assistantTurnWrap: {
    gap: 6
  },
  assistantMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginTop: 2
  },
  uncertainBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: 1
  },
  jumpBanner: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center"
  },
  scrollFab: {
    position: "absolute",
    bottom: 14,
    right: 16,
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.12,
    shadowRadius: 6,
    elevation: 3
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 46,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  branchRow: {
    flexDirection: "row",
    alignItems: "center",
    padding: 12,
    borderWidth: 1
  },
  modalInput: {
    borderWidth: 1,
    padding: 12,
    minHeight: 80,
    fontSize: 14
  },
  modalPrimaryBtn: {
    minHeight: 46,
    alignItems: "center",
    justifyContent: "center"
  },
  viewerRoot: {
    flex: 1,
    backgroundColor: "#000000"
  },
  viewerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    minHeight: 48
  },
});
