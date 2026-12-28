import {unreadBadge} from "@nexus/client/cloudNotifications";
import { watchAppearance } from "./appearance";
import { FileTab } from "./FileTab";
import type { FileRef } from "@nexus/client/types";
import { closeThreadFileTabs, type FileTabScope } from "./workspaceLayout";
import { MAX_INSPECTOR_WIDTH } from "./PaneResize";
import {useEffect,useRef,useState,type PointerEvent as ReactPointerEvent} from "react";
import {useQueries,useQuery,useQueryClient} from "@tanstack/react-query";
import type {ConversationInput,ConversationSnapshot,ForkResponse,ProjectSummary} from "@nexus/client/types";
import {BotsView,useBotNeedsYou} from "./BotsView";
import {botsEnabled} from "./botsEnabled";
import {AnalyticsView} from "./AnalyticsView";
import {Activity,Archive,Bell,Bot,CalendarClock,CircleAlert,ListFilter,MessageSquare,PanelRight,Plus,Search,Settings,X,ChartColumn} from "lucide-react";
import {unwrap,type HostStatus,type ThreadLocation} from "../shared/bridge";
import {ThreadView} from "./ThreadView";
import {Inspector} from "./Inspector";
import {threadKey} from "./useThreadSync";
import {PaneResize,readPanePreferences} from "./PaneResize";
import {SettingsView,AutomationView,type SettingsSection,type Theme} from "./Home";
import {ActivityView,type ActivityVisit} from "./ActivityView";
import {SidebarUsage} from "./SidebarUsage";
import {DraftThreads,HostSection,activityKey,hostKey,sameHost,threadLocation,type HostKey,type ProjectLocation,type TabPlacement} from "./Navigation";
import {advanceReadMarkers,readKey,type ReadMarkers} from "./readMarkers";
import {PaneTabBar} from "./PaneTabs";
import {CommandPalette} from "./CommandPalette";
import {InboxPanel} from "./Inbox";
import {commandForKey,shortcutLabel,type CommandId} from "../shared/commands";
import {ProjectView} from "./ProjectView";
import {NewThreadPicker} from "./NewThreadPicker";
import {emptyInput,hasInput} from "./ComposerInput";
import {Modal} from "./Modal";
import type {ThreadRowAction} from "./ThreadSettings";
import {
  MAX_AUTO_OPEN_TABS,
  activePane as getActivePane,
  activeTabOf,
  allTabs,
  closeTabInLayout,
  closeTabsByHost,
  closeTabsMatchingTarget,
  computeShellWidths,
  consumeTabJump,
  consumeTabRowAction,
  emptyLayout,
  findAutoOpenCandidates,
  focusPaneInLayout,
  moveTab,
  moveTabToOtherPane,
  openTabInLayout,
  sanitizeSavedLayout,
  selectTabInLayout,
  serializeLayout,
  tabTargetKey,
  type ThreadJump,
  type AutoOpenBaseline,
  type AutoOpenMode,
  type OverlayModal,
  type PaneId,
  type TabTarget,
  type WorkspaceLayout,
  type WorkspacePane,
  type WorkspaceTab,
} from "./workspaceLayout";

const getHosts=()=>window.nexus.listHosts().then(unwrap);
function pref<T>(key:string,fallback:T):T{try{return JSON.parse(localStorage.getItem("nexus.desktop."+key)??"null")??fallback;}catch{return fallback;}}
function writePref(key:string,value:unknown){try{localStorage.setItem("nexus.desktop."+key,JSON.stringify(value));return true;}catch{return false;}}
function initialLayout():WorkspaceLayout{
 const savedLayout=pref<unknown>("layout",null);
 if(savedLayout)return sanitizeSavedLayout(savedLayout);
 const savedView=pref<Partial<{kind:string;serverId:string;deviceId:string;threadId:string;projectId:string}>>("view",{});
 if(typeof savedView.serverId==="string"&&typeof savedView.deviceId==="string"){
   if(savedView.kind==="thread"&&typeof savedView.threadId==="string"){
     return openTabInLayout(emptyLayout(),{kind:"thread",serverId:savedView.serverId,deviceId:savedView.deviceId,threadId:savedView.threadId},"active");
   }
   if(savedView.kind==="project"&&typeof savedView.projectId==="string"){
     return openTabInLayout(emptyLayout(),{kind:"project",serverId:savedView.serverId,deviceId:savedView.deviceId,projectId:savedView.projectId},"active");
   }
 }
 return emptyLayout();
}
function initialAutoOpenMode():AutoOpenMode{
 const m=pref<string>("auto-open-children","background-tab");
 return m==="off"||m==="split"||m==="background-tab"?m:"background-tab";
}

const keptDraft=(value:ConversationInput)=>hasInput(value)||!!value.artifactIds.length;
function savedDrafts():Record<string,ConversationInput>{
 const stored=pref<Record<string,Partial<ConversationInput>>>("drafts",{});
 return Object.fromEntries(Object.entries(stored).filter(([,value])=>typeof value?.text==="string")
   .map(([key,value])=>[key,{...emptyInput(),...value}]));
}

export function App(){
 const qc=useQueryClient();
 const hosts=useQuery({queryKey:["hosts"],queryFn:getHosts,refetchInterval:15000});
 const [layout,setLayout]=useState<WorkspaceLayout>(initialLayout);
 const [modal,setModal]=useState<OverlayModal>(null);
 const [notifications,setNotifications]=useState(()=>pref<boolean>("notifications",false)===true);
 const [theme,setTheme]=useState<Theme>(()=>{const t=pref<Theme>("theme","system");return t==="dark"||t==="light"?t:"system";});
 const [autoOpenMode,setAutoOpenMode]=useState<AutoOpenMode>(initialAutoOpenMode);
 const [reads,setReads]=useState<ReadMarkers>(()=>pref("read-markers",{}));
 const [inspector,setInspector]=useState(false);
 const [changesRequest,setChangesRequest]=useState<{key:string}|null>(null);
 const [sidebar,setSidebar]=useState(true);
 const [preferredWidths,setPreferredWidths]=useState(readPanePreferences);
 const [viewport,setViewport]=useState(window.innerWidth);
 const [notificationTitles,setNotificationTitles]=useState(()=>pref<boolean>("notification-titles",false)===true);
 const [palette,setPalette]=useState(false),[inbox,setInbox]=useState(false);
 // Focused targets in visit order, for Back and Forward.
 const history=useRef<{items:TabTarget[];at:number}>({items:[],at:-1});
 const [picker,setPicker]=useState<{host?:HostStatus;projectId?:string}|null>(null);
 const [query,setQuery]=useState(""),[search,setSearch]=useState(""),[archived,setArchived]=useState(false);
 const [withThreads,setWithThreads]=useState(()=>pref<boolean>("with-threads",false)===true);
 const activityVisit=useRef<ActivityVisit|undefined>(undefined);
 const [drafts,setDrafts]=useState<Record<string,ConversationInput>>(savedDrafts);
 const [artifactNames,setArtifactNames]=useState<Record<string,Record<string,string>>>(()=>pref("draft-artifact-names",{}));
 // Unsent input survives closing the app, as on Mobile.
 useEffect(()=>{writePref("drafts",Object.fromEntries(Object.entries(drafts).filter(([,value])=>keptDraft(value))));},[drafts]);
 useEffect(()=>{writePref("draft-artifact-names",artifactNames);},[artifactNames]);
 const [notices,setNotices]=useState<Record<string,string>>({});
 const dismissedAutoOpen=useRef<Set<string>>(new Set());
 const autoOpenBaselines=useRef<Map<string,AutoOpenBaseline>>(new Map());
 const splitDrag=useRef<{x:number;ratio:number;width:number}|null>(null);
 const paneStackRef=useRef<HTMLDivElement>(null);

 const configureNotifications=async(enabled:boolean)=>{
   const result=unwrap(await window.nexus.configureNotifications(enabled,notificationTitles));setNotifications(result.enabled);writePref("notifications",result.enabled);
   if(enabled&&!result.supported)throw new Error("Desktop notifications are not supported on this system.");
 };
 useEffect(()=>{void configureNotifications(pref("notifications",false)).catch(()=>setNotifications(false));return ()=>{void window.nexus.configureNotifications(false);};},[]);
 const configureNotificationTitles=async(include:boolean)=>{
   unwrap(await window.nexus.configureNotifications(notifications,include));setNotificationTitles(include);writePref("notification-titles",include);
 };
 useEffect(()=>{document.documentElement.dataset.theme=theme;writePref("theme",theme);},[theme]);
 useEffect(()=>watchAppearance(),[]);
 useEffect(()=>{writePref("auto-open-children",autoOpenMode);},[autoOpenMode]);
 useEffect(()=>{writePref("layout",serializeLayout(layout));},[layout]);
 useEffect(()=>{const resize=()=>setViewport(window.innerWidth);window.addEventListener("resize",resize);return()=>window.removeEventListener("resize",resize);},[]);
 useEffect(()=>{writePref("panes",preferredWidths);},[preferredWidths]);
 useEffect(()=>{const timer=setTimeout(()=>setSearch(query.trim().slice(0,200)),250);return()=>clearTimeout(timer);},[query]);

 const hostList=hosts.data??[];
 const connected=hostList.filter(h=>h.state==="connected");
 const tabsAll=allTabs(layout);
 // Poll activity projection for connected hosts so background tabs stay fresh without extra SSE streams.
 const activityQueries=useQueries({
   queries:hostList.map(host=>({
     queryKey:activityKey(host),
     queryFn:()=>window.nexus.call(host.serverId,"listNavigation",{activity:true}).then(unwrap),
     enabled:host.state==="connected",
     refetchInterval:15000,
   })),
 });

 const botNeedsYou=useBotNeedsYou(botsEnabled?hostList:[]).totalCount;

 const focusedPane=getActivePane(layout);
 const focusedTab=activeTabOf(focusedPane);
 // A file opened from a thread keeps that thread's inspector and draft in reach.
 const focused=focusedTab?.target;
 const selection=focused?.kind==="thread"?focused:focused?.kind==="file"&&focused.scope.kind==="thread"?{serverId:focused.serverId,deviceId:focused.deviceId,threadId:focused.scope.threadId}:null;
 const projectSelection=focusedTab?.target.kind==="project"?focusedTab.target:null;
 const active=hostList.find(h=>sameHost(focusedTab?.target,h));
 const readable=active?.state==="connected"||active?.state==="offline"&&!!active.info;
 const wantsInspector=inspector&&!!selection&&readable;
 const wantsSplit=layout.panes.length===2;
 const shell=computeShellWidths(viewport,sidebar,wantsInspector,wantsSplit,preferredWidths);
 const visiblePanes:WorkspacePane[]=shell.splitActive?layout.panes:[focusedPane];
 const visibleInspector=shell.inspectorOpen&&!!selection&&readable;
 const activeDraftKey=selection?readKey(selection,selection.threadId):"";

 // The Dock badge mirrors the Threads waiting on the user across connected hosts.
 const attentionCount=hostList.reduce((sum,host,i)=>sum+(host.state==="connected"?activityQueries[i]?.data?.conversations.filter(row=>row.activityBucket==="needs_attention"&&!row.archivedAt).length??0:0),0);
 useEffect(()=>{void window.nexus.setBadge(attentionCount);},[attentionCount]);
 // Stays empty when Connect is not configured or signed in.
 const unread=useQuery({queryKey:["connect","unread"],retry:false,refetchInterval:60000,queryFn:async()=>{
   const status=unwrap(await window.nexus.connectStatus());
   if(status.error!==undefined||!status.value.signedIn)return 0;
   const page=unwrap(await window.nexus.connectInbox("unread",null));
   return page.error===undefined?page.value.unreadCount:0;
 }});
 const badge=unreadBadge(unread.data??0);
 const focusedKey=focused?tabTargetKey(focused):"";
 useEffect(()=>{
   const past=history.current;
   if(!focused||past.items[past.at]&&tabTargetKey(past.items[past.at]!)===focusedKey)return;
   past.items=[...past.items.slice(0,past.at+1),focused].slice(-50);past.at=past.items.length-1;
 },[focusedKey]);

 useEffect(()=>{document.querySelectorAll(".pane-tab.active").forEach(node=>node.scrollIntoView({block:"nearest",inline:"nearest"}));},[layout,viewport]);
 useEffect(()=>{if(!visibleInspector)setChangesRequest(null);},[visibleInspector]);
 useEffect(()=>{setChangesRequest(null);},[activeDraftKey]);

 useEffect(()=>{
   if(!hosts.data)return;
   setLayout(current=>closeTabsByHost(current,hosts.data!));
   for(const host of hosts.data.filter(h=>h.state==="revoked"||h.state==="incompatible"||h.state==="locked")){
     const matches=(key:readonly unknown[])=>key[0]==="host"&&key[1]===host.serverId&&key[2]===host.deviceId||key[0]==="thread"&&key[1]===host.serverId&&key[3]===host.deviceId;
     void qc.cancelQueries({predicate:q=>matches(q.queryKey)}).then(()=>qc.removeQueries({predicate:q=>matches(q.queryKey)}));
   }
   for(const host of hosts.data.filter(h=>h.state==="unverified"||h.state==="offline")){
     void window.nexus.checkHost(host.serverId).then(result=>{if(result.ok&&result.value.state!==host.state)void qc.invalidateQueries({queryKey:["hosts"]});});
   }
 },[hosts.data,hosts.dataUpdatedAt,qc]);

 // Auto-open child threads spawned by agents whose parent thread is currently open in a tab.
 useEffect(()=>{
   const activeHostKeys=new Set(hostList.map(h=>JSON.stringify([h.serverId,h.deviceId])));
   for(const key of autoOpenBaselines.current.keys()){if(!activeHostKeys.has(key))autoOpenBaselines.current.delete(key);}
   hostList.forEach((host,idx)=>{
     const q=activityQueries[idx];
     if(host.state!=="connected"||!q?.data)return;
     const hKey=JSON.stringify([host.serverId,host.deviceId]);
     const openThreadIds=new Set(
       allTabs(layout)
         .filter(t=>t.target.kind==="thread"&&sameHost(t.target,host))
         .map(t=>(t.target as ThreadLocation).threadId)
     );
     const remainingSlots=Math.max(0,MAX_AUTO_OPEN_TABS-allTabs(layout).length);
     const {next,openIds}=findAutoOpenCandidates(
       autoOpenBaselines.current.get(hKey),
       q.data.conversations,
       q.data.activityCursor,
       openThreadIds,
       dismissedAutoOpen.current,
       autoOpenMode==="off"?0:remainingSlots
     );
     autoOpenBaselines.current.set(hKey,next);
     if(autoOpenMode==="off"||!openIds.length)return;
     setLayout(current=>{
       let updated=current;
       for(const child of openIds){
         const target:TabTarget={kind:"thread",...threadLocation(host,child.conversationId)};
         if(autoOpenMode==="split"&&viewport>=880){
           const parentPane=updated.panes.find(p=>p.tabs.some(t=>t.target.kind==="thread"&&sameHost(t.target,host)&&t.target.threadId===child.parentConversationId));
           updated=openTabInLayout(updated,target,"split",{targetPaneId:parentPane?.id,allowSplit:true});
         }else{
           updated=openTabInLayout(updated,target,"background-tab",{allowSplit:false});
         }
       }
       return updated;
     });
   });
 },[activityQueries.map(q=>q.dataUpdatedAt).join(","),autoOpenMode,hostList.length]);

 const openTarget=(target:TabTarget,placement:TabPlacement="active",meta?:WorkspaceTab["meta"])=>{
   if(target.kind==="thread")dismissedAutoOpen.current.delete(target.threadId);
   setLayout(current=>openTabInLayout(current,target,placement,{meta,allowSplit:viewport>=880}));
   setArchived(false);
 };
 const openThread=(target:ThreadLocation,placement:TabPlacement="active")=>openTarget({kind:"thread",...target},placement);
 const chooseThread=(target:ThreadLocation,action?:ThreadRowAction,placement:TabPlacement="active",jump?:ThreadJump)=>
   openTarget({kind:"thread",...target},placement,action?{rowAction:{kind:action,token:crypto.randomUUID()}}:jump?{jump:{...jump,token:crypto.randomUUID()}}:undefined);
 const openProject=(target:ProjectLocation,placement:TabPlacement="active")=>openTarget({kind:"project",...target},placement);
 const openFrom=(host:HostStatus,id:string,draft?:string,placement:TabPlacement="active")=>{
   if(draft!==undefined){const key=readKey(host,id);setDrafts(old=>({...old,[key]:old[key]??{...emptyInput(),text:draft}}));}
   openThread(threadLocation(host,id),placement);
   setModal(null);
 };
 const openBranch=(sourceHost:HostStatus,sourceThreadId:string,id:string,result?:ForkResponse,notice?:string,replaceSource=result?.sourceArchived)=>{
   const childKey=readKey(sourceHost,id);
   if(notice)setNotices(old=>({...old,[childKey]:notice}));
   if(result?.sendInput&&(result.sendStatus==="failed"||result.sendStatus==="rejected")){
     setDrafts(old=>({...old,[childKey]:result.sendInput!}));
     setNotices(old=>({...old,[childKey]:"The branch was created, but its input was rejected. The original input is available in the composer."}));
   }
   dismissedAutoOpen.current.delete(id);
   const parentPane=layout.panes.find(p=>p.tabs.some(t=>t.target.kind==="thread"&&sameHost(t.target,sourceHost)&&t.target.threadId===sourceThreadId));
   setLayout(current=>{
     let next=openTabInLayout(current,{kind:"thread",...threadLocation(sourceHost,id)},"new-tab",{targetPaneId:parentPane?.id});
     // The source was archived: the child takes its place instead of sitting beside it.
     if(replaceSource)for(const pane of next.panes)for(const tab of pane.tabs)
       if(tab.target.kind==="thread"&&sameHost(tab.target,sourceHost)&&tab.target.threadId===sourceThreadId)next=closeTabInLayout(next,pane.id,tab.id);
     return next;
   });
   setArchived(false);
   void qc.invalidateQueries({queryKey:[...hostKey(sourceHost),"navigation"]});
 };
 const closeTab=(paneId:PaneId,tab:WorkspaceTab)=>{
   if(tab.target.kind==="thread")dismissedAutoOpen.current.add(tab.target.threadId);
   setLayout(current=>closeTabInLayout(current,paneId,tab.id));
 };

 useEffect(()=>window.nexus.onNotificationThread(target=>{
   if(document.querySelector("dialog[open]"))return;
   const host=qc.getQueryData<HostStatus[]>(["hosts"])?.find(h=>sameHost(target,h)&&h.state==="connected");
   if(host)openThread(target,"active");
 }),[qc]);

 const create=(host?:HostStatus,project?:ProjectSummary)=>setPicker({host,projectId:project?.id});
 const shortcutNewThread=()=>{
   if(!connected.length||document.querySelector("dialog[open]"))return;
   if(active?.state==="connected"&&projectSelection)setPicker({host:active,projectId:projectSelection.projectId});
   else if(active?.state==="connected"&&selection){
     const snapshot=qc.getQueryData<ConversationSnapshot>([...threadKey(active,selection.threadId),"snapshot"]);
     setPicker({host:active,projectId:snapshot?.project?.id});
   }else setPicker({});
 };
 const openSettings=(section:SettingsSection="connections")=>setModal({kind:"settings",section});
 const openActivity=()=>openTarget({kind:"activity",serverId:"",deviceId:""});
 // The list stays open: its threads open beside it only while the inspector still fits too.
 const openFromActivity=(host:HostStatus,id:string,visit?:ActivityVisit)=>{
   const beside=computeShellWidths(viewport,sidebar,true,true,preferredWidths).inspectorOpen;
   // Beside the list nothing needs restoring; a remount must not pull focus back to the row.
   activityVisit.current=beside?undefined:visit;
   // The thread moves focus to the reply or request, so the list row releases it first.
   (document.activeElement as HTMLElement|null)?.blur();
   void qc.invalidateQueries({queryKey:threadKey(host,id),refetchType:"none"});
   openTarget({kind:"thread",...threadLocation(host,id)},beside?"split":"new-tab",{visit});
 };

 const openBots=()=>openTarget({kind:"bots",serverId:"",deviceId:""});
 const openAnalytics=()=>openTarget({kind:"analytics",serverId:"",deviceId:""});
 const openFromBots=(host:HostStatus,id:string)=>{
   const beside=computeShellWidths(viewport,sidebar,wantsInspector,true,preferredWidths).splitActive;
   openTarget({kind:"thread",...threadLocation(host,id)},beside?"split":"new-tab");
 };
 // The request joins any unsent input; the operator reviews and sends it.
 const requestBot=(host:HostStatus,id:string,prompt:string)=>{
   const key=readKey(host,id);
   setDrafts(old=>{const current=old[key]??emptyInput();return {...old,[key]:{...current,text:[current.text,prompt].filter(Boolean).join("\n\n")}};});
   openFromBots(host,id);
 };

 /** Files open beside what is being read when both panes and the open side bars still fit. */
 const openFileTab=(host:HostStatus,scope:FileTabScope,path:string,line:number)=>{
   const split=computeShellWidths(viewport,sidebar,wantsInspector,true,preferredWidths);
   const fits=split.splitActive&&split.sidebarOpen===sidebar&&split.inspectorOpen===wantsInspector;
   setLayout(current=>openTabInLayout(current,{kind:"file",serverId:host.serverId,deviceId:host.deviceId,scope,path},
     fits&&activeTabOf(getActivePane(current))?.target.kind!=="file"?"split":"new-tab",
     {meta:{file:{line:Math.max(1,line),token:crypto.randomUUID()}}}));
 };
 const addReference=(key:string,ref:FileRef)=>setDrafts(old=>{
   const current=old[key]??emptyInput();
   return current.fileRefs.length>=20||current.fileRefs.some(item=>JSON.stringify(item)===JSON.stringify(ref))?old:{...old,[key]:{...current,fileRefs:[...current.fileRefs,ref]}};
 });
 // Asking from a file tab brings the thread's composer into view if it is hidden.
 const askFromFile=(host:HostStatus,threadId:string,ref:FileRef)=>{
   addReference(readKey(host,threadId),ref);
   const shown=visiblePanes.some(pane=>{const target=activeTabOf(pane)?.target;return target?.kind==="thread"&&sameHost(target,host)&&target.threadId===threadId;});
   if(!shown)openThread(threadLocation(host,threadId));
 };
 const openAutomation=()=>setModal({kind:"automation",host:active});

 const focusedTabs=focusedPane.tabs;
 const selectTabAt=(index:number)=>{const tab=focusedTabs[index];if(tab)setLayout(cur=>selectTabInLayout(cur,focusedPane.id,tab.id));};
 const stepTab=(delta:number)=>{if(focusedTab)selectTabAt((focusedTabs.indexOf(focusedTab)+delta+focusedTabs.length)%focusedTabs.length);};
 const travel=(delta:number)=>{
   const past=history.current,target=past.items[past.at+delta];
   if(!target||target.kind!=="activity"&&target.kind!=="bots"&&target.kind!=="analytics"&&!hostList.some(h=>sameHost(target,h)))return;
   past.at+=delta;openTarget(target);
 };
 const available=(id:CommandId):boolean=>{
   if(id==="new-thread")return !!connected.length;
   if(id==="close-tab")return !!focusedTab;
   if(id==="toggle-inspector")return !!selection;
   if(id==="find"||id==="stop"||id==="review-request")return focusedTab?.target.kind==="thread";
   return true;
 };
 const runCommand=(id:CommandId)=>{
   if(document.querySelector("dialog[open]")||!available(id))return;
   if(id==="palette")setPalette(true);
   else if(id==="search-threads"){setSidebar(true);requestAnimationFrame(()=>document.getElementById("search-threads")?.focus());}
   else if(id==="new-thread")shortcutNewThread();
   else if(id==="close-tab")closeTab(focusedPane.id,focusedTab!);
   else if(id==="settings")openSettings("general");
   else if(id==="activity")openActivity();
   else if(id==="automation")openAutomation();
   else if(id==="inbox")setInbox(true);
   else if(id==="toggle-sidebar")setSidebar(v=>!v);
   else if(id==="toggle-inspector")setInspector(v=>!v);
   else if(id==="back")travel(-1);
   else if(id==="forward")travel(1);
   else if(id==="next-tab")stepTab(1);
   else if(id==="previous-tab")stepTab(-1);
   else if(id.startsWith("tab-"))selectTabAt(id==="tab-9"?focusedTabs.length-1:Number(id.slice(4))-1);
   else window.dispatchEvent(new CustomEvent("nexus:thread-command",{detail:id}));
 };
 const commands=useRef(runCommand);commands.current=runCommand;
 useEffect(()=>window.nexus.onCommand(id=>commands.current(id)),[]);
 useEffect(()=>{
   const key=(e:KeyboardEvent)=>{
     if(e.isComposing||e.repeat||document.querySelector("dialog[open]"))return;
     const id=commandForKey(e);
     if(!id)return;
     const editable=e.target instanceof HTMLElement&&(e.target.matches("input,textarea,select")||e.target.isContentEditable);
     // Editors keep ⌘B; an empty workspace leaves ⌘W to close the window.
     if(editable&&(id==="toggle-sidebar"||id==="toggle-inspector")||id==="close-tab"&&!focusedTab)return;
     e.preventDefault();commands.current(id);
   };
   window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key);
 },[focusedTab]);

 const currentReads=useRef(reads);
 const markReads=(updates:ReadMarkers,allowTransient=false)=>{
   const next=advanceReadMarkers(currentReads.current,updates);
   if(next===currentReads.current)return true;
   if(!writePref("read-markers",next)&&!allowTransient)return false;
   currentReads.current=next;
   setReads(next);
   return true;
 };
 const markReadFor=(host:HostStatus,threadId:string,seq:number,isFocused:boolean)=>{
   if(isFocused&&document.hasFocus())markReads({[readKey(host,threadId)]:seq},true);
 };

 const onSplitPointerDown=(e:ReactPointerEvent<HTMLDivElement>)=>{
   if(e.button!==0||!paneStackRef.current)return;
   e.preventDefault();
   splitDrag.current={x:e.clientX,ratio:layout.splitRatio,width:paneStackRef.current.getBoundingClientRect().width};
   e.currentTarget.setPointerCapture(e.pointerId);
 };
 const onSplitPointerMove=(e:ReactPointerEvent<HTMLDivElement>)=>{
   const cur=splitDrag.current;
   if(!cur||cur.width<=0)return;
   const next=Math.max(0.25,Math.min(0.75,cur.ratio+(e.clientX-cur.x)/cur.width));
   setLayout(old=>({...old,splitRatio:next}));
 };

 const welcome=(!hosts.isLoading&&!hosts.isError&&!hostList.length);
 const renderPane=(pane:WorkspacePane,isSplit:boolean,style?:React.CSSProperties)=>{
   const isFocused=layout.activePaneId===pane.id;
   const currentTab=activeTabOf(pane);
   const tabHost=currentTab?hostList.find(h=>sameHost(currentTab.target,h)):undefined;
   const tabReadable=tabHost?.state==="connected"||tabHost?.state==="offline"&&!!tabHost.info;
   const tabDraftKey=currentTab?.target.kind==="thread"?readKey(currentTab.target,currentTab.target.threadId):"";
   const tabArtifactScope=currentTab?.target.kind==="thread"?JSON.stringify([currentTab.target.serverId,currentTab.target.deviceId]):"";

   return <section
     key={pane.id}
     className={"pane "+(isSplit?"is-split ":"")+(isSplit&&pane.id==="primary"?"split-primary ":"")+(isSplit&&pane.id==="secondary"?"split-secondary ":"")+(isFocused?"active":"")}
     style={style}
     aria-label={isSplit?(pane.id==="primary"?"Left pane":"Right pane"):"Workspace"}
     onMouseDown={()=>{if(!isFocused)setLayout(cur=>focusPaneInLayout(cur,pane.id));}}
     onFocusCapture={()=>{if(!isFocused)setLayout(cur=>focusPaneInLayout(cur,pane.id));}}
   >
     {pane.tabs.length>0&&<PaneTabBar pane={pane} isSplit={isSplit} current={currentTab} canSplit={viewport>=880}
       context={{hosts:hostList,reads,all:layout.panes.flatMap(p=>p.tabs),activityRows:host=>{const at=host?hostList.indexOf(host):-1;return at>=0?activityQueries[at]?.data?.conversations??[]:[];}}}
       select={id=>setLayout(cur=>selectTabInLayout(cur,pane.id,id))}
       close={tab=>closeTab(pane.id,tab)}
       toOtherPane={id=>setLayout(cur=>moveTabToOtherPane(cur,pane.id,id))}
       drop={(from,id,before)=>setLayout(cur=>moveTab(cur,from,id,pane.id,before))}/>}
     <div className="pane-body">
       {hosts.isLoading?<div className="welcome"><p>Loading workspace…</p></div>:
       welcome?<div className="welcome"><div className="welcome-icon"><MessageSquare size={30}/></div><h1>Your AI workspace</h1><p>Connect a Nexus host to work with your projects and threads.</p><button className="primary" onClick={()=>openSettings()}>Connect a host</button></div>:
      currentTab?.target.kind==="bots"?<BotsView hosts={hostList} openThread={openFromBots} requestBot={requestBot}/>:
      currentTab?.target.kind==="analytics"?<AnalyticsView hosts={hostList} openThread={openFromBots}/>:
      currentTab?.target.kind==="activity"?<ActivityView hosts={hostList} reads={reads} restore={activityVisit.current} hostsConfirmed={hosts.isSuccess&&hosts.fetchStatus!=="paused"} markRepliesRead={markReads} openThread={openFromActivity}/>:
       !currentTab?<div className="pane-empty">
         <MessageSquare size={26}/>
         <p>Select a project or thread from the sidebar, or open Activity.</p>
         <div className="inline-actions">
           <button className="secondary" disabled={!connected.length} onClick={shortcutNewThread}>New thread</button>
           <button className="secondary" onClick={openActivity}>Activity</button>
         </div>
       </div>:
       !tabReadable?<div className="welcome"><h1>Host unavailable</h1><p>{tabHost?.name??"The selected host"} · {tabHost?.state??"Not registered"}</p><button className="primary" onClick={()=>openSettings()}>Manage connections</button></div>:
       currentTab.target.kind==="thread"&&tabHost?<ThreadView
         key={pane.id+":"+tabDraftKey}
         visit={currentTab.meta?.visit}
         showChanges={()=>{setLayout(cur=>focusPaneInLayout(cur,pane.id));setChangesRequest({key:tabDraftKey});setInspector(true);}}
         openFile={(rootId,path,line)=>openFileTab(tabHost,{kind:"thread",threadId:currentTab.target.kind==="thread"?currentTab.target.threadId:"",rootId},path,line-5)}
         host={tabHost}
         threadId={currentTab.target.threadId}
         requestedAction={currentTab.meta?.rowAction}
       focused={isFocused}
       jump={currentTab.meta?.jump}
       openThreadLink={(id,messageId)=>openTarget({kind:"thread",...threadLocation(tabHost,id)},"active",messageId===undefined?undefined:{jump:{messageId,query:"",token:crypto.randomUUID()}})}
       consumeJump={token=>setLayout(cur=>consumeTabJump(cur,pane.id,currentTab.id,token))}
         consumeAction={token=>setLayout(cur=>consumeTabRowAction(cur,pane.id,currentTab.id,token))}
         draft={drafts[tabDraftKey]??emptyInput()}
         setDraft={value=>setDrafts(old=>({...old,[tabDraftKey]:typeof value==="function"?value(old[tabDraftKey]??emptyInput()):value}))}
         clearSubmittedDraft={original=>setDrafts(old=>old[tabDraftKey]===original?{...old,[tabDraftKey]:emptyInput()}:old)}
         artifactNames={artifactNames[tabArtifactScope]??{}}
         nameArtifact={(id,name)=>setArtifactNames(old=>({...old,[tabArtifactScope]:{...old[tabArtifactScope],[id]:name}}))}
         notice={notices[tabDraftKey]}
         clearNotice={()=>setNotices(old=>({...old,[tabDraftKey]:""}))}
         openBranch={(id,result,notice,replaceSource)=>openBranch(tabHost,currentTab.target.kind==="thread"?currentTab.target.threadId:"",id,result,notice,replaceSource)}
         removed={()=>{
           const target=currentTab.target;
           setLayout(cur=>{const next=closeTabsMatchingTarget(cur,target);return target.kind==="thread"?closeThreadFileTabs(next,target,target.threadId):next;});
           setDrafts(old=>{const next={...old};delete next[tabDraftKey];return next;});
         }}
         markRead={seq=>markReadFor(tabHost,currentTab.target.kind==="thread"?currentTab.target.threadId:"",seq,isFocused)}
       />:
       currentTab.target.kind==="file"&&tabHost?<FileTab
         key={pane.id+":"+tabTargetKey(currentTab.target)}
         host={tabHost}
         scope={currentTab.target.scope}
         path={currentTab.target.path}
         request={currentTab.meta?.file}
         askTarget={currentTab.target.scope.kind==="thread"&&tabHost?qc.getQueryData<ConversationSnapshot>([...threadKey(tabHost,currentTab.target.scope.threadId),"snapshot"])?.conversation.title??undefined:undefined}
         ask={currentTab.target.scope.kind==="thread"?ref=>{const target=currentTab.target;if(target.kind==="file"&&target.scope.kind==="thread")askFromFile(tabHost,target.scope.threadId,ref);}:undefined}
         closed={()=>setLayout(cur=>closeTabInLayout(cur,pane.id,currentTab.id))}
       />:
       currentTab.target.kind==="project"&&tabHost?<ProjectView
         key={pane.id+":"+tabTargetKey(currentTab.target)}
         host={tabHost}
         projectId={currentTab.target.projectId}
         reads={reads}
         openThread={(id,draft)=>openFrom(tabHost,id,draft)}
         openFile={(rootId,path,line)=>openFileTab(tabHost,{kind:"project",projectId:currentTab.target.kind==="project"?currentTab.target.projectId:"",rootId},path,line)}
         threadAction={(id,action)=>chooseThread(threadLocation(tabHost,id),action)}
         create={project=>create(tabHost,project)}
         removed={()=>{const target=currentTab.target;setLayout(cur=>closeTabsMatchingTarget(cur,target));}}
       />:null}
     </div>
   </section>;
 };

 return <div className="app">
   <header className="titlebar">
     <div className="brand">Nexus</div>
     <div className="titlebar-actions">
       <button className="icon-button bell" aria-label={badge?"Notification inbox, "+badge+" unread":"Notification inbox"} title="Notification inbox" aria-haspopup="dialog" onClick={()=>setInbox(true)}><Bell size={17}/>{badge&&<span className="bell-badge" aria-hidden="true">{badge}</span>}</button>
       <button className="icon-button" aria-label="Toggle sidebar" aria-pressed={sidebar} title="Toggle sidebar (⌘B)" onClick={()=>setSidebar(v=>!v)}><PanelRight size={18} style={{transform:"scaleX(-1)"}}/></button>
       <button className="icon-button" aria-label="Toggle inspector" aria-pressed={visibleInspector} disabled={!selection} title="Toggle inspector (⌘⌥B)" onClick={()=>setInspector(v=>!v)}><PanelRight size={18}/></button>
     </div>
   </header>
   <div className="workspace">
     {shell.sidebarOpen&&<><aside className="sidebar" aria-label="Projects" style={{width:shell.sidebarWidth}}>
       <div className="sidebar-global">
         <button className="new-thread-button" disabled={!connected.length} onClick={shortcutNewThread}><Plus size={17}/> New thread <kbd>⌘N</kbd></button>
         <div className="sidebar-search"><Search size={14}/><input id="search-threads" className="search" aria-label="Search threads" placeholder="Search" title={"Search threads ("+shortcutLabel("search-threads")+")"} value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Escape"&&query){e.preventDefault();setQuery("");}}}/>{query&&<button className="icon-button" aria-label="Clear search" onClick={()=>{setQuery("");document.getElementById("search-threads")?.focus();}}><X size={13}/></button>}</div>
         <button className={"nav-button "+(focusedTab?.target.kind==="activity"?"selected":"")} aria-current={focusedTab?.target.kind==="activity"?"page":undefined} onClick={openActivity}><Activity size={16}/> Activity</button>
         {botsEnabled&&<button className={"nav-button "+(focusedTab?.target.kind==="bots"?"selected":"")} aria-current={focusedTab?.target.kind==="bots"?"page":undefined} aria-description={botNeedsYou?botNeedsYou+" waiting for your action":undefined} onClick={openBots}><Bot size={16}/> Bots{botNeedsYou>0&&<span className="ui-badge is-attention bots-nav-badge" aria-hidden="true">{botNeedsYou}</span>}</button>}
         <button className={"nav-button "+(focusedTab?.target.kind==="analytics"?"selected":"")} aria-current={focusedTab?.target.kind==="analytics"?"page":undefined} onClick={openAnalytics}><ChartColumn size={16}/> Analytics</button>
         <button className={"nav-button "+(modal?.kind==="automation"?"selected":"")} aria-haspopup="dialog" onClick={openAutomation}><CalendarClock size={16}/> Automation</button>
       </div>
       <div className="sidebar-title"><strong>{archived?"Archived":"Projects"}</strong><div className="inline-actions">{archived?<button className="icon-button" aria-label="Show active threads" title="Show active threads" onClick={()=>setArchived(false)}><X size={15}/></button>:<button className="icon-button project-filter" aria-label="Show only projects with threads or pinned" title="Show only projects with threads or pinned" aria-pressed={withThreads} onClick={()=>setWithThreads(v=>{writePref("with-threads",!v);return !v;})}><ListFilter size={15}/></button>}</div></div>
       <div className="sidebar-scroll">
         {hosts.isLoading&&<div className="empty-small">Loading hosts…</div>}
         {!hosts.data&&hosts.isError&&<div className="empty-small error"><CircleAlert size={14}/> Unable to read connections.</div>}
         <DraftThreads.Provider value={new Set(Object.keys(drafts).filter(key=>keptDraft(drafts[key]!)))}>{hostList.map(host=>{
           const openThreadIds=new Set(tabsAll.filter(t=>t.target.kind==="thread"&&sameHost(t.target,host)).map(t=>(t.target as ThreadLocation).threadId));
           const openProjectIds=new Set(tabsAll.filter(t=>t.target.kind==="project"&&sameHost(t.target,host)).map(t=>(t.target as ProjectLocation).projectId));
           return <HostSection key={host.serverId+":"+host.deviceId} host={host} selection={selection} projectSelection={projectSelection} openThreadIds={openThreadIds} openProjectIds={openProjectIds} query={search} archived={archived} withThreads={withThreads} reads={reads} attention={activityQueries[hostList.indexOf(host)]?.data?.conversations.filter(row=>row.activityBucket==="needs_attention"&&!row.archivedAt)} select={chooseThread} openProject={openProject} create={create}/>;
         })}</DraftThreads.Provider>
         {welcome&&<div className="empty-small">No registered hosts</div>}
         {!welcome&&!archived&&<button className="nav-button archived-entry" aria-label="Show archived threads" onClick={()=>setArchived(true)}><Archive size={14}/> Archived threads</button>}
       </div>
       <SidebarUsage hosts={hostList} open={host=>setModal({kind:"settings",section:"providers",host:host.serverId})}/>
       <div className="sidebar-bottom"><button className={"nav-button "+(modal?.kind==="settings"?"selected":"")} aria-haspopup="dialog" onClick={()=>openSettings()}><Settings size={16}/> Settings</button></div>
     </aside><PaneResize side="sidebar" width={shell.sidebarWidth} max={Math.min(440,viewport-(shell.splitActive?886:440)-6-(visibleInspector?shell.inspectorWidth+6:0))} resize={value=>setPreferredWidths(old=>({...old,sidebar:value}))}/></>}

     <main className="main">
       <div className="pane-stack" ref={paneStackRef}>
         {shell.splitActive?<>
           {renderPane(layout.panes[0],true,{flexBasis:`${layout.splitRatio*100}%`,flexGrow:0,flexShrink:0})}
           <div className="pane-divider" role="separator" tabIndex={0} aria-label="Resize split panes" aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75} aria-valuenow={Math.round(layout.splitRatio*100)}
             onPointerDown={onSplitPointerDown} onPointerMove={onSplitPointerMove} onPointerUp={()=>{splitDrag.current=null;}} onPointerCancel={()=>{splitDrag.current=null;}} onLostPointerCapture={()=>{splitDrag.current=null;}}
             onKeyDown={e=>{if(e.key==="ArrowLeft"){e.preventDefault();setLayout(old=>({...old,splitRatio:Math.max(0.25,old.splitRatio-0.05)}));}else if(e.key==="ArrowRight"){e.preventDefault();setLayout(old=>({...old,splitRatio:Math.min(0.75,old.splitRatio+0.05)}));}}}
             onDoubleClick={()=>setLayout(old=>({...old,splitRatio:0.5}))}/>
           {renderPane(layout.panes[1]!,true,{flex:1})}
         </>:renderPane(visiblePanes[0]!,false)}
       </div>
     </main>

     {visibleInspector&&active&&selection&&<><PaneResize side="inspector" width={shell.inspectorWidth} max={Math.min(MAX_INSPECTOR_WIDTH,viewport-(shell.splitActive?886:440)-6-(shell.sidebarOpen?shell.sidebarWidth+6:0))} resize={value=>setPreferredWidths(old=>({...old,inspector:value}))}/><div className="inspector-frame" style={{width:shell.inspectorWidth}}><aside className="inspector" aria-label="Inspector" style={{width:shell.inspectorWidth}}><div className="sidebar-title"><strong>Inspector</strong><div className="inline-actions"><button className="icon-button" aria-label="Close inspector" onClick={()=>{setInspector(false);}}><X size={17}/></button></div></div><Inspector key={activeDraftKey} changesRequest={changesRequest?.key===activeDraftKey?changesRequest:null} openFile={(rootId,path,line)=>openFileTab(active,{kind:"thread",threadId:selection.threadId,rootId},path,line)} ask={ref=>addReference(activeDraftKey,ref)} quote={text=>setDrafts(old=>{const current=old[activeDraftKey]??emptyInput();return {...old,[activeDraftKey]:{...current,text:current.text+(current.text&&!current.text.endsWith("\n")?"\n":"")+text}};})} host={active} threadId={selection.threadId}/></aside></div></>}
   </div>

   {modal?.kind==="automation"&&<Modal title="Automation" size="xl" close={()=>setModal(null)}>
     <AutomationView embedded hosts={hostList} initialHost={hostList.find(h=>sameHost(modal.host,h))} openThread={(host,id,placement)=>openFrom(host,id,undefined,placement)}/>
   </Modal>}

   {modal?.kind==="settings"&&<Modal title="Settings" size="xl" close={()=>setModal(null)}>
     <SettingsView
       embedded
       hosts={hostList}
       section={modal.section}
       initialHost={modal.host}
       setSection={section=>setModal({kind:"settings",section})}
       close={()=>setModal(null)}
       notifications={notifications}
       notificationTitles={notificationTitles}
       setNotificationTitles={configureNotificationTitles}
       setNotifications={configureNotifications}
       theme={theme}
       setTheme={setTheme}
       autoOpenMode={autoOpenMode}
       setAutoOpenMode={setAutoOpenMode}
       openThread={(host,id)=>openFrom(host,id)}
     />
   </Modal>}

   {picker&&<NewThreadPicker hosts={hostList} initial={picker.host?{host:picker.host,projectId:picker.projectId}:undefined} close={()=>setPicker(null)} created={(host,thread,undelivered)=>{
     if(undelivered){const key=readKey(host,thread.conversationId);setDrafts(old=>({...old,[key]:undelivered.input}));setNotices(old=>({...old,[key]:undelivered.notice}));}
     openThread(threadLocation(host,thread.conversationId),"new-tab");setSidebar(true);}}/>}
   {palette&&<CommandPalette hosts={hostList} available={available} close={()=>setPalette(false)}
     run={id=>requestAnimationFrame(()=>commands.current(id))}
     openThread={(target,jump)=>openTarget({kind:"thread",...target},"active",jump?{jump:{...jump,token:crypto.randomUUID()}}:undefined)} openProject={openProject}/>}
   {inbox&&<InboxPanel hosts={hostList} close={()=>setInbox(false)} openThread={(host,id)=>{setInbox(false);openThread(threadLocation(host,id));}}/>}
 </div>;
}
