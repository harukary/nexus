import {useEffect,useMemo,useRef,useState} from "react";
import {Alert,FlatList,Platform,type FlatListProps} from "react-native";
import type {ConversationSnapshot,TimelinePage,TimelineCursor} from "@nexus/client/types";
import {buildTimeline,containsMessage,containsBlockMessage,entryKey,createTimelineRefresher,timelineRefreshCursor,boundTimelineWindow,shareTimelinePage,TIMELINE_WINDOW_LIMIT,type TimelineEntry} from "@nexus/client/timeline";
import {retainFollowAfterHistory,isContentGrowthUnderFollow,bottomTimelineOffset,isLatestViewport,isLatestNavigationReached,historyPrefetchDirection,historyRequestLimit,extendVisibleHistory,historyCursor,historyFailed,historyDirections,historyAttemptKey,HISTORY_INITIAL_SIZE,resolveTimelineScrollMode,resolveMaintainVisibleContentPosition,resolveFollowScrollOffset,type HistoryCursors,type HistoryDirection,type TimelineMetrics} from "../../utils/timelineScroll";
import {useAuth} from "../../state/authStore";
import {useScreenActive} from "../../state/screenActivity";
import {useI18n} from "../../i18n/I18nProvider";
import type {ConversationTabMode} from "../../state/localStore";
import {timelineRetryDelayMs} from "../../utils/pollingPolicy";

async function openHistory(client:NonNullable<ReturnType<typeof useAuth>["apiClient"]>,conversationId:string,anchor:number|undefined,signal:AbortSignal){
  return client.getTimeline(conversationId,anchor===undefined?{limit:HISTORY_INITIAL_SIZE}:{around:anchor},signal);
}

/** Mounted history and native viewport have a separate lifetime from the
 * live snapshot. Never let background sync take ownership of scroll position.
 */
export function useThreadTimeline({conversationId,anchorMessageId,focus,activeTab,snapshot,markReadSeq,keyboardVisible=false}:{
  conversationId:string;anchorMessageId?:number;focus?:"interaction"|"latest";activeTab:ConversationTabMode;
  snapshot:ConversationSnapshot|undefined;markReadSeq:(serverId:string,id:string,seq:number)=>void;keyboardVisible?:boolean;
}){
  const {apiClient,activeProfile}=useAuth();
  const serverId=activeProfile?.serverId??"default";
  const screenActive=useScreenActive();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [atBottom, setAtBottom] = useState(false);
  const [timelineWindow,setTimelineWindow]=useState<TimelinePage|null>(null);
  const [ignoreOpeningAnchor,setIgnoreOpeningAnchor]=useState(false);
  const [revealedMessageId,setRevealedMessageId]=useState<number|undefined>(undefined);
  const timelineRefreshRequest=useRef<AbortController|null>(null);
  const [timelineRefreshError,setTimelineRefreshError]=useState(false);
  const [timelineRefreshTick,setTimelineRefreshTick]=useState(0);
  const [refreshTimeline]=useState(createTimelineRefresher);
  // Consecutive failed refreshes; only paces the automatic retry.
  const refreshFailures=useRef(0);
  const anchorWindow=timelineWindow?.hasMoreNewer??false;
  const [loadingHistory,setLoadingHistory]=useState<"older"|"newer"|null>(null);
  const loadingOlder=loadingHistory!==null;
  const historyRequest=useRef<AbortController|null>(null);
  const [failedCursors,setFailedCursors]=useState<HistoryCursors>({});
  const failedCursorsRef=useRef<HistoryCursors>({});
  const historyErrors={older:historyFailed(timelineWindow,failedCursors,"older"),newer:historyFailed(timelineWindow,failedCursors,"newer")};
  const userScrolling=useRef(false);
  const pendingScrollCorrection=useRef(false);
  const followAfterCorrection=useRef(false);
  const navigationEpoch=useRef(0);
  // A latest jump owns the native scroll until the committed range has been
  // measured at its actual end. Ordinary near-bottom follow is not this intent.
  const latestJumpOwner=useRef<number|null>(null);
  const [latestJumpEpoch,setLatestJumpEpoch]=useState<number|null>(null);
  function cancelLatestJump(){
    if(latestJumpOwner.current===null)return;
    latestJumpOwner.current=null;
    setLatestJumpEpoch(null);
  }
  const preferredDirection=useRef<HistoryDirection|null>(null);
  const nearEdge=useRef<HistoryDirection|null>(null);
  const skipCorrectionScroll=useRef(false);
  const warmup=useRef<HistoryDirection[]>([]);
  const deferredAttempt=useRef<Partial<Record<HistoryDirection,string>>>({});
  const [historyTick,setHistoryTick]=useState(0);
  const notifyHistory=()=>setHistoryTick(n=>n+1);
  // Publish through one owner so a resolved request and a subsequent event
  // cannot observe different logical windows before React commits the render.
  const windowRef=useRef<TimelinePage|null>(null);
  const publishWindow=(next:TimelinePage)=>{
    const page=shareTimelinePage(windowRef.current,next);
    windowRef.current=page;
    setTimelineWindow(page);
  };
  const timelineRef=useRef<TimelineEntry[]>([]);
  const [openingError,setOpeningError]=useState(false);
  const scrollRef = useRef<FlatList<TimelineEntry>>(null);
  const pendingAnchorRef = useRef<number|undefined>(undefined);
  // Only deliberate scrolling or sending from the bottom enables live follow.
  // Native initial layout callbacks must never move the opening input.
  const [followEnabled,setFollowEnabled]=useState(false);
  const followEnabledRef=useRef(false);
  const updateFollowEnabled=(value:boolean)=>{
    if(followEnabledRef.current===value)return;
    followEnabledRef.current=value;
    setFollowEnabled(value);
  };
  const [scrollTarget,setScrollTarget]=useState<number|undefined>(undefined);
  const [listLayoutReady,setListLayoutReady]=useState(false);
  const jumpAttempt=useRef<{index:number;failed:boolean}|null>(null);
  const visibleTimelineKeys=useRef(new Set<string>());
  const viewabilityConfig=useRef({viewAreaCoveragePercentThreshold:1}).current;
  const onViewableItemsChanged=useRef(({viewableItems}:{viewableItems:Array<{key:string}>})=>{
    const next=new Set(viewableItems.map(item=>item.key));
    const previous=visibleTimelineKeys.current;
    visibleTimelineKeys.current=next;
    if(next.size!==previous.size||[...next].some(key=>!previous.has(key)))setHistoryTick(n=>n+1);
  }).current;
  const scrollYRef=useRef(0);
  const navigationRequest=useRef<AbortController|null>(null);
  const [inputNavigating,setInputNavigating]=useState(false);
  const [inputEdges,setInputEdges]=useState<Record<string,boolean>>({});
  const [anchorUnavailable, setAnchorUnavailable] = useState(false);
  const atBottomRef = useRef(false);
  const observedBottomWindow=useRef<TimelinePage|null>(null);
  const timelineMetricsRef = useRef<TimelineMetrics>({ contentHeight: 0, viewportHeight: 0 });
  const measuredWindowRef=useRef<TimelinePage|null>(null);
  // Nothing counts as read before the first actual timeline layout.
  const [timelineSettled, setTimelineSettled] = useState(false);
  const timelineSettledRef = useRef(false);
  const followFrameRef=useRef<number|null>(null);
  const cancelFollowFrame=()=>{
    if(followFrameRef.current!==null){
      cancelAnimationFrame(followFrameRef.current);
      followFrameRef.current=null;
    }
  };
  useEffect(()=>()=>{cancelFollowFrame();navigationRequest.current?.abort();historyRequest.current?.abort();timelineRefreshRequest.current?.abort();},[]);
  useEffect(()=>{
    setLatestJumpEpoch(null);
    return()=>{cancelFollowFrame();historyRequest.current?.abort();navigationRequest.current?.abort();navigationEpoch.current++;latestJumpOwner.current=null;followAfterCorrection.current=false;};
  },[apiClient,conversationId,screenActive,activeTab]);

  // Read marker only advances while the user is actually looking at the latest chat content.
  useEffect(() => {
    if (!snapshot || !timelineWindow || !screenActive || activeTab !== "chat" || !atBottom || !timelineSettled || anchorWindow) return;
    if(!atBottomRef.current||observedBottomWindow.current!==timelineWindow||windowRef.current!==timelineWindow||pendingAnchorRef.current!==undefined||latestJumpOwner.current!==null||pendingScrollCorrection.current||timelineWindow.latestSeq<snapshot.latestSeq)return;
    markReadSeq(serverId, conversationId, snapshot.latestSeq);
  }, [activeTab, atBottom, conversationId, markReadSeq, serverId, snapshot, timelineWindow,timelineSettled,anchorWindow,screenActive,historyTick,latestJumpEpoch]);

  const settleTimeline = () => {
    if (timelineSettledRef.current) return;
    timelineSettledRef.current = true;
    setTimelineSettled(true);
  };

  function observeBottom(metrics:TimelineMetrics,y:number){
    // Native events from the previous render cannot confirm a new range.
    if(timelineWindow!==windowRef.current||latestJumpOwner.current!==null)return;
    const near=isLatestViewport(timelineWindow,metrics,y);
    const observed=near?timelineWindow:null;
    const newlyObserved=observed!==observedBottomWindow.current;
    observedBottomWindow.current=observed;
    atBottomRef.current=near;
    setAtBottom(near);
    if(near&&newlyObserved)notifyHistory();
  }

  // Coalesced single-owner layout/content-size follow. Avoids overlapping animated
  // scrolls fighting Android Fabric layout commits and always clamps out-of-bounds
  // scrollY after viewport growth (e.g. keyboard dismissal).
  const followTimeline = () => {
    const metrics = timelineMetricsRef.current;
    if(!timelineWindow||pendingAnchorRef.current!==undefined||metrics.contentHeight<=0||metrics.viewportHeight<=0)return;
    settleTimeline();
    if(latestJumpOwner.current!==null)return;
    if(pendingScrollCorrection.current){
      // A fully visible short range has no scroll offset to correct.
      if(metrics.contentHeight<=metrics.viewportHeight)observeBottom(metrics,scrollYRef.current);
      return;
    }
    const target=resolveFollowScrollOffset({
      metrics,
      currentY:scrollYRef.current,
      hasMoreNewer:anchorWindow,
      followEnabled:followEnabledRef.current,
      atBottom:atBottomRef.current,
      userScrolling:userScrolling.current,
      blocked:Boolean(historyRequest.current||pendingScrollCorrection.current)
    });
    if(target===null){
      observeBottom(metrics,scrollYRef.current);
      return;
    }
    const epoch=navigationEpoch.current,basis=timelineWindow;
    cancelFollowFrame();
    followFrameRef.current=requestAnimationFrame(()=>{
      followFrameRef.current=null;
      if(navigationEpoch.current!==epoch||windowRef.current!==basis||userScrolling.current||historyRequest.current||pendingScrollCorrection.current||pendingAnchorRef.current!==undefined||latestJumpOwner.current!==null)return;
      const nextTarget=resolveFollowScrollOffset({
        metrics:timelineMetricsRef.current,
        currentY:scrollYRef.current,
        hasMoreNewer:Boolean(basis.hasMoreNewer),
        followEnabled:followEnabledRef.current,
        atBottom:atBottomRef.current,
        userScrolling:userScrolling.current,
        blocked:false
      });
      if(nextTarget===null){observeBottom(timelineMetricsRef.current,scrollYRef.current);return;}
      scrollRef.current?.scrollToOffset({offset:nextTarget,animated:false});
    });
  };

  const timeline=useMemo(()=>buildTimeline(timelineWindow?.blocks??[]),[timelineWindow?.blocks]);
  timelineRef.current=timeline;
  const inputIds=useMemo(()=>timeline.flatMap(entry=>entry.kind==="user"?[entry.firstId]:[]),[timeline]);
  const canLoadOlder=Boolean(timelineWindow?.hasMoreOlder&&timelineWindow.blocks.length);
  const canLoadNewer=Boolean(timelineWindow?.hasMoreNewer&&timelineWindow.blocks.length);
  useEffect(()=>{
    if(anchorWindow){
      updateFollowEnabled(false);
      atBottomRef.current=false;
      setAtBottom(false);
    }
  },[anchorWindow]);

  // Refresh compact summaries over the mounted input range. A request started
  // before navigation cannot overwrite a newly selected or extended range.
  useEffect(()=>{
    if(!apiClient||!screenActive||!timelineWindow||!snapshot||timelineRefreshError||
      timelineWindow.latestSeq>=snapshot.latestSeq||timelineRefreshRequest.current||pendingAnchorRef.current!==undefined||latestJumpOwner.current!==null||pendingScrollCorrection.current||
      historyRequest.current||navigationRequest.current||loadingHistory||inputNavigating)return;
    const basis=timelineWindow;
    const controller=new AbortController();
    timelineRefreshRequest.current=controller;
    let refreshed=false;
    const following=!basis.hasMoreNewer&&followEnabledRef.current&&atBottomRef.current;
    const range=timelineRefreshCursor(basis);
    const cursor:TimelineCursor=basis.blocks.length<TIMELINE_WINDOW_LIMIT?range:
      following?{limit:TIMELINE_WINDOW_LIMIT}:{...range,through:basis.blocks.at(-1)!.id};
    void refreshTimeline(apiClient,conversationId,cursor,basis,controller.signal)
      .then(({page,remember})=>{
        if(controller.signal.aborted)return;
        refreshed=true;
        refreshFailures.current=0;
        // If a latest-range fetch was requested while following and the user
        // scrolled away meanwhile, preserve their mounted range and refetch it.
        if(cursor.limit===TIMELINE_WINDOW_LIMIT&&(!followEnabledRef.current||!atBottomRef.current))return;
        if(windowRef.current===basis&&page.latestSeq>=basis.latestSeq){
          publishWindow(boundTimelineWindow(page,following&&followEnabledRef.current&&atBottomRef.current?"newer":"older"));
          remember(windowRef.current!);
        }
        setTimelineRefreshError(false);
      }).catch(()=>{
        if(controller.signal.aborted)return;
        refreshFailures.current++;
        setTimelineRefreshError(true);
      }).finally(()=>{
        if(timelineRefreshRequest.current===controller)timelineRefreshRequest.current=null;
        if(refreshed&&!controller.signal.aborted)setTimelineRefreshTick(value=>value+1);
      });
  },[apiClient,conversationId,screenActive,snapshot?.latestSeq,timelineWindow,loadingHistory,inputNavigating,timelineRefreshTick,scrollTarget,historyTick,timelineRefreshError,latestJumpEpoch]);
  useEffect(()=>()=>{timelineRefreshRequest.current?.abort();timelineRefreshRequest.current=null;},[apiClient,conversationId,screenActive]);
  // A failure blocks refresh only until the next backoff, so a passing outage
  // cannot freeze a streaming reply. Returning to the screen retries at once.
  useEffect(()=>{
    refreshFailures.current=0;
    setTimelineRefreshError(false);
  },[apiClient,conversationId,screenActive]);
  useEffect(()=>{
    if(!timelineRefreshError||!screenActive)return;
    const timer=setTimeout(()=>setTimelineRefreshError(false),timelineRetryDelayMs(refreshFailures.current));
    return()=>clearTimeout(timer);
  },[timelineRefreshError,screenActive]);

  function resetHistoryNavigation(preload=false){
    cancelFollowFrame();
    preferredDirection.current=null;
    nearEdge.current=null;
    skipCorrectionScroll.current=false;
    warmup.current=preload?["older","newer"]:[];
    deferredAttempt.current={};
    failedCursorsRef.current={};
    setFailedCursors({});
    timelineRefreshRequest.current?.abort();
    timelineRefreshRequest.current=null;
    refreshFailures.current=0;
    setTimelineRefreshError(false);
    observedBottomWindow.current=null;
    pendingScrollCorrection.current=false;
    followAfterCorrection.current=false;
  }

  function requestMessageJump(id:number){
    cancelFollowFrame();
    cancelLatestJump();
    navigationEpoch.current++;
    followAfterCorrection.current=false;
    updateFollowEnabled(false);
    pendingAnchorRef.current=id;
    observedBottomWindow.current=null;
    atBottomRef.current=false;
    setAtBottom(false);
    setRevealedMessageId(id);
    setScrollTarget(id);
  }

  function cancelMessageJump(){
    cancelFollowFrame();
    cancelLatestJump();
    navigationEpoch.current++;
    followAfterCorrection.current=false;
    navigationRequest.current?.abort();
    navigationRequest.current=null;
    setInputNavigating(false);
    pendingAnchorRef.current=undefined;
    setScrollTarget(undefined);
    settleTimeline();
  }

  function cancelHistoryPrefetch(){
    const request=historyRequest.current;
    if(!request)return;
    // Detach the old owner before aborting. Its late completion must not
    // merge a page or clear a newer request's loading state.
    historyRequest.current=null;
    request.abort();
    setLoadingHistory(null);
  }

  async function returnToLatest(){
    if(!apiClient||!windowRef.current)return;
    cancelHistoryPrefetch();
    cancelMessageJump();
    resetHistoryNavigation();
    const epoch=navigationEpoch.current;
    if(windowRef.current.hasMoreNewer){
      const controller=new AbortController();
      navigationRequest.current=controller;
      setInputNavigating(true);
      try{
        const page=await openHistory(apiClient,conversationId,undefined,controller.signal);
        if(controller.signal.aborted||navigationEpoch.current!==epoch)return;
        publishWindow(page);
        setRevealedMessageId(undefined);
      }catch(error){
        if(!controller.signal.aborted)Alert.alert(L("最新の履歴を開けませんでした","Could not open latest history"),error instanceof Error?error.message:String(error));
        return;
      }finally{
        if(navigationRequest.current===controller){navigationRequest.current=null;setInputNavigating(false);}
      }
    }
    if(navigationEpoch.current!==epoch)return;
    updateFollowEnabled(true);
    atBottomRef.current=false;
    setAtBottom(false);
    latestJumpOwner.current=epoch;
    setLatestJumpEpoch(epoch);
  }

  // FlatList can initially estimate the last row and then grow as rows are
  // measured. Keep explicit ownership across those layouts and verify the
  // actual end twice, rather than trusting one scrollToEnd call.
  useEffect(()=>{
    if(latestJumpEpoch===null||!timelineWindow||timelineWindow.hasMoreNewer||!listLayoutReady||!screenActive||activeTab!=="chat")return;
    const epoch=latestJumpEpoch,basis=timelineWindow;
    const last=timeline.at(-1),lastKey=last?entryKey(last):undefined;
    let retry:ReturnType<typeof setTimeout>|undefined,attempts=0,stableGeometry:string|undefined;
    let cancelled=false;
    const owns=()=>!cancelled&&latestJumpOwner.current===epoch&&navigationEpoch.current===epoch&&windowRef.current===basis;
    const finish=(reached:boolean)=>{
      if(!owns())return;
      cancelLatestJump();
      if(reached)observeBottom(timelineMetricsRef.current,scrollYRef.current);
      else updateFollowEnabled(false);
      notifyHistory();
    };
    const attempt=()=>{
      if(!owns())return;
      // scrollToEnd brings distant rows into range but stops before the content
      // container's bottom padding; finish on the measured physical end.
      if(attempts===0)scrollRef.current?.scrollToEnd({animated:false});
      else scrollRef.current?.scrollToOffset({offset:bottomTimelineOffset(timelineMetricsRef.current),animated:false});
      retry=setTimeout(()=>{
        if(!owns())return;
        const metrics=timelineMetricsRef.current;
        const atEnd=scrollRef.current!==null&&measuredWindowRef.current===basis&&isLatestNavigationReached(basis,metrics,scrollYRef.current);
        const geometry=atEnd?JSON.stringify([metrics.contentHeight,metrics.viewportHeight]):undefined;
        const stable=geometry!==undefined&&stableGeometry===geometry;
        const lastVisible=lastKey===undefined||visibleTimelineKeys.current.has(lastKey);
        if(stable&&lastVisible){finish(true);return;}
        stableGeometry=geometry;
        // A long interaction/footer can fill the entire viewport and hide
        // the last row. Repeated stable physical-end observations suffice
        // after the bounded retry, without pretending the row was visible.
        if(++attempts>=12){finish(stable);return;}
        attempt();
      },100);
    };
    const frame=requestAnimationFrame(attempt);
    return()=>{cancelled=true;cancelAnimationFrame(frame);if(retry)clearTimeout(retry);};
  },[latestJumpEpoch,timelineWindow,timeline,listLayoutReady,screenActive,activeTab]);

  // Activity is an explicit jump. Ordinary Thread opens still start at the input.
  // An interaction lives in the footer, not at an invented message/sequence ID.
  const openInteraction=useRef(focus==="interaction"&&anchorMessageId===undefined);
  useEffect(()=>{
    if(!openInteraction.current||!snapshot||!listLayoutReady||!screenActive||activeTab!=="chat"||!timelineWindow)return;
    openInteraction.current=false;
    void returnToLatest();
  },[snapshot,listLayoutReady,screenActive,activeTab,timelineWindow]);

  // Keep the request bound to message identity, not the virtual list's shifting index.
  const targetIndex=scrollTarget===undefined?-1:timeline.findIndex(entry=>containsMessage(entry,scrollTarget));
  const targetKey=targetIndex<0?undefined:entryKey(timeline[targetIndex]!);
  useEffect(()=>{
    if(scrollTarget===undefined||!listLayoutReady||activeTab!=="chat"||!screenActive)return;
    if(targetIndex<0||!targetKey){
      pendingAnchorRef.current=undefined;
      setScrollTarget(undefined);
      settleTimeline();
      warmup.current=[];
      setAnchorUnavailable(true);
      return;
    }
    let retry:ReturnType<typeof setTimeout>|undefined;
    let cancelled=false;
    let attempts=0;
    const finish=(visible:boolean)=>{
      pendingAnchorRef.current=undefined;
      setScrollTarget(undefined);
      settleTimeline();
      if(visible){
        observeBottom(timelineMetricsRef.current,scrollYRef.current);
      }else{
        warmup.current=[];
        setAnchorUnavailable(true);
      }
      notifyHistory();
    };
    const attempt=()=>{
      if(cancelled||pendingAnchorRef.current!==scrollTarget||!scrollRef.current)return;
      const result={index:targetIndex,failed:false};
      jumpAttempt.current=result;
      scrollRef.current.scrollToIndex({index:targetIndex,viewPosition:0,animated:false});
      jumpAttempt.current=null;
      // Native measurement/scroll events arrive asynchronously. Do not treat
      // a successful scrollToIndex call as proof that the target was visible.
      retry=setTimeout(()=>{
        if(cancelled||pendingAnchorRef.current!==scrollTarget)return;
        if(!result.failed&&visibleTimelineKeys.current.has(targetKey)){finish(true);return;}
        if(++attempts>=12){finish(false);return;}
        attempt();
      },100);
    };
    const frame=requestAnimationFrame(attempt);
    return()=>{cancelled=true;cancelAnimationFrame(frame);if(retry)clearTimeout(retry);};
  },[scrollTarget,targetIndex,targetKey,listLayoutReady,activeTab,screenActive,anchorWindow]);

  async function showMessage(id:number,signal:AbortSignal){
    const current=windowRef.current;
    if(!current||!containsBlockMessage(current,id)){
      const page=await openHistory(apiClient!,conversationId,id,signal);
      if(signal.aborted)return;
      resetHistoryNavigation(true);
      publishWindow(page);
    }else resetHistoryNavigation();
    if(!signal.aborted){
      setAnchorUnavailable(false);
      requestMessageJump(id);
    }
  }

  // Mount the list once the complete opening input block is available.
  useEffect(()=>{
    if(!apiClient||timelineWindow!==null||!screenActive||activeTab!=="chat"||openingError)return;
    const controller=new AbortController();
    navigationRequest.current=controller;
    const anchor=ignoreOpeningAnchor?undefined:anchorMessageId;
    void (async()=>{
      try{
        const page=await openHistory(apiClient,conversationId,anchor,controller.signal);
        if(controller.signal.aborted)return;
        resetHistoryNavigation(anchor!==undefined);
        publishWindow(page);
        if(anchor!==undefined)requestMessageJump(anchor);
        else if(focus==="latest"){
          const last=buildTimeline(page.blocks).at(-1);
          if(last)requestMessageJump(last.firstId);
        }else if(page.blocks.length>1){
          requestMessageJump(page.blocks.at(-1)!.id);
        }
      }catch{
        if(!controller.signal.aborted)setOpeningError(true);
      }finally{
        if(navigationRequest.current===controller)navigationRequest.current=null;
      }
    })();
    return()=>controller.abort();
  },[apiClient,conversationId,anchorMessageId,focus,ignoreOpeningAnchor,timelineWindow===null,screenActive,activeTab,openingError]);

  const edgeKey=(id:number,direction:"previous"|"next")=>id+":"+direction;
  function canJumpInput(id:number,direction:"previous"|"next"){
    const index=inputIds.indexOf(id);
    if(direction==="previous"&&index>0)return true;
    if(direction==="next"&&index>=0&&index<inputIds.length-1)return true;
    if(direction==="previous"&&!canLoadOlder)return false;
    if(direction==="next")return canLoadNewer;
    return !inputEdges[edgeKey(id,direction)];
  }
  async function jumpInput(id:number,direction:"previous"|"next"){
    if(!apiClient||navigationRequest.current||pendingAnchorRef.current!==undefined)return;
    cancelHistoryPrefetch();
    cancelLatestJump();
    navigationEpoch.current++;
    followAfterCorrection.current=false;
    timelineRefreshRequest.current?.abort();
    timelineRefreshRequest.current=null;
    const controller=new AbortController();
    navigationRequest.current=controller;
    setInputNavigating(true);
    try{
      const index=inputIds.indexOf(id);
      const cached=inputIds[index+(direction==="previous"?-1:1)];
      const target=cached??(await apiClient.getInputTarget(conversationId,direction==="previous"?{before:id}:{after:id},controller.signal)).messageId;
      if(controller.signal.aborted)return;
      if(target===null){
        setInputEdges(previous=>({...previous,[edgeKey(id,direction)]:true}));
      }else await showMessage(target,controller.signal);
    }catch(error){
      if(!controller.signal.aborted)Alert.alert(L("入力を表示できませんでした","Could not open input"),error instanceof Error?error.message:String(error));
    }finally{
      if(navigationRequest.current===controller){
        navigationRequest.current=null;
        setInputNavigating(false);
      }
    }
  }

  const visibleIds=()=>timelineRef.current.filter(entry=>visibleTimelineKeys.current.has(entryKey(entry))).map(entry=>entry.firstId);
  const setHistoryFailure=(direction:HistoryDirection,cursor:number|undefined)=>{
    failedCursorsRef.current={...failedCursorsRef.current,[direction]:cursor};
    setFailedCursors(failedCursorsRef.current);
  };
  // Return whether a request was started so the scheduler can try the other edge.
  const loadHistory=(direction:HistoryDirection,retry=false):boolean=>{
    const basis=windowRef.current;
    if(!apiClient||!screenActive||activeTab!=="chat"||!basis||historyRequest.current||navigationRequest.current||pendingAnchorRef.current!==undefined||latestJumpOwner.current!==null||pendingScrollCorrection.current||
      (!retry&&historyFailed(basis,failedCursorsRef.current,direction)))return false;
    const cursor=historyCursor(basis,direction);
    if(cursor===undefined)return false;
    const visible=visibleIds();
    if(!visible.length)return false;
    const limit=historyRequestLimit(basis,direction,visible);
    if(!limit)return false;
    const attempt=historyAttemptKey(direction,cursor,limit,visible);
    if(!retry&&deferredAttempt.current[direction]===attempt)return false;
    // Do not let an overlapping live refresh replace this range.
    timelineRefreshRequest.current?.abort();
    timelineRefreshRequest.current=null;
    const controller=new AbortController();
    historyRequest.current=controller;
    setLoadingHistory(direction);
    setHistoryFailure(direction,undefined);
    void (async()=>{
      try{
        const res=await apiClient.getTimeline(conversationId,{limit,
          ...(direction==="older"?{before:cursor}:{after:cursor})},controller.signal);
        if(controller.signal.aborted||historyRequest.current!==controller)return;
        const current=windowRef.current;
        if(!current||historyCursor(current,direction)!==cursor)return;
        const visibleNow=visibleIds();
        const merged=visibleNow.length?extendVisibleHistory(current,res,direction,visibleNow):null;
        if(!merged){
          // Remember the rejected request, not the newly observed viewport.
          // A smaller safe page for the new viewport may already be possible.
          deferredAttempt.current[direction]=attempt;
          return;
        }
        if(historyCursor(merged,direction)===cursor){
          // A malformed or non-progressing response must not spin forever.
          setHistoryFailure(direction,cursor);
          return;
        }
        warmup.current=warmup.current.filter(edge=>edge!==direction);
        delete deferredAttempt.current[direction];
        // Invalidate geometry, not the reader's explicit follow intent.
        // Decide from the latest viewport, not the request's initial position.
        followAfterCorrection.current=retainFollowAfterHistory(followEnabledRef.current,atBottomRef.current,merged);
        observedBottomWindow.current=null;
        atBottomRef.current=false;
        setAtBottom(false);
        cancelFollowFrame();
        pendingScrollCorrection.current=true;
        skipCorrectionScroll.current=true;
        publishWindow(merged);
      }catch{
        if(!controller.signal.aborted)setHistoryFailure(direction,cursor);
      }finally{
        if(historyRequest.current===controller){
          historyRequest.current=null;
          setLoadingHistory(null);
          notifyHistory();
        }
      }
    })();
    return true;
  };

  // Release the layout gate after React commits the new range. Native scroll and
  // viewability callbacks also wake this scheduler; no extra user gesture needed.
  useEffect(()=>{
    if(!pendingScrollCorrection.current)return;
    const epoch=navigationEpoch.current,basis=timelineWindow;
    const frame=requestAnimationFrame(()=>{
      if(windowRef.current!==basis||!pendingScrollCorrection.current)return;
      pendingScrollCorrection.current=false;
      const follow=followAfterCorrection.current;
      followAfterCorrection.current=false;
      if(follow&&navigationEpoch.current===epoch&&followEnabledRef.current&&!userScrolling.current&&!basis?.hasMoreNewer&&pendingAnchorRef.current===undefined&&latestJumpOwner.current===null)
        scrollRef.current?.scrollToEnd({animated:false});
      notifyHistory();
    });
    return()=>cancelAnimationFrame(frame);
  },[timelineWindow]);

  useEffect(()=>{
    if(!timelineSettled||!screenActive||activeTab!=="chat"||scrollTarget!==undefined||inputNavigating||latestJumpOwner.current!==null||loadingHistory||pendingScrollCorrection.current)return;
    for(const direction of historyDirections(timelineMetricsRef.current,scrollYRef.current,preferredDirection.current,warmup.current)){
      if(loadHistory(direction))break;
    }
  },[timelineWindow,timelineSettled,screenActive,activeTab,scrollTarget,inputNavigating,loadingHistory,historyTick,latestJumpEpoch]);

  const onScrollToIndexFailed:NonNullable<FlatListProps<TimelineEntry>["onScrollToIndexFailed"]>=({ index, averageItemLength }) => {
    if(jumpAttempt.current?.index!==index)return;
    jumpAttempt.current.failed=true;
    scrollRef.current?.scrollToOffset({offset:Math.max(0,index*Math.max(averageItemLength,1)),animated:false});
  };
  const onScroll:NonNullable<FlatListProps<TimelineEntry>["onScroll"]>=(event) => {
    // A callback retained by an old render cannot supply geometry for a new range.
    if(timelineWindow!==windowRef.current)return;
    const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
    const metrics = { contentHeight: contentSize.height, viewportHeight: layoutMeasurement.height };
    timelineMetricsRef.current=metrics;
    measuredWindowRef.current=timelineWindow;
    const previousY=scrollYRef.current;
    scrollYRef.current=contentOffset.y;
    if(pendingAnchorRef.current!==undefined||latestJumpOwner.current!==null)return;
    const correcting=pendingScrollCorrection.current||skipCorrectionScroll.current;
    skipCorrectionScroll.current=false;
    // Observe the reader even while a request is in flight. An anchor correction
    // is not a new gesture and may not re-enable live follow.
    settleTimeline();
    // The event of our own follow scroll can arrive after the reply grew again.
    if(!correcting&&isContentGrowthUnderFollow({metrics,previousY,offsetY:contentOffset.y,hasMoreNewer:anchorWindow,
      followEnabled:followEnabledRef.current,atBottom:atBottomRef.current,userScrolling:userScrolling.current})){
      followTimeline();
      return;
    }
    observeBottom(metrics,contentOffset.y);
    if(correcting){if(userScrolling.current&&contentOffset.y!==previousY)followAfterCorrection.current=false;notifyHistory();return;}
    if(userScrolling.current){
      const delta=contentOffset.y-previousY;
      if(delta!==0){
        preferredDirection.current=delta<0?"older":"newer";
        updateFollowEnabled(true);
        const edge=historyPrefetchDirection(metrics,contentOffset.y,previousY);
        if(edge!==nearEdge.current){nearEdge.current=edge;if(edge)notifyHistory();}
      }
    }
  };
  const onScrollBeginDrag:NonNullable<FlatListProps<TimelineEntry>["onScrollBeginDrag"]>=()=>{
    cancelFollowFrame();
    const wasJumping=pendingAnchorRef.current!==undefined||latestJumpOwner.current!==null;
    openInteraction.current=false;cancelMessageJump();updateFollowEnabled(true);userScrolling.current=true;
    nearEdge.current=null;
    skipCorrectionScroll.current=false;
    if(!wasJumping&&timelineSettledRef.current){
      const metrics=timelineMetricsRef.current;
      if(scrollYRef.current<=1&&canLoadOlder)preferredDirection.current="older";
      else if(bottomTimelineOffset(metrics)-scrollYRef.current<=1&&canLoadNewer)preferredDirection.current="newer";
      notifyHistory();
    }
  };
  const onScrollEndDrag=()=>{userScrolling.current=false;};
  const onMomentumScrollBegin=()=>{userScrolling.current=true;};
  const onMomentumScrollEnd=()=>{userScrolling.current=false;notifyHistory();};
  const onLayout:NonNullable<FlatListProps<TimelineEntry>["onLayout"]>=(event) => {
    if(timelineWindow!==windowRef.current)return;
    timelineMetricsRef.current.viewportHeight = event.nativeEvent.layout.height;
    if(event.nativeEvent.layout.height>0)setListLayoutReady(true);
    followTimeline();
    notifyHistory();
  };
  const onContentSizeChange:NonNullable<FlatListProps<TimelineEntry>["onContentSizeChange"]>=(_width, height) => {
    if(timelineWindow!==windowRef.current)return;
    timelineMetricsRef.current.contentHeight = height;
    measuredWindowRef.current=timelineWindow;
    followTimeline();
    notifyHistory();
  };

  function followAfterSend(){
    if(anchorWindow)return;
    cancelHistoryPrefetch();
    cancelMessageJump();
    if(atBottomRef.current){
      updateFollowEnabled(true);
      followTimeline();
    }
  }
  const scrollMode=resolveTimelineScrollMode({
    hasScrollTarget:scrollTarget!==undefined,
    latestJumping:latestJumpEpoch!==null,
    anchorWindow,
    followEnabled,
    atBottom
  });
  const maintainVisibleContentPosition=resolveMaintainVisibleContentPosition({
    platform:Platform.OS,
    mode:scrollMode,
    timelineLength:timeline.length,
    hasMoreOlder:canLoadOlder,
    keyboardVisible
  });
  return {timelineWindow,timeline,atBottom,anchorWindow,loadingHistory,loadingOlder,openingError,setOpeningError,
    setIgnoreOpeningAnchor,anchorUnavailable,setAnchorUnavailable,canLoadOlder,canLoadNewer,revealedMessageId,
    scrollRef,scrollTarget,latestJumping:latestJumpEpoch!==null,scrollMode,maintainVisibleContentPosition,viewabilityConfig,onViewableItemsChanged,inputNavigating,canJumpInput,jumpInput,
    timelineRefreshError,setTimelineRefreshError,setTimelineRefreshTick,returnToLatest,loadHistory,historyErrors,
    onScrollToIndexFailed,onScroll,onScrollBeginDrag,onScrollEndDrag,onMomentumScrollBegin,onMomentumScrollEnd,onLayout,onContentSizeChange,followAfterSend};
}
