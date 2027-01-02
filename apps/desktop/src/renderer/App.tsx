import { pagesTabShown, useAppearance, watchAppearance } from "./appearance";
import { PagesNavigator, PagesView, PageViewer, type HostPage } from "./PagesView";
import { FileTab } from "./FileTab";
import type { FileRef, PageLocation } from "@nexus/client/types";
import { closeThreadFileTabs, isValidTarget, type FileTabScope } from "./workspaceLayout";
import { MAX_INSPECTOR_WIDTH } from "./PaneResize";
import {useEffect,useRef,useState,type PointerEvent as ReactPointerEvent} from "react";
import {useQueries,useQuery,useQueryClient} from "@tanstack/react-query";
import type {ConversationInput,ConversationSnapshot,ForkResponse,ProjectSummary} from "@nexus/client/types";
import {BotsNavigator,BotsView,noBotChoice,useBotDirectory,type BotChoice} from "./BotsView";
import {botsEnabled} from "./botsEnabled";
import {AnalyticsView} from "./AnalyticsView";
import {Archive,CircleAlert,ListFilter,MessageSquare,Plus,Search,X} from "lucide-react";
import {unwrap,type HostStatus,type ThreadLocation} from "../shared/bridge";
import {ThreadView} from "./ThreadView";
import {Inspector} from "./Inspector";
import {threadKey} from "./useThreadSync";
import {PaneResize,readPanePreferences} from "./PaneResize";
import {ProvidersView,SettingsView,useHostChoice,type Theme} from "./Home";
import type {ActivityTab,ActivityVisit} from "./ActivityView";
import {AppRail,SECTION_LABELS,StatusBar,TitleBar} from "./AppShell";
import {DashboardNavigator,ProvidersNavigator,SettingsNavigator} from "./SectionNavigators";
import {DraftThreads,HostSection,activityKey,hostKey,sameHost,threadLocation,type HostKey,type ProjectLocation,type TabPlacement} from "./Navigation";
import {advanceReadMarkers,readKey,type ReadMarkers} from "./readMarkers";
import {PaneTabBar} from "./PaneTabs";
import {CommandPalette} from "./CommandPalette";
import {NotificationsPanel} from "./Inbox";
import {commandForKey,shortcutLabel,type CommandId} from "../shared/commands";
import {ProjectView} from "./ProjectView";
import {NewThreadPicker} from "./NewThreadPicker";
import {hasInput} from "./ComposerInput";
import {clearSubmittedDraft,emptyInput} from "./composerDraft";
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
  type PaneId,
  type TabTarget,
  type WorkspaceLayout,
  type WorkspacePane,
  type WorkspaceTab,
  MIN_SPLIT_WIDTH,
  RAIL_WIDTH,
  restoreSection,
  sectionAvailable,
  type AppSection,
  type ProvidersTab,
  type SettingsPage,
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
 const [section,setSection]=useState<AppSection>(()=>{const saved=restoreSection(pref("section",null),pref("layout",null));return saved==="pages"&&!pagesTabShown()?"projects":saved;});
 const {pagesTab}=useAppearance();
 const [page,setPage]=useState<HostPage|null>(()=>{const saved=pref<HostPage|null>("page",null);return saved&&isValidTarget({...saved,kind:"page"})?saved:null;});
 const [settingsPage,setSettingsPage]=useState<SettingsPage>("hosts");
 const [providersTab,setProvidersTab]=useState<ProvidersTab>("usage");
 const [botChoice,setBotChoice]=useState<BotChoice>(noBotChoice);
 const [hostScope,setHostScope]=useState(()=>pref<string>("host-scope",""));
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
 const [palette,setPalette]=useState(false),[inbox,setInbox]=useState(false),[inboxTab,setInboxTab]=useState<ActivityTab>();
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
 useEffect(()=>{writePref("section",section);},[section]);
 useEffect(()=>{writePref("host-scope",hostScope);},[hostScope]);
 useEffect(()=>{writePref("page",page);},[page]);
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

 const bots=useBotDirectory(botsEnabled?hostList:[]);
 const botNeedsYou=bots.totalCount;
 // One host choice follows the user through Dashboard, Bots, Providers and Settings.
 const [hostId,setHostId]=useHostChoice(hostList);
 const scopedHosts=hostList.some(h=>h.serverId===hostScope)?hostList.filter(h=>h.serverId===hostScope):hostList;

 const focusedPane=getActivePane(layout);
 const focusedTab=activeTabOf(focusedPane);
 // A file opened from a thread keeps that thread's inspector and draft in reach.
 const focused=focusedTab?.target;
 const selection=focused?.kind==="thread"?focused:focused?.kind==="file"&&focused.scope.kind==="thread"?{serverId:focused.serverId,deviceId:focused.deviceId,threadId:focused.scope.threadId}:null;
 const projectSelection=focusedTab?.target.kind==="project"?focusedTab.target:null;
 const active=hostList.find(h=>sameHost(focusedTab?.target,h));
 const readable=active?.state==="connected"||active?.state==="offline"&&!!active.info;
 // The panes stay mounted behind the other areas; they only act while in front.
 const inProjects=section==="projects";
 const room=viewport-RAIL_WIDTH;
 const wantsInspector=inspector&&!!selection&&readable;
 const wantsSplit=layout.panes.length===2;
 const shell=computeShellWidths(room,sidebar,wantsInspector,wantsSplit,preferredWidths);
 // Only Projects gives up its navigator to fit two panes and the inspector.
 const navigatorOpen=inProjects?shell.sidebarOpen:sidebar;
 const navigatorWidth=inProjects?shell.sidebarWidth:Math.min(440,Math.max(200,preferredWidths.sidebar));
 const visiblePanes:WorkspacePane[]=shell.splitActive?layout.panes:[focusedPane];
 const visibleInspector=shell.inspectorOpen&&!!selection&&readable;
 const activeDraftKey=selection?readKey(selection,selection.threadId):"";

 // The Dock badge mirrors the Threads waiting on the user across connected hosts.
 const attentionCount=hostList.reduce((sum,host,i)=>sum+(host.state==="connected"?activityQueries[i]?.data?.conversations.filter(row=>row.activityBucket==="needs_attention"&&!row.archivedAt).length??0:0),0);
 useEffect(()=>{void window.nexus.setBadge(attentionCount);},[attentionCount]);
 const rowsIn=(bucket:"needs_attention"|"running")=>hostList.flatMap((host,i)=>host.state!=="connected"?[]:
   (activityQueries[i]?.data?.conversations??[]).filter(row=>row.activityBucket===bucket&&!row.archivedAt&&!row.conversationId.startsWith("system:")).map(row=>host.serverId+":"+row.conversationId));
 const waitingThreads=new Set(rowsIn("needs_attention"));
 // A Bot request about a thread that is already waiting is one thing to answer, not two.
 const repeated=hostList.reduce((sum,host,i)=>sum+(host.state!=="connected"?0:(bots.queries[i]?.data?.items??[]).filter(item=>item.threadId&&waitingThreads.has(host.serverId+":"+item.threadId)).length),0);
 const botPending=Math.max(0,botNeedsYou-repeated),pending=waitingThreads.size+botPending;
 // Stays empty when Connect is not configured or signed in.
 const unread=useQuery({queryKey:["connect","unread"],retry:false,refetchInterval:60000,queryFn:async()=>{
   const status=unwrap(await window.nexus.connectStatus());
   if(status.error!==undefined||!status.value.signedIn)return 0;
   const page=unwrap(await window.nexus.connectInbox("unread",null));
   return page.error===undefined?page.value.unreadCount:0;
 }});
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
         if(autoOpenMode==="split"&&room>=MIN_SPLIT_WIDTH){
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

 const showSection=(next:AppSection)=>{setSection(next);setInbox(false);};
 const showSettings=(page:SettingsPage)=>{setSettingsPage(page);showSection("settings");};
 const showNotifications=(tab?:ActivityTab)=>{setInboxTab(tab);setInbox(true);};
 const openTarget=(target:TabTarget,placement:TabPlacement="active",meta?:WorkspaceTab["meta"])=>{
   showSection("projects");
   if(target.kind==="thread")dismissedAutoOpen.current.delete(target.threadId);
   setLayout(current=>openTabInLayout(current,target,placement,{meta,allowSplit:room>=MIN_SPLIT_WIDTH}));
   setArchived(false);
 };
 const openThread=(target:ThreadLocation,placement:TabPlacement="active")=>openTarget({kind:"thread",...target},placement);
 const chooseThread=(target:ThreadLocation,action?:ThreadRowAction,placement:TabPlacement="active",jump?:ThreadJump)=>
   openTarget({kind:"thread",...target},placement,action?{rowAction:{kind:action,token:crypto.randomUUID()}}:jump?{jump:{...jump,token:crypto.randomUUID()}}:undefined);
 const openProject=(target:ProjectLocation,placement:TabPlacement="active")=>openTarget({kind:"project",...target},placement);
 const openFrom=(host:HostStatus,id:string,draft?:string,placement:TabPlacement="active")=>{
   if(draft!==undefined){const key=readKey(host,id);setDrafts(old=>({...old,[key]:old[key]??{...emptyInput(),text:draft}}));}
   openThread(threadLocation(host,id),placement);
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
 const openSettings=()=>showSettings("hosts");
 const openFromNotifications=(host:HostStatus,id:string,visit?:ActivityVisit)=>{
   activityVisit.current=visit;
   // The thread moves focus to the reply or request, so the list row releases it first.
   (document.activeElement as HTMLElement|null)?.blur();
   setInbox(false);
   void qc.invalidateQueries({queryKey:threadKey(host,id),refetchType:"none"});
   openTarget({kind:"thread",...threadLocation(host,id)},"new-tab",{visit});
 };
 const openBotFromNotifications=(host:HostStatus,botId:string)=>{
   (document.activeElement as HTMLElement|null)?.blur();
   setInbox(false);
   setHostId(host.serverId);
   setBotChoice(old=>{
     const key=host.serverId+":"+botId;
     return {
       ...old,
       bots:{...old.bots,[host.serverId]:botId},
       segments:{...old.segments,[key]:"chat"}
     };
   });
   void qc.invalidateQueries({queryKey:[...hostKey(host),"bots"]});
   showSection("bots");
 };

 const openFromBots=(host:HostStatus,id:string,messageId?:number)=>{
   const beside=computeShellWidths(room,sidebar,wantsInspector,true,preferredWidths).splitActive;
   openTarget({kind:"thread",...threadLocation(host,id)},beside?"split":"new-tab",messageId===undefined?undefined:{jump:{messageId,query:"",token:crypto.randomUUID()}});
 };
 // The request joins any unsent input; the operator reviews and sends it.
 const requestBot=(host:HostStatus,id:string,prompt:string)=>{
   const key=readKey(host,id);
   setDrafts(old=>{const current=old[key]??emptyInput();return {...old,[key]:{...current,text:[current.text,prompt].filter(Boolean).join("\n\n")}};});
   openFromBots(host,id);
 };

 /** Files open beside what is being read when both panes and the open side bars still fit. */
 const openFileTab=(host:HostStatus,scope:FileTabScope,path:string,line:number)=>{
   const split=computeShellWidths(room,sidebar,wantsInspector,true,preferredWidths);
   const fits=split.splitActive&&split.sidebarOpen===sidebar&&split.inspectorOpen===wantsInspector;
   setLayout(current=>openTabInLayout(current,{kind:"file",serverId:host.serverId,deviceId:host.deviceId,scope,path},
     fits&&activeTabOf(getActivePane(current))?.target.kind!=="file"?"split":"new-tab",
     {meta:{file:{line:Math.max(1,line),token:crypto.randomUUID()}}}));
 };
 /** Pages opened from a thread, a project or the palette become tabs, whether or not the Pages area is shown. */
 const openPageTab=(target:HostPage)=>{
   const split=computeShellWidths(room,sidebar,wantsInspector,true,preferredWidths);
   const fits=inProjects&&split.splitActive&&split.sidebarOpen===sidebar&&split.inspectorOpen===wantsInspector&&focusedTab?.target.kind==="thread";
   openTarget({...target,kind:"page"},fits?"split":"new-tab");
 };
 const pageOn=(host:HostStatus,{projectId,rootId,path}:PageLocation)=>openPageTab({serverId:host.serverId,deviceId:host.deviceId,projectId,rootId,path});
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
 const focusedTabs=focusedPane.tabs;
 const selectTabAt=(index:number)=>{const tab=focusedTabs[index];if(tab)setLayout(cur=>selectTabInLayout(cur,focusedPane.id,tab.id));};
 const stepTab=(delta:number)=>{if(focusedTab)selectTabAt((focusedTabs.indexOf(focusedTab)+delta+focusedTabs.length)%focusedTabs.length);};
 const travel=(delta:number)=>{
   const past=history.current,target=past.items[past.at+delta];
   if(!target||!hostList.some(h=>sameHost(target,h)))return;
   past.at+=delta;openTarget(target);
 };
 // A navigator folded away for the inspector comes back by closing the inspector.
 const toggleNavigator=()=>{if(inProjects&&sidebar&&!navigatorOpen&&visibleInspector)setInspector(false);else setSidebar(v=>!v);};
 const switchHost=(serverId:string)=>{setHostScope(serverId);if(serverId)setHostId(serverId);};
 const available=(id:CommandId):boolean=>{
   if(id==="new-thread")return !!connected.length;
   if(id==="bots")return sectionAvailable(id);
   if(id==="pages")return pagesTab;
   if(id==="close-tab")return inProjects&&!!focusedTab;
   if(id==="toggle-inspector")return inProjects&&!!selection;
   if(id==="find"||id==="stop"||id==="review-request")return inProjects&&focusedTab?.target.kind==="thread";
   if(id==="next-tab"||id==="previous-tab"||id.startsWith("tab-"))return inProjects;
   return true;
 };
 const runCommand=(id:CommandId)=>{
   if(document.querySelector("dialog[open]")||!available(id))return;
   if(id==="palette")setPalette(true);
   else if(id==="search-threads"){showSection("projects");setSidebar(true);requestAnimationFrame(()=>document.getElementById("search-threads")?.focus());}
   else if(id==="new-thread")shortcutNewThread();
   else if(id==="close-tab")closeTab(focusedPane.id,focusedTab!);
   else if(id==="dashboard"||id==="projects"||id==="bots"||id==="pages"||id==="providers"||id==="settings")showSection(id);
   else if(id==="hosts"||id==="context"||id==="appearance")showSettings(id);
   else if(id==="automation")showSettings("automations");
   else if(id==="notifications")showNotifications();
   else if(id==="toggle-sidebar")toggleNavigator();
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
     if(editable&&(id==="toggle-sidebar"||id==="toggle-inspector")||id==="close-tab"&&!available(id))return;
     e.preventDefault();commands.current(id);
   };
   window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key);
 },[focusedTab,inProjects]);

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
 const showNavigator=navigatorOpen&&!(welcome&&inProjects);
 const renderEmbeddedChat=(chatHost:HostStatus,chatThreadId:string)=>{
   const chatKey=readKey(chatHost,chatThreadId);
   const chatScope=JSON.stringify([chatHost.serverId,chatHost.deviceId]);
   return <ThreadView
     key={"bot:"+chatKey}
     embedded
     showChanges={()=>{openThread(threadLocation(chatHost,chatThreadId));setChangesRequest({key:chatKey});setInspector(true);}}
     openFile={(rootId,path,line)=>openFileTab(chatHost,{kind:"thread",threadId:chatThreadId,rootId},path,line-5)}
     host={chatHost}
     threadId={chatThreadId}
     focused={section==="bots"}
     openPage={page=>pageOn(chatHost,page)}
     openThreadLink={(id,messageId)=>openTarget({kind:"thread",...threadLocation(chatHost,id)},"active",messageId===undefined?undefined:{jump:{messageId,query:"",token:crypto.randomUUID()}})}
     consumeJump={()=>{}}
     consumeAction={()=>{}}
     draft={drafts[chatKey]??emptyInput()}
     setDraft={value=>setDrafts(old=>({...old,[chatKey]:typeof value==="function"?value(old[chatKey]??emptyInput()):value}))}
     clearSubmittedDraft={original=>setDrafts(old=>clearSubmittedDraft(old,chatKey,original))}
     artifactNames={artifactNames[chatScope]??{}}
     nameArtifact={(id,name)=>setArtifactNames(old=>({...old,[chatScope]:{...old[chatScope],[id]:name}}))}
     notice={notices[chatKey]}
     clearNotice={()=>setNotices(old=>({...old,[chatKey]:""}))}
     openBranch={(id,result,notice,replaceSource)=>openBranch(chatHost,chatThreadId,id,result,notice,replaceSource)}
     removed={()=>{
       setDrafts(old=>{const next={...old};delete next[chatKey];return next;});
     }}
     markRead={seq=>markReadFor(chatHost,chatThreadId,seq,section==="bots")}
   />;
 };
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
     {pane.tabs.length>0&&<PaneTabBar pane={pane} isSplit={isSplit} current={currentTab} canSplit={room>=MIN_SPLIT_WIDTH}
       context={{hosts:hostList,reads,all:layout.panes.flatMap(p=>p.tabs),activityRows:host=>{const at=host?hostList.indexOf(host):-1;return at>=0?activityQueries[at]?.data?.conversations??[]:[];}}}
       select={id=>setLayout(cur=>selectTabInLayout(cur,pane.id,id))}
       close={tab=>closeTab(pane.id,tab)}
       toOtherPane={id=>setLayout(cur=>moveTabToOtherPane(cur,pane.id,id))}
       drop={(from,id,before)=>setLayout(cur=>moveTab(cur,from,id,pane.id,before))}/>}
     <div className="pane-body">
       {hosts.isLoading?<div className="welcome"><p>Loading workspace…</p></div>:
       welcome?<div className="welcome"><div className="welcome-icon"><MessageSquare size={30}/></div><h1>Your AI workspace</h1><p>Connect a Nexus host to work with your projects and threads.</p><button className="primary" onClick={()=>openSettings()}>Connect a host</button></div>:
       !currentTab?<div className="pane-empty">
         <MessageSquare size={26}/>
         <p>Select a project or thread from the navigator.</p>
         <div className="inline-actions">
           <button className="secondary" disabled={!connected.length} onClick={shortcutNewThread}>New thread</button>
           <button className="secondary" onClick={()=>showNotifications()}>Notifications{pending>0?" · "+pending:""}</button>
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
         openDashboard={()=>{setHostId(tabHost.serverId);showSection("dashboard");}}
         openBot={botsEnabled?botId=>openBotFromNotifications(tabHost,botId):undefined}
         requestedAction={currentTab.meta?.rowAction}
       focused={isFocused&&inProjects}
       jump={currentTab.meta?.jump}
       openPage={page=>pageOn(tabHost,page)}
       openThreadLink={(id,messageId)=>openTarget({kind:"thread",...threadLocation(tabHost,id)},"active",messageId===undefined?undefined:{jump:{messageId,query:"",token:crypto.randomUUID()}})}
       consumeJump={token=>setLayout(cur=>consumeTabJump(cur,pane.id,currentTab.id,token))}
         consumeAction={token=>setLayout(cur=>consumeTabRowAction(cur,pane.id,currentTab.id,token))}
         draft={drafts[tabDraftKey]??emptyInput()}
         setDraft={value=>setDrafts(old=>({...old,[tabDraftKey]:typeof value==="function"?value(old[tabDraftKey]??emptyInput()):value}))}
         clearSubmittedDraft={original=>setDrafts(old=>clearSubmittedDraft(old,tabDraftKey,original))}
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
         markRead={seq=>markReadFor(tabHost,currentTab.target.kind==="thread"?currentTab.target.threadId:"",seq,isFocused&&inProjects)}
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
       currentTab.target.kind==="page"&&tabHost?<PageViewer key={pane.id+":"+tabTargetKey(currentTab.target)} host={tabHost} page={currentTab.target} openPage={page=>pageOn(tabHost,page)}/>:
       currentTab.target.kind==="project"&&tabHost?<ProjectView
         key={pane.id+":"+tabTargetKey(currentTab.target)}
         host={tabHost}
         projectId={currentTab.target.projectId}
         reads={reads}
         openThread={(id,draft)=>openFrom(tabHost,id,draft)}
         openFile={(rootId,path,line)=>openFileTab(tabHost,{kind:"project",projectId:currentTab.target.kind==="project"?currentTab.target.projectId:"",rootId},path,line)}
         openPage={page=>pageOn(tabHost,page)}
         threadAction={(id,action)=>chooseThread(threadLocation(tabHost,id),action)}
         create={project=>create(tabHost,project)}
         removed={()=>{const target=currentTab.target;setLayout(cur=>closeTabsMatchingTarget(cur,target));}}
       />:null}
     </div>
   </section>;
 };

 return <div className="app">
   <TitleBar openPalette={()=>setPalette(true)} pending={pending} unread={unread.data??0} notifications={inbox} toggleNotifications={()=>inbox?setInbox(false):showNotifications()}
     settings={section==="settings"} openSettings={()=>showSection("settings")}
     navigator={showNavigator} toggleNavigator={toggleNavigator} inspector={inProjects&&visibleInspector} canInspect={inProjects&&!!selection} toggleInspector={()=>setInspector(v=>!v)}/>
   <div className="workspace">
     <AppRail section={section} select={showSection} botBadge={bots.badge}/>
     {showNavigator&&<><aside className="sidebar" aria-label={SECTION_LABELS[section]} style={{width:navigatorWidth}}>
       <div className="navigator-title"><strong>{inProjects&&archived?"Archived":SECTION_LABELS[section]}</strong>{inProjects&&<div className="inline-actions">{archived?<button className="icon-button" aria-label="Show active threads" title="Show active threads" onClick={()=>setArchived(false)}><X size={15}/></button>:<button className="icon-button project-filter" aria-label="Show only projects with threads or pinned" title="Show only projects with threads or pinned" aria-pressed={withThreads} onClick={()=>setWithThreads(v=>{writePref("with-threads",!v);return !v;})}><ListFilter size={15}/></button>}</div>}</div>
       {section==="dashboard"?<DashboardNavigator hosts={hostList} selected={hostId} select={setHostId}/>:
       section==="bots"?<BotsNavigator directoryData={bots} hosts={hostList} hostId={hostId} setHostId={setHostId} choice={botChoice} setChoice={setBotChoice}/>:
       section==="pages"?<PagesNavigator hosts={hostList} selected={page} open={setPage}/>:
       section==="providers"?<ProvidersNavigator hosts={hostList} selected={hostId} select={setHostId}/>:
       section==="settings"?<SettingsNavigator hosts={hostList} selected={hostId} selectHost={setHostId} page={settingsPage} select={setSettingsPage} openNotifications={()=>showNotifications("cloud")}/>:<>
       <div className="sidebar-global">
         <button className="new-thread-button" disabled={!connected.length} onClick={shortcutNewThread}><Plus size={17}/> New thread <kbd>⌘N</kbd></button>
         <div className="sidebar-search"><Search size={14}/><input id="search-threads" className="search" aria-label="Search threads" placeholder="Search" title={"Search threads ("+shortcutLabel("search-threads")+")"} value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Escape"&&query){e.preventDefault();setQuery("");}}}/>{query&&<button className="icon-button" aria-label="Clear search" onClick={()=>{setQuery("");document.getElementById("search-threads")?.focus();}}><X size={13}/></button>}</div>
         {hostList.length>1&&<select className="host-scope" aria-label="Host scope" value={scopedHosts.length===1?scopedHosts[0]!.serverId:""} onChange={e=>switchHost(e.target.value)}><option value="">All hosts</option>{hostList.map(host=><option key={host.serverId} value={host.serverId}>{host.name}</option>)}</select>}
       </div>
       <div className="sidebar-scroll">
         {hosts.isLoading&&<div className="empty-small">Loading hosts…</div>}
         {!hosts.data&&hosts.isError&&<div className="empty-small error"><CircleAlert size={14}/> Unable to read connections.</div>}
         <DraftThreads.Provider value={new Set(Object.keys(drafts).filter(key=>keptDraft(drafts[key]!)))}>{scopedHosts.map(host=>{
           const openThreadIds=new Set(tabsAll.filter(t=>t.target.kind==="thread"&&sameHost(t.target,host)).map(t=>(t.target as ThreadLocation).threadId));
           const openProjectIds=new Set(tabsAll.filter(t=>t.target.kind==="project"&&sameHost(t.target,host)).map(t=>(t.target as ProjectLocation).projectId));
           return <HostSection key={host.serverId+":"+host.deviceId} host={host} selection={selection} projectSelection={projectSelection} openThreadIds={openThreadIds} openProjectIds={openProjectIds} query={search} archived={archived} withThreads={withThreads} reads={reads} attention={activityQueries[hostList.indexOf(host)]?.data?.conversations.filter(row=>row.activityBucket==="needs_attention"&&!row.archivedAt)} select={chooseThread} openProject={openProject} create={create}/>;
         })}</DraftThreads.Provider>
         {welcome&&<div className="empty-small">No registered hosts</div>}
         {!welcome&&!archived&&<button className="nav-button archived-entry" aria-label="Show archived threads" onClick={()=>setArchived(true)}><Archive size={14}/> Archived threads</button>}
       </div>
       </>}
     </aside><PaneResize side="sidebar" width={navigatorWidth} max={inProjects?Math.min(440,room-(shell.splitActive?886:440)-6-(visibleInspector?shell.inspectorWidth+6:0)):440} resize={value=>setPreferredWidths(old=>({...old,sidebar:value}))}/></>}

     <div className="stage">
     <div className={"stage-projects"+(inProjects?"":" is-behind")} inert={!inProjects}>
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

       {visibleInspector&&active&&selection&&<><PaneResize side="inspector" width={shell.inspectorWidth} max={Math.min(MAX_INSPECTOR_WIDTH,room-(shell.splitActive?886:440)-6-(shell.sidebarOpen?shell.sidebarWidth+6:0))} resize={value=>setPreferredWidths(old=>({...old,inspector:value}))}/><div className="inspector-frame" style={{width:shell.inspectorWidth}}><aside className="inspector" aria-label="Inspector" style={{width:shell.inspectorWidth}}><div className="sidebar-title"><strong>Inspector</strong><div className="inline-actions"><button className="icon-button" aria-label="Close inspector" onClick={()=>{setInspector(false);}}><X size={17}/></button></div></div><Inspector key={activeDraftKey} changesRequest={changesRequest?.key===activeDraftKey?changesRequest:null} openFile={(rootId,path,line)=>openFileTab(active,{kind:"thread",threadId:selection.threadId,rootId},path,line)} ask={ref=>addReference(activeDraftKey,ref)} quote={text=>setDrafts(old=>{const current=old[activeDraftKey]??emptyInput();return {...old,[activeDraftKey]:{...current,text:current.text+(current.text&&!current.text.endsWith("\n")?"\n":"")+text}};})} host={active} threadId={selection.threadId}/></aside></div></>}
     </div>
     {!inProjects&&<main className="stage-page" aria-label={SECTION_LABELS[section]}>
       {section==="dashboard"?<AnalyticsView hosts={hostList} hostId={hostId} setHostId={setHostId} picker={!navigatorOpen} openThread={openFromBots}/>:
       section==="bots"?<BotsView directoryData={bots} hosts={hostList} hostId={hostId} setHostId={setHostId} choice={botChoice} setChoice={setBotChoice} picker={!navigatorOpen} openThread={openFromBots} renderChat={renderEmbeddedChat} requestBot={requestBot}/>:
       section==="pages"?<PagesView hosts={hostList} selected={page} open={setPage} picker={!navigatorOpen}/>:
       section==="providers"?<ProvidersView hosts={hostList} hostId={hostId} setHostId={setHostId} picker={!navigatorOpen} tab={providersTab} setTab={setProvidersTab} openThread={(host,id)=>openFrom(host,id)} openHosts={openSettings}/>:
       <SettingsView page={settingsPage} hosts={hostList} hostId={hostId} setHostId={setHostId} picker={!navigatorOpen} openProviders={()=>showSection("providers")}
         notifications={notifications} notificationTitles={notificationTitles} setNotificationTitles={configureNotificationTitles} setNotifications={configureNotifications}
         theme={theme} setTheme={setTheme} autoOpenMode={autoOpenMode} setAutoOpenMode={setAutoOpenMode} openThread={(host,id)=>openFrom(host,id)}/>}
     </main>}
     </div>
     {inbox&&<NotificationsPanel close={()=>setInbox(false)} hosts={hostList} reads={reads} restore={activityVisit.current} initialTab={inboxTab} hostsConfirmed={hosts.isSuccess&&hosts.fetchStatus!=="paused"} markRepliesRead={markReads} openThread={openFromNotifications} openBot={botsEnabled?openBotFromNotifications:undefined} botCount={botPending} unread={unread.data??0}/>}
   </div>
   {!welcome&&<StatusBar hosts={hostList} running={new Set(rowsIn("running")).size} waiting={pending} openHosts={openSettings}
     openRunning={()=>showNotifications("running")} openWaiting={()=>showNotifications("attention")} openQuota={host=>{setHostId(host.serverId);setProvidersTab("usage");showSection("providers");}}/>}

   {picker&&<NewThreadPicker hosts={hostList} initial={picker.host?{host:picker.host,projectId:picker.projectId}:undefined} close={()=>setPicker(null)} created={(host,thread,undelivered)=>{
     if(undelivered){const key=readKey(host,thread.conversationId);setDrafts(old=>({...old,[key]:undelivered.input}));setNotices(old=>({...old,[key]:undelivered.notice}));}
     openThread(threadLocation(host,thread.conversationId),"new-tab");setSidebar(true);}}/>}
   {palette&&<CommandPalette hosts={hostList} available={available} switchHost={switchHost} close={()=>setPalette(false)}
     run={id=>requestAnimationFrame(()=>commands.current(id))}
     openThread={(target,jump)=>openTarget({kind:"thread",...target},"active",jump?{jump:{...jump,token:crypto.randomUUID()}}:undefined)} openProject={openProject} openPage={openPageTab}/>}
 </div>;
}
