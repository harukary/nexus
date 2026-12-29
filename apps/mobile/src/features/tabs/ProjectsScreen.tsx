import { BackendIcon } from "../../components/BackendIcon";
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, RefreshControl, StyleSheet, Text, TextInput, View, type ViewStyle } from "react-native";
import { useRouter } from "expo-router";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Bot, ListFilter, ChevronDown, ChevronRight, CircleAlert, Clock, Folder, FolderPlus, ListOrdered, MoreHorizontal, Pencil, Pin, Plus, Search, Trash2 } from "lucide-react-native";
import { BACKEND_LABELS, type NavigationConversation, type NavigationPage, type ProjectSummary } from "@nexus/client/types";
import { activityCount, activityQuery, threadSections, threadSectionsForDisplay } from "../../utils/threadActivity";
import {ScreenTabs} from "../../components/ScreenTabs";
import { classifyThreadActivity } from "@nexus/client/threadActivity";
import { deriveProjectParents, projectTree, visibleProjectTree, projectAncestors } from "@nexus/client/projectNavigation";
import { HostScope, useAuth, type HostConnection } from "../../state/authStore";
import { useDraftMarkerStore, useReadMarkerStore } from "../../state/localStore";
import { useScreenActive } from "../../state/screenActivity";
import {newlyShownStale,projectPagePolicy} from "../../utils/pollingPolicy";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { conversationDisplayName } from "../../utils/conversationName";
import { formatListTime } from "@nexus/client/time";
import { compareNewest, mergeProjectOrder, moveProject, resourceKey, projectPageControl, sortBySavedOrder } from "@nexus/client/projectOrder";
import { projectSearch } from "../../utils/projectSearch";
import { buildProjectListItems, visibleGroupKeysFromViewableItems, type ProjectListItem, type ProjectListPageControl } from "../../utils/projectListItems";
import { NewConversationSheet } from "./NewConversationSheet";
import { ADDED_PROJECT_QUERY_KEY, type AddedProject } from "../project-add/ProjectAddState";
import { ProjectSheet } from "./ProjectSheet";
import { ProjectIcon } from "../../components/ProjectIcon";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { ProjectReorderList } from "./ProjectReorderList";
import { ScheduledTasksSheet } from "./ScheduledTasksSheet";

import type { ConversationTarget } from "../../utils/conversationNavigation";

type Target = { serverId: string; projectId: string };
type ConversationRow = NavigationConversation;
type CachedProject = Pick<ProjectSummary,"id"|"name"|"pinned"> & {parentId?:string|null};
type CachedIndex = { deviceId:string; projects:CachedProject[]; conversations:ConversationRow[] };
type ProjectEntry = Target & { key:string; project: ProjectSummary | null; name: string; pinned: boolean; host: string; offline: boolean; roots: string[]; conversations: ConversationRow[]; scopeKey: string };
type Scope = {key:string;host:HostConnection;projectId?:string;unassigned?:boolean;q?:string;groupKey:string};
const PAGE_SIZE=20;
const layoutKey=(host:HostConnection,projectId:string|null)=>JSON.stringify([host.profile.serverId,host.profile.deviceId,projectId]);
const unassignedKey=(host:HostConnection)=>layoutKey(host,null);
const scopeKey=(host:HostConnection,scope:string,q="")=>JSON.stringify([host.profile.serverId,host.profile.deviceId,scope,q]);
const PREFS_KEY = "nexus.projects.layout.v1";
const threadOrderKey = (groupKey: string, conversationId: string) => JSON.stringify(["thread", groupKey, conversationId]);
type ProjectViewFilter = "all" | "with-threads";
const isProjectViewFilter = (value: unknown): value is ProjectViewFilter =>
  value === "all" || value === "with-threads";
type Preferences = { order: string[]; expanded: Record<string, boolean>; threadOrder: Record<string, string[]>; index: Record<string,CachedIndex>; filter?: ProjectViewFilter };
const EMPTY_PREFS: Preferences = { order: [], expanded: {}, threadOrder: {}, index: {}, filter: "all" };
// Older preferences were scoped to a host only. Carry them forward only when
// the cached device identity establishes the corresponding pairing.
function restorePreferences(value:Partial<Preferences> & {order:string[];expanded:Record<string,boolean>}):Preferences {
  const index=value.index??{};
  const scope=(key:string)=>{
    try {
      const parts=JSON.parse(key);
      if(Array.isArray(parts)&&parts.length===2&&typeof parts[0]==="string"){
        const deviceId=index[parts[0]]?.deviceId;
        return deviceId?JSON.stringify([parts[0],deviceId,parts[1]]):null;
      }
      return Array.isArray(parts)&&parts.length===3?key:null;
    }catch{return null;}
  };
  const threadOrder=Object.fromEntries(
    Object.entries(value.threadOrder??{}).flatMap(([key,ids])=>{
      const scoped=scope(key);
      if(!scoped||!Array.isArray(ids))return [];
      return [[scoped,ids.filter((id):id is string=>typeof id==="string")]];
    })
  );
  return {index,order:[...new Set(value.order.map(scope).filter((key):key is string=>key!==null))],
    threadOrder,
    expanded:Object.fromEntries(Object.entries(value.expanded).flatMap(([key,expanded])=>{const scoped=scope(key);return scoped?[[scoped,expanded]]:[];})),
    filter:isProjectViewFilter(value.filter)?value.filter:"all"};
}

export function ProjectsScreen({ onSelectConversation, onOpenProjectFiles, onOpenProject, selectedConversation }: {
  onSelectConversation: (target: ConversationTarget) => void;
  onOpenProjectFiles: (target: Target) => void;
  onOpenProject: (target: Target & {name:string}) => void;
  selectedConversation?: ConversationTarget | null;
}) {
  const { hosts } = useAuth();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { getReadSeq } = useReadMarkerStore();
  const { hasDraft } = useDraftMarkerStore();
  const screenActive=useScreenActive();
  const { theme } = useTheme();
  const { t, locale } = useI18n();
  const { colors, radius } = theme;
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const [search, setSearch] = useState("");
  const [debouncedSearch,setDebouncedSearch]=useState("");
  useEffect(()=>{const id=setTimeout(()=>setDebouncedSearch(search.trim()),250);return()=>clearTimeout(id);},[search]);
  const [visibleKeys,setVisibleKeys]=useState<string[]|null>(null);
  const [pageCursors,setPageCursors]=useState<Record<string,string[]>>({});
  const [refreshing,setRefreshing]=useState(false);
  const onViewableItemsChanged=useRef(({viewableItems}:{viewableItems:Array<{item?:ProjectListItem|null}>})=>{const next=visibleGroupKeysFromViewableItems(viewableItems);setVisibleKeys(prev=>JSON.stringify(prev)===JSON.stringify(next)?prev:next);}).current;
  const viewabilityConfig=useRef({itemVisiblePercentThreshold:1}).current;
  const [reordering, setReordering] = useState(false);
  const [reorderHost,setReorderHost]=useState<string|null>(null);
  const [prefs, setPrefs] = useState<Preferences>(EMPTY_PREFS);
  const prefsRef = useRef(EMPTY_PREFS);
  const viewFilter: ProjectViewFilter = prefs.filter ?? "all";
  const withThreadsOnly = viewFilter === "with-threads";
  const setViewFilter = (next: ProjectViewFilter) => savePrefs(prev => ({ ...prev, filter: next }));
  const [loaded, setLoaded] = useState(false);
  const [newChat, setNewChat] = useState<{serverId:string;projectId:string|null;project:ProjectSummary|null} | null>(null);
  const [edit, setEdit] = useState<{ serverId: string; project: ProjectSummary; roots: string[] } | null>(null);
  const [menu, setMenu] = useState<ProjectEntry | null>(null);
  const [conversationMenu, setConversationMenu] = useState<{ serverId: string; conversation: ConversationRow } | null>(null);
  const [changingArchive, setChangingArchive] = useState(false);
  const [scheduledSheet,setScheduledSheet]=useState<{serverId:string;deviceId:string;epoch:number;conversation:ConversationRow}|null>(null);
  const scheduledHost=hosts.find(h=>h.profile.serverId===scheduledSheet?.serverId&&h.profile.deviceId===scheduledSheet.deviceId&&h.epoch===scheduledSheet.epoch);

  useEffect(() => {
    let live = true;
    void AsyncStorage.getItem(PREFS_KEY).then(raw => {
      if (!live) return;
      if (raw) {
        const value = JSON.parse(raw) as Preferences;
        if (Array.isArray(value.order) && value.expanded) {
          const restored=restorePreferences(value);
          prefsRef.current = restored;
          setPrefs(restored);
        }
      }
    }).catch(() => undefined).finally(() => { if (live) setLoaded(true); });
    return () => { live = false; };
  }, []);
  const savePrefs = (update: (prev: Preferences) => Preferences) => {
    const next = update(prefsRef.current);
    prefsRef.current = next;
    setPrefs(next);
    void AsyncStorage.setItem(PREFS_KEY, JSON.stringify(next)).catch(() => undefined);
  };

  const { data: recentlyAdded } = useQuery<AddedProject | null>({
    queryKey: ADDED_PROJECT_QUERY_KEY, enabled: false
  });
  const projectsQueries = useQueries({ queries: hosts.map(h => ({
    queryKey: ["projects", h.profile.serverId,h.profile.deviceId],
    enabled: Boolean(h.client&&screenActive),
    queryFn: ({signal}) => h.client!.listProjects(signal),
    staleTime:30_000,refetchInterval:screenActive?60_000:false
  })) });
  const filter=projectSearch(search,debouncedSearch);
  const searchMode=Boolean(filter.term);
  const errors:Array<{serverId:string;name:string;message:string}>=[];
  const descriptors:Array<{host:HostConnection;project:CachedProject;full:ProjectSummary|null;roots:string[];offline:boolean;groupKey:string}>=[];
  const hostProjects=new Map<string,CachedProject[]>();
  const parentByKey=new Map<string,string|null>();
  for(let i=0;i<hosts.length;i++){
    const h=hosts[i],pq=projectsQueries[i],serverId=h.profile.serverId;
    const cached=prefs.index[serverId]?.deviceId===h.profile.deviceId?prefs.index[serverId]:undefined;
    const live=pq.data?.projects;
    const projects:CachedProject[]=!h.client?[]:live
      ?live.map(p=>({id:p.id,name:p.name,pinned:p.pinned,parentId:null}))
      :cached?.projects??[];
    if(h.client&&live){
      const parents=deriveProjectParents(live);
      for(const project of projects)project.parentId=parents.get(project.id)??null;
    }
    hostProjects.set(serverId,projects);
    const roots=pq.data?.deviceProjectRoots??[];
    const offline=!h.client||pq.isError;
    if(!h.client||pq.isError)errors.push({serverId,name:h.profile.displayName,message:h.client?"Unreachable":"Pair again"});
    const available=new Set(projects.map(p=>p.id));
    for(const project of projects){
      const groupKey=layoutKey(h,project.id);
      parentByKey.set(groupKey,project.parentId&&available.has(project.parentId)?layoutKey(h,project.parentId):null);
      descriptors.push({host:h,project,full:live?.find(p=>p.id===project.id)??null,roots,offline,groupKey});
    }
  }
  const ids=descriptors.map(d=>d.groupKey).sort();
  const hierarchy=projectTree(mergeProjectOrder(prefs.order,ids).filter(key=>parentByKey.has(key)),parentByKey);
  const expanded=(key:string)=>prefs.expanded[key]!==false;
  const normalRows=visibleProjectTree(hierarchy,expanded);
  const normalKeys=new Set(normalRows.map(row=>row.key));
  const initialGroups=normalRows.slice(0,4).map(row=>row.key);
  const visible=new Set(visibleKeys??initialGroups);
  const reveal=(key:string)=>{const ancestors=projectAncestors(hierarchy,key);if(ancestors.some(id=>prefsRef.current.expanded[id]!==true))savePrefs(prev=>({...prev,expanded:{...prev.expanded,...Object.fromEntries(ancestors.map(id=>[id,true]))}}));};
  const added=recentlyAdded?descriptors.find(d=>d.host.profile.serverId===recentlyAdded.serverId&&d.project.id===recentlyAdded.projectId):undefined;
  const addedPath=added?JSON.stringify(projectAncestors(hierarchy,added.groupKey)):"";
  useEffect(()=>{
    if(!loaded||!added)return;
    reveal(added.groupKey);
    queryClient.setQueryData(ADDED_PROJECT_QUERY_KEY,null);
  },[loaded,recentlyAdded,addedPath,queryClient]);
  // Detach previous pages immediately. Only the network request is debounced.
  const scopes:Scope[]=filter.pending?[]:searchMode?hosts.filter(h=>h.client).map(host=>{
    const allOnHost=filter.matches(host.profile.displayName);
    return {
      key:scopeKey(host,allOnHost?"search-host":"search",filter.term),
      host,groupKey:resourceKey(host.profile.serverId,"search"),q:allOnHost?undefined:filter.term
    };
  }):hosts.filter(h=>h.client).flatMap(host=>[
    ...descriptors.filter(d=>d.host===host).map(d=>({key:scopeKey(host,"project:"+d.project.id),host,projectId:d.project.id,groupKey:d.groupKey})),
    {key:scopeKey(host,"unassigned"),host,unassigned:true,groupKey:unassignedKey(host)}
  ]);
  const activeReorderServer=hosts.find(h=>h.profile.serverId===reorderHost)?.profile.serverId??hosts[0]?.profile.serverId;
  const requests=scopes.flatMap(scope=>[undefined,...(pageCursors[scope.key]??[])].map((cursor,index)=>({scope,cursor,index})));
  // First pages of the groups on screen: the only ones polled every period.
  const shownPages=new Set<number>();
  const pages=useQueries({queries:requests.map(({scope,cursor,index},position)=>{
    const hostIndex=hosts.findIndex(h=>h===scope.host);
    const hostQuery=hostIndex>=0?projectsQueries[hostIndex]:undefined;
    const hostOffline=Boolean(hostQuery?.isError);
    const hostReady=Boolean(hostQuery?.isSuccess);
    const scopeExpanded=scope.unassigned?prefs.expanded[scope.groupKey]===true:normalKeys.has(scope.groupKey)&&expanded(scope.groupKey);
    const enabled=Boolean(scope.host.client&&screenActive&&loaded&&!hostOffline&&(reordering
      ?scope.host.profile.serverId===activeReorderServer&&scopeExpanded
      :searchMode||(withThreadsOnly&&index===0&&hostReady)||visible.has(scope.groupKey)&&scopeExpanded));
    const shown=visible.has(scope.groupKey)&&scopeExpanded;
    if(enabled&&shown&&index===0&&!searchMode&&!reordering)shownPages.add(position);
    return {queryKey:["conversations",scope.host.profile.serverId,scope.host.profile.deviceId,"navigation",scope.key,cursor??"first"],
      enabled,queryFn:({signal}:{signal:AbortSignal})=>scope.host.client!.listNavigation({limit:PAGE_SIZE,cursor,projectId:scope.projectId,unassigned:scope.unassigned,archived:false,q:scope.q,signal}),
      retry:hostOffline?0:2,retryDelay:(attempt:number)=>Math.min(2000,600*(attempt+1)),
      ...projectPagePolicy({index,enabled,shown,searching:searchMode,reordering,withThreadsOnly})};
  })});
  const shownSignature=JSON.stringify([...shownPages].map(i=>requests[i].scope.key));
  const previousShown=useRef<ReadonlySet<string>>(new Set());
  // An always-enabled with-threads page does not refetch merely by scrolling into view.
  useEffect(()=>{
    const current=[...shownPages].map(i=>({key:requests[i].scope.key,dataUpdatedAt:pages[i].dataUpdatedAt,refetch:pages[i].refetch}));
    const stale=new Set(newlyShownStale(previousShown.current,current));
    previousShown.current=new Set(current.map(page=>page.key));
    for(const page of current)if(stale.has(page.key))void page.refetch({cancelRefetch:false});
  },[shownSignature]);
  const activityQueries=useQueries({queries:hosts.map(host=>activityQuery(host,screenActive&&!reordering))});
  const activityRows=new Map<string,ConversationRow[]>();
  const activityByHost=new Map<string,Map<string,ConversationRow>>();
  const unconfirmed=new Set<string>();
  hosts.forEach(({profile,client},i)=>{
    const query=activityQueries[i];
    const sections=threadSections(profile.serverId,Boolean(client),query,getReadSeq);
    if(sections)activityByHost.set(profile.serverId,new Map(query.data!.conversations.map(row=>[row.conversationId,row])));
    else if(!reordering)unconfirmed.add(profile.serverId);
    const display=sections??threadSectionsForDisplay(profile.serverId,Boolean(client),query,getReadSeq);
    if(display)activityRows.set(profile.serverId,[...display.attention,...display.unread,...display.running]);
  });
  const pageData=new Map<string,{items:Map<string,ConversationRow>;last:NavigationPage|undefined;loading:boolean;error:boolean;fetched:boolean}>();
  requests.forEach(({scope},i)=>{
    let entry=pageData.get(scope.key);
    if(!entry){entry={items:new Map(),last:undefined,loading:false,error:false,fetched:false};pageData.set(scope.key,entry);}
    const query=pages[i];
    if(query.data){for(const row of query.data.conversations)entry.items.set(row.conversationId,row);entry.last=query.data;entry.fetched=true;}
    entry.loading||=query.isFetching&&!query.data;entry.error||=query.isError&&!query.data;
  });
  const scopeInfo=(key:string)=>pageData.get(key);
  const loadMore=(key:string)=>{
    const page=scopeInfo(key),cursor=page?.last?.nextCursor;
    if(!cursor||page?.loading)return;
    setPageCursors(prev=>({...prev,[key]:[...new Set([...(prev[key]??[]),cursor])]}));
  };
  useEffect(()=>{
    if(!reordering||!screenActive||!loaded)return;
    const pending:Array<[string,string]>=[];
    for(const scope of scopes){
      if(scope.host.profile.serverId!==activeReorderServer)continue;
      const scopeExpanded=scope.unassigned?prefs.expanded[scope.groupKey]===true:normalKeys.has(scope.groupKey)&&expanded(scope.groupKey);
      if(!scopeExpanded)continue;
      const info=scopeInfo(scope.key);
      const cursor=info?.last?.nextCursor;
      const seen=pageCursors[scope.key]??[];
      if(cursor&&!info?.loading&&!info?.error&&!seen.includes(cursor)&&seen.length<20){
        pending.push([scope.key,cursor]);
      }
    }
    if(!pending.length)return;
    const timer=setTimeout(()=>{
      setPageCursors(prev=>{
        let next:typeof prev|null=null;
        for(const [key,cursor] of pending){
          const existing=prev[key]??[];
          if(existing.includes(cursor)||existing.length>=20)continue;
          next={...(next??prev),[key]:[...existing,cursor]};
        }
        return next??prev;
      });
    },0);
    return ()=>clearTimeout(timer);
  },[reordering,screenActive,loaded,activeReorderServer,pages,pageCursors,prefs.expanded]);
  // All currently interesting activity is read independently of visible history pages.
  const activityFor=(serverId:string,row:ConversationRow):ConversationRow=>{
    const activity=activityByHost.get(serverId);
    if(!activity||row.archivedAt)return row;
    const live=activity.get(row.conversationId);
    // Activity leaves out Bot Threads that only run, so their own row is the evidence.
    return live?{...row,lastMessageAt:live.lastMessageAt??row.lastMessageAt,pendingApprovalCount:live.pendingApprovalCount,pendingQuestionCount:live.pendingQuestionCount,hasFailedTurn:live.hasFailedTurn,activeTurn:live.activeTurn,activityBucket:live.activityBucket,latestSeq:Math.max(row.latestSeq??0,live.latestSeq??0)}:row.botId?row:{...row,pendingApprovalCount:0,pendingQuestionCount:0,hasFailedTurn:false,activeTurn:null,activityBucket:null};
  };
  const entries:ProjectEntry[]=[];
  const unassignedGroups:Array<{key:string;scopeKey:string;host:HostConnection;rows:ConversationRow[];offline:boolean}>=[];
  const nextIndex:Record<string,CachedIndex>={};
  hosts.forEach((host,i)=>{
    if(!host.client)return;
    const serverId=host.profile.serverId,pq=projectsQueries[i];
    const projects=hostProjects.get(serverId)??[];
    const cached=prefs.index[serverId]?.deviceId===host.profile.deviceId?prefs.index[serverId]:undefined;
    const offline=pq.isError;
    const grouped=new Map<string,ConversationRow[]>();
    const loose:ConversationRow[]=[];
    const push=(row:ConversationRow)=>{
      const projectId=row.project?.id;
      if(projectId&&projects.some(p=>p.id===projectId)){const list=grouped.get(projectId)??[];list.push(activityFor(serverId,row));grouped.set(projectId,list);}
      else loose.push(activityFor(serverId,row));
    };
    if(searchMode){
      const scope=scopes.find(s=>s.host===host);
      if(scope)for(const row of scopeInfo(scope.key)?.items.values()??[])push(row);
    }else {
      for(const descriptor of descriptors.filter(d=>d.host===host)){
        const key=scopeKey(host,"project:"+descriptor.project.id);
        const data=scopeInfo(key);
        const rows=data?.fetched?[...data.items.values()]:(cached?.conversations??[]).filter(c=>c.project?.id===descriptor.project.id).slice(0,PAGE_SIZE);
        for(const row of rows)push(row);
      }
      const key=scopeKey(host,"unassigned");
      const data=scopeInfo(key);
      for(const row of data?.fetched?[...data.items.values()]:(cached?.conversations??[]).filter(c=>!c.project||!projects.some(p=>p.id===c.project?.id)).slice(0,PAGE_SIZE))push(row);
    }
    for(const descriptor of descriptors.filter(d=>d.host===host)){
      const sortedRows=sortBySavedOrder((grouped.get(descriptor.project.id)??[]).sort(compareNewest),prefs.threadOrder[descriptor.groupKey],r=>r.conversationId);
      entries.push({key:descriptor.groupKey,serverId,projectId:descriptor.project.id,project:descriptor.full,name:descriptor.project.name,pinned:Boolean(descriptor.project.pinned),host:host.profile.displayName,
        offline,roots:descriptor.roots,conversations:sortedRows,scopeKey:scopeKey(host,"project:"+descriptor.project.id)});
    }
    const uKey=unassignedKey(host);
    unassignedGroups.push({key:uKey,scopeKey:scopeKey(host,"unassigned"),host,
      rows:sortBySavedOrder(loose.sort(compareNewest),prefs.threadOrder[uKey],r=>r.conversationId),offline});
    // Retain only bounded navigation metadata; no response bodies, paths, or active state.
    if(!searchMode){
      const metadata=(row:ConversationRow):ConversationRow=>({conversationId:row.conversationId,title:row.title??row.firstUserMessagePreview?.slice(0,72)??null,createdAt:row.createdAt,project:row.project,archivedAt:row.archivedAt,scheduledTaskCount:row.scheduledTaskCount,pinned:row.pinned,botId:row.botId});
      nextIndex[serverId]={deviceId:host.profile.deviceId,projects:projects.map(p=>({id:p.id,name:p.name,pinned:p.pinned,parentId:p.parentId??null})),conversations:[...grouped.values()].flatMap(rows=>rows.slice(0,PAGE_SIZE).map(metadata)).concat(loose.slice(0,PAGE_SIZE).map(metadata))};
    }else if(cached)nextIndex[serverId]=cached;
  });
  const indexSignature=JSON.stringify(nextIndex);
  useEffect(()=>{
    if(!loaded)return;
    if(JSON.stringify(prefsRef.current.index)!==indexSignature)savePrefs(prev=>({...prev,index:JSON.parse(indexSignature) as Record<string,CachedIndex>}));
  },[loaded,indexSignature]);
  const idsSignature = JSON.stringify(ids);
  useEffect(() => {
    if (!loaded) return;
    const next = mergeProjectOrder(prefsRef.current.order, JSON.parse(idsSignature) as string[]);
    if (next.length !== prefsRef.current.order.length) savePrefs(prev => ({ ...prev, order: next }));
  }, [loaded, idsSignature]);
  const byId = new Map(entries.map(e=>[e.key,e]));
  const selectedEntry=selectedConversation?entries.find(e=>e.serverId===selectedConversation.serverId&&e.conversations.some(c=>c.conversationId===selectedConversation.conversationId)):undefined;
  const selectedKey=selectedEntry?.key??null;
  const selectedPath=selectedKey?JSON.stringify(projectAncestors(hierarchy,selectedKey)):"";
  useEffect(()=>{if(loaded&&selectedKey)reveal(selectedKey);},[loaded,selectedConversation?.serverId,selectedConversation?.conversationId,selectedPath]);
  const title = (c: ConversationRow) => conversationDisplayName(c, t("untitledConversation"));
  const kind=(serverId:string,c:ConversationRow)=>classifyThreadActivity(c,(c.latestSeq??0)>getReadSeq(serverId,c.conversationId));
  const activityCounts=new Map<string,number>();
  for(const [serverId,rows] of activityRows)for(const c of rows)if(c.project&&kind(serverId,c)==="attention"){const host=hosts.find(h=>h.profile.serverId===serverId);if(host){for(const key of projectAncestors(hierarchy,layoutKey(host,c.project.id)))activityCounts.set(key,(activityCounts.get(key)??0)+1);}}
  const loading = !loaded || projectsQueries.some(x => x.isLoading);
  const refresh = async () => {setRefreshing(true);try{await Promise.all(hosts.filter(h=>h.client).flatMap(h=>[queryClient.invalidateQueries({queryKey:["projects",h.profile.serverId]}),queryClient.invalidateQueries({queryKey:["conversations",h.profile.serverId]})]));}finally{setRefreshing(false);}};
  const matches=searchMode||withThreadsOnly?new Set(entries.filter(e=>
    withThreadsOnly?e.pinned||e.conversations.length>0:
    filter.matches(e.name)||filter.matches(e.host)||e.conversations.length>0
  ).map(e=>e.key)):undefined;
  const shownRows=visibleProjectTree(hierarchy,expanded,matches);
  const reorderHosts=hosts.filter(h=>entries.some(e=>e.serverId===h.profile.serverId)||unassignedGroups.some(g=>g.host.profile.serverId===h.profile.serverId&&g.rows.length>0));
  const reorderServer=reorderHosts.find(h=>h.profile.serverId===reorderHost)?.profile.serverId??reorderHosts[0]?.profile.serverId;
  const reorderThreadMeta=new Map<string,{groupKey:string;conversationId:string;siblingIds:string[]}>();
  const reorderItems:Array<{key:string;parentKey:string|null;depth:number;name:string;kind:"project"|"thread"|"section"}>=[];
  for(const row of hierarchy){
    const entry=byId.get(row.key);
    if(!entry||entry.serverId!==reorderServer)continue;
    reorderItems.push({...row,name:entry.name,kind:"project"});
    if(prefs.expanded[row.key]!==false){
      const siblingIds=entry.conversations.map(c=>c.conversationId);
      for(const c of entry.conversations){
        const tKey=threadOrderKey(entry.key,c.conversationId);
        reorderThreadMeta.set(tKey,{groupKey:entry.key,conversationId:c.conversationId,siblingIds});
        reorderItems.push({key:tKey,parentKey:entry.key,depth:row.depth+1,name:title(c),kind:"thread"});
      }
    }
  }
  const reorderUnassigned=unassignedGroups.find(g=>g.host.profile.serverId===reorderServer&&g.rows.length>0);
  if(reorderUnassigned&&prefs.expanded[reorderUnassigned.key]===true){
    reorderItems.push({key:reorderUnassigned.key,parentKey:null,depth:0,name:t("otherConversations"),kind:"section"});
    const siblingIds=reorderUnassigned.rows.map(c=>c.conversationId);
    for(const c of reorderUnassigned.rows){
      const tKey=threadOrderKey(reorderUnassigned.key,c.conversationId);
      reorderThreadMeta.set(tKey,{groupKey:reorderUnassigned.key,conversationId:c.conversationId,siblingIds});
      reorderItems.push({key:tKey,parentKey:reorderUnassigned.key,depth:1,name:title(c),kind:"thread"});
    }
  }
  const move = (key: string, target: string) => {
    const threadSource=reorderThreadMeta.get(key),threadTarget=reorderThreadMeta.get(target);
    if(threadSource||threadTarget){
      if(!threadSource||!threadTarget||threadSource.groupKey!==threadTarget.groupKey)return;
      savePrefs(prev=>({
        ...prev,
        threadOrder:{
          ...prev.threadOrder,
          [threadSource.groupKey]:moveProject(
            mergeProjectOrder(threadSource.siblingIds,prev.threadOrder[threadSource.groupKey]??[]),
            threadSource.conversationId,
            threadTarget.conversationId
          )
        }
      }));
      return;
    }
    const source=hierarchy.find(row=>row.key===key),destination=hierarchy.find(row=>row.key===target);
    if(!source||!destination||source.parentKey!==destination.parentKey||entries.find(e=>e.key===key)?.serverId!==entries.find(e=>e.key===target)?.serverId)return;
    savePrefs(prev => ({ ...prev, order: moveProject(mergeProjectOrder(prev.order, ids), key, target) }));
  };
  const pageControlFor=(key:string,offline:boolean,hasRows:boolean)=>{
    const info=scopeInfo(key);
    return projectPageControl({offline,hasRows,loading:Boolean(info?.loading),error:Boolean(info?.error),hasNext:Boolean(info?.last?.nextCursor)});
  };
  const listItems=buildProjectListItems(hosts.map(h=>{
    const serverId=h.profile.serverId;
    const error=errors.find(e=>e.serverId===serverId);
    const unknown=unconfirmed.has(serverId);
    const hostLoading=Boolean(projectsQueries[hosts.indexOf(h)]?.isLoading);
    const showHeader=hosts.length!==1||Boolean(error)||unknown||hostLoading;
    const projectInputs=shownRows.flatMap(row=>{
      const e=byId.get(row.key);
      if(!e||e.serverId!==serverId)return [];
      return [{
        key:row.key,
        parentKey:row.parentKey,
        depth:row.depth,
        serverId:e.serverId,
        projectId:e.projectId,
        scopeKey:e.scopeKey,
        offline:e.offline,
        expanded:searchMode||prefs.expanded[row.key]!==false,
        conversations:e.conversations,
        pageControl:pageControlFor(e.scopeKey,e.offline,e.conversations.length>0)
      }];
    });
    const unassignedInputs=unassignedGroups
      .filter(g=>g.host.profile.serverId===serverId&&(searchMode?g.rows.length>0:!withThreadsOnly))
      .map(g=>({
        key:g.key,
        serverId:g.host.profile.serverId,
        scopeKey:g.scopeKey,
        offline:g.offline,
        expanded:searchMode||prefs.expanded[g.key]===true,
        conversations:g.rows,
        pageControl:pageControlFor(g.scopeKey,g.offline,g.rows.length>0)
      }));
    const searchScopeInputs=searchMode?scopes
      .filter(scope=>scope.host.profile.serverId===serverId)
      .map(scope=>({
        scopeKey:scope.key,
        serverId,
        offline:errors.some(e=>e.serverId===serverId),
        pageControl:pageControlFor(scope.key,errors.some(e=>e.serverId===serverId),Boolean(scopeInfo(scope.key)?.items.size))
      })):[];
    return {
      serverId,
      deviceId:h.profile.deviceId,
      showHeader,
      projects:projectInputs,
      unassigned:unassignedInputs,
      searchScopes:searchScopeInputs
    };
  }),{searchMode});
  const icon = (label: string, action: () => void, child: React.ReactNode, disabled = false, size?: ViewStyle, selected?: boolean) => <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, selected }} onPress={action} disabled={disabled} style={[styles.action, size, { opacity: disabled ? 0.35 : 1 }]}>{child}</Pressable>;
  const changeArchive = async () => {
    if (!conversationMenu || changingArchive) return;
    const { serverId, conversation } = conversationMenu;
    const client = hosts.find(h => h.profile.serverId === serverId)?.client;
    if (!client) return;
    setChangingArchive(true);
    try {
      const latest = await client.getConversation(conversation.conversationId);
      if (!latest.archivedAt && (latest.activeTurn?.status === "running" || latest.pendingApprovalCount > 0 || latest.pendingQuestionCount > 0)) {
        Alert.alert("Conversation is active", "Wait until the work and pending requests are finished before archiving.");
        return;
      }
      await client.patchConversation(conversation.conversationId, { expectedRevision: latest.attrRevision, archived: !latest.archivedAt });
      setConversationMenu(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["conversations", serverId] }),
        queryClient.invalidateQueries({ queryKey: ["snapshot", serverId, conversation.conversationId] })
      ]);
    } catch (error) {
      Alert.alert("Could not update archive", error instanceof Error ? error.message : String(error));
    } finally {
      setChangingArchive(false);
    }
  };
  const pinProject = async (entry: ProjectEntry) => {
    setMenu(null);
    const host = hosts.find(h => h.profile.serverId === entry.serverId);
    if (!host?.client) return;
    try {
      await host.client.updateProject(entry.projectId, { pinned: !entry.pinned });
    } catch (error) {
      Alert.alert(L("ピン留めを変更できませんでした","Could not update pin"), error instanceof Error ? error.message : String(error));
    }
    await queryClient.invalidateQueries({ queryKey: ["projects", entry.serverId] });
  };
  const deleteThread = () => {
    if (!conversationMenu || changingArchive) return;
    const {serverId, conversation} = conversationMenu;
    const client = hosts.find(h => h.profile.serverId === serverId)?.client;
    if (!client) return;
    Alert.alert(
      L("スレッドを削除", "Delete thread"),
      L("このスレッドのNexus履歴を削除します。分岐先の履歴、プロジェクトのファイル、AIプロバイダーの履歴は残ります。", "Delete this thread's Nexus history? Forks, project files and native provider history remain."),
      [
        {text:L("キャンセル","Cancel"),style:"cancel"},
        {text:L("削除","Delete"),style:"destructive",onPress:()=>void (async()=>{
          setChangingArchive(true);
          try {
            const latest=await client.getConversation(conversation.conversationId);
            await client.deleteConversation(conversation.conversationId,latest.attrRevision);
            setConversationMenu(null);
            queryClient.removeQueries({queryKey:["snapshot",serverId,conversation.conversationId]});
            await queryClient.invalidateQueries({queryKey:["conversations",serverId]});
          } catch(error) {
            Alert.alert(L("削除できませんでした","Could not delete thread"),error instanceof Error?error.message:String(error));
          } finally { setChangingArchive(false); }
        })()}
      ]
    );
  };
  const row = (serverId: string, c: ConversationRow, offline: boolean, depth=0) => {
    const bucket=kind(serverId,c);
    const s={attention:bucket==="attention",running:bucket==="running",unread:bucket==="unread"};
    const selected = selectedConversation?.serverId === serverId && selectedConversation.conversationId === c.conversationId;
    const draft=hasDraft(serverId,c.conversationId);
    const updated=c.lastMessageAt?formatListTime(c.lastMessageAt):"";
    const label = [title(c), c.botId?"Bot":"", updated, c.backend?BACKEND_LABELS[c.backend]?.full:"", draft?L("書きかけ","Draft"):"", (c.scheduledTaskCount??0)>0?"Scheduled tasks":"", s.attention ? L("要対応","Needs attention") : "", s.running ? L("実行中","Running") : "", s.unread ? L("未読","Unread") : ""].filter(Boolean).join(", ");
    return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }} onPress={() => onSelectConversation({serverId, conversationId:c.conversationId})} onLongPress={()=>{if(!offline)setConversationMenu({serverId,conversation:c});}} style={({pressed}) => [styles.conversation, { paddingLeft:34+Math.min(depth,3)*12, backgroundColor: selected ? colors.accent.soft : pressed ? colors.bg.pressed : colors.bg.canvas }]}>
      {c.backend?<BackendIcon backend={c.backend} size={14} decorative/>:null}
      {c.botId?<Bot size={14} color={colors.fg.secondary}/>:null}
      {(c.scheduledTaskCount??0)>0?<Clock size={14} color={colors.fg.secondary}/>:null}
      {c.pinned ? <Pin size={12} color={colors.fg.secondary}/> : null}
      <Text numberOfLines={1} style={{ flex:1, fontSize:14, color:offline ? colors.fg.muted : colors.fg.primary, fontWeight:s.unread?"600":"400" }}>{title(c)}</Text>
      {updated?<Text style={[styles.updated,{color:colors.fg.muted}]}>{updated}</Text>:null}
      <View style={{width:20,alignItems:"center",justifyContent:"center"}}>
        {s.attention?<CircleAlert size={15} color={c.hasFailedTurn?colors.status.danger:colors.status.attention}/>:s.running?<ActivityIndicator size="small" color={colors.status.running}/>:s.unread?<View style={[styles.dot,{backgroundColor:colors.accent.solid}]}/>:draft?<Pencil size={14} color={colors.fg.muted}/>:null}
      </View>
      {icon("Conversation actions",()=>setConversationMenu({serverId,conversation:c}),<MoreHorizontal size={16} color={colors.fg.muted}/>,offline,styles.rowAction)}
    </Pressable>;
  };

  return <View style={{flex:1,backgroundColor:colors.bg.canvas}}>
    <View style={[styles.toolbar,{borderBottomColor:colors.border.subtle}]}>
      <View style={[styles.search,{backgroundColor:colors.bg.subtle,borderRadius:radius.sm}]}>
        <Search size={16} color={colors.fg.muted}/>
        <TextInput style={{flex:1,minWidth:0,color:colors.fg.primary,fontSize:14,minHeight:40,paddingVertical:0}} value={search} onChangeText={setSearch} placeholder={t("searchProjects")} placeholderTextColor={colors.fg.muted} accessibilityLabel={t("searchProjects")}/>
      </View>
      {icon(L("スレッドありとピン留めのみ表示","Show only projects with threads or pinned"),()=>setViewFilter(withThreadsOnly?"all":"with-threads"),<View><ListFilter size={18} color={withThreadsOnly?colors.accent.text:colors.fg.secondary}/>{withThreadsOnly?<View style={[styles.onDot,{backgroundColor:colors.accent.text,borderColor:colors.bg.canvas}]}/>:null}</View>,false,undefined,withThreadsOnly)}
      {icon(L("並び替え","Reorder projects"),()=>{setReordering(v=>!v);setSearch("");},<ListOrdered size={18} color={reordering?colors.accent.text:colors.fg.secondary}/>)}
    </View>
    {reordering?<View style={[styles.filter,{borderBottomColor:colors.border.subtle}]}><Text style={{flex:1,color:colors.fg.secondary,fontSize:13}}>{L("ハンドルをドラッグして並び替え","Drag the handles to reorder")}</Text><Pressable onPress={()=>setReordering(false)} style={styles.filterAction}><Text style={{color:colors.accent.text,fontWeight:"600"}}>{L("完了","Done")}</Text></Pressable></View>:null}
    {reordering ? <>
      {reorderHosts.length>1&&reorderServer?<ScreenTabs compact tabs={reorderHosts.map(h=>({id:h.profile.serverId,label:h.profile.displayName}))} value={reorderServer} onChange={setReorderHost}/>:null}
      <ProjectReorderList key={reorderServer??"none"} items={reorderItems} onMove={move}/>
    </> : <FlatList
      keyboardShouldPersistTaps="handled"
      data={listItems}
      // Android's default removeClippedSubviews=true detaches/overlaps visible cells
      // when archiving threads or toggling nested project groups.
      removeClippedSubviews={false}
      keyExtractor={item=>item.key}
      onViewableItemsChanged={onViewableItemsChanged}
      viewabilityConfig={viewabilityConfig}
      initialNumToRender={16}
      windowSize={7}
      contentContainerStyle={{paddingBottom:80}}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={()=>void refresh()}/>}
      ListEmptyComponent={<Text style={{padding:16,color:colors.fg.secondary}}>{loading?L("取得中","Loading…"):L("ホストを追加してください。","Add a host in Settings.")}</Text>}
      renderItem={({item})=>{
        const renderPageControl=(key:string,control:Exclude<ProjectListPageControl,null>)=>{
          if(control==="loading")return <View style={[styles.loadMore,{backgroundColor:colors.bg.canvas}]}><ActivityIndicator style={{alignSelf:"flex-start"}} color={colors.fg.secondary}/></View>;
          if(control==="retry")return <Pressable accessibilityRole="button" style={[styles.loadMore,{backgroundColor:colors.bg.canvas}]} onPress={()=>{for(let i=0;i<requests.length;i++)if(requests[i].scope.key===key)void pages[i].refetch();}}><Text style={{color:colors.status.attention,fontSize:12}}>Could not load · Retry</Text></Pressable>;
          const disabled=control==="disabled-more";
          return <Pressable accessibilityRole="button" disabled={disabled} accessibilityState={{disabled}} style={[styles.loadMore,{backgroundColor:colors.bg.canvas}]} onPress={()=>loadMore(key)}><Text style={{color:disabled?colors.fg.muted:colors.accent.text,fontSize:12}}>Load more</Text></Pressable>;
        };
        if(item.kind==="host"){
          const host=hosts.find(h=>h.profile.serverId===item.serverId);
          if(!host)return null;
          const error=errors.find(e=>e.serverId===item.serverId);
          const unknown=unconfirmed.has(host.profile.serverId);
          const hostLoading=Boolean(projectsQueries[hosts.indexOf(host)]?.isLoading);
          return <View style={[styles.hostHeading,{backgroundColor:colors.bg.canvas,borderBottomColor:colors.border.subtle}]}>
            <Text numberOfLines={1} style={{flex:1,color:colors.fg.secondary,fontWeight:"600",fontSize:13}}>{host.profile.displayName}</Text>
            <Text numberOfLines={1} style={{color:error||unknown?colors.status.attention:colors.fg.muted,fontSize:12}}>{error?.message??(unknown?L("状態未確認","Unconfirmed"):hostLoading?L("確認中","Checking"):"")}</Text>
          </View>;
        }
        if(item.kind==="search-more"||item.kind==="load-more"){
          return renderPageControl(item.scopeKey,item.control);
        }
        if(item.kind==="conversation"){
          return row(item.serverId,item.conversation,item.offline,item.depth);
        }
        if(item.kind==="unassigned"){
          const group=unassignedGroups.find(g=>g.key===item.groupKey);
          if(!group)return null;
          const expanded=searchMode||prefs.expanded[group.key]===true;
          const count=(activityRows.get(group.host.profile.serverId)??[]).filter(c=>!c.project&&kind(group.host.profile.serverId,c)==="attention").length;
          return <View style={[styles.project,{backgroundColor:colors.bg.canvas,borderBottomColor:colors.border.subtle}]}>
            <Pressable onPress={()=>savePrefs(prev=>({...prev,expanded:{...prev.expanded,[group.key]:prev.expanded[group.key]!==true}}))} disabled={searchMode} accessibilityRole="button" accessibilityLabel={`${expanded?"Collapse":"Expand"} ${t("otherConversations")}`} accessibilityState={{expanded,disabled:searchMode}} style={{flex:1,flexDirection:"row",alignItems:"center"}}>
              <View style={styles.projectToggle}>{expanded?<ChevronDown size={14} color={colors.fg.secondary}/>:<ChevronRight size={14} color={colors.fg.secondary}/>}</View>
              <View style={styles.projectTitle}>
                <Text style={{flex:1,minWidth:0,color:colors.fg.primary,fontWeight:"600",fontSize:15}}>{t("otherConversations")}</Text>
                {count&&!expanded?<Text style={{fontSize:12,color:colors.status.attention}}>{L("要対応","Action")} {count}</Text>:null}
              </View>
            </Pressable>
            {expanded&&!searchMode?icon(`${t("newConversation")}: ${t("otherConversations")}`,()=>setNewChat({serverId:group.host.profile.serverId,projectId:null,project:null}),<Plus size={19} color={colors.fg.primary}/>,group.offline||!group.host.client):null}
          </View>;
        }
        const key=item.groupKey,e=byId.get(key);
        if(!e)return null;
        const depth=item.depth;
        const expanded=searchMode||prefs.expanded[key]!==false;
        const count=activityCounts.get(key)??0;
        return <View style={[styles.project,{paddingLeft:12+Math.min(depth,3)*12,backgroundColor:colors.bg.canvas,borderBottomColor:colors.border.subtle}]}>
          <Pressable onPress={()=>savePrefs(prev=>({...prev,expanded:{...prev.expanded,[key]:!(prev.expanded[key]!==false)}}))} disabled={searchMode} accessibilityRole="button" accessibilityLabel={`${expanded?"Collapse":"Expand"} ${e.name}`} accessibilityState={{expanded,disabled:searchMode}} style={styles.projectToggle}>
            {expanded?<ChevronDown size={14} color={colors.fg.secondary}/>:<ChevronRight size={14} color={colors.fg.secondary}/>}
          </Pressable>
          <Pressable onPress={()=>onOpenProject({serverId:e.serverId,projectId:e.projectId,name:e.name})} onLongPress={()=>!e.offline&&setMenu(e)} accessibilityRole="button" accessibilityLabel={`Open project ${e.name}${e.pinned?L("、ピン留め",", pinned"):""}`} style={styles.projectTitle}>
            {(()=>{
              const host=hosts.find(h=>h.profile.serverId===e.serverId);
              const rootId=e.project?.roots.find(r=>r.isPrimary)?.rootId??e.project?.roots[0]?.rootId;
              return (
                <ProjectIcon
                  client={host?.client??null}
                  scope={host?{serverId:host.profile.serverId,deviceId:host.profile.deviceId}:null}
                  projectId={e.projectId}
                  rootId={rootId}
                  iconPath={e.project?.iconPath}
                  size={20}
                />
              );
            })()}
            <Text numberOfLines={1} style={{flex:1,minWidth:0,color:e.offline?colors.fg.muted:colors.fg.primary,fontWeight:"600",fontSize:15}}>{e.name}</Text>
            {e.pinned?<Pin size={12} color={colors.fg.secondary}/>:null}
            {count&&!expanded?<Text style={{fontSize:12,color:colors.status.attention}}>{L("要対応","Action")} {count}</Text>:null}
          </Pressable>
          {expanded?icon(t("newConversation")+": "+e.name,()=>setNewChat(e),<Plus size={19} color={colors.fg.primary}/>,e.offline||!e.project):null}
          {expanded?icon(L("プロジェクト操作","Project actions")+": "+e.name,()=>setMenu(e),<MoreHorizontal size={18} color={colors.fg.secondary}/>,e.offline||!e.project):null}
        </View>;
      }}
    /> }
    {!reordering?<Pressable accessibilityRole="button" accessibilityLabel={t("projectAdd")} onPress={()=>router.push("/project-add")} style={[styles.fab,{backgroundColor:colors.accent.solid}]}><Plus size={24} color={colors.fg.onAccent}/></Pressable>:null}
    {newChat?<HostScope serverId={newChat.serverId}><NewConversationSheet projects={newChat.project?[newChat.project]:[]} initialProjectId={newChat.projectId} fixedUnassigned={newChat.projectId===null} onClose={()=>setNewChat(null)} onCreated={created=>{ const target=newChat;const host=hosts.find(h=>h.profile.serverId===target.serverId);if(host)reveal(layoutKey(host,target.projectId));setNewChat(null);onSelectConversation({serverId:target.serverId,conversationId:created.conversationId}); }}/></HostScope>:null}
    {edit?<HostScope serverId={edit.serverId}><ProjectSheet project={edit.project} allowedRoots={edit.roots} onClose={()=>setEdit(null)}/></HostScope>:null}
    {scheduledSheet&&scheduledHost?.client?<ScheduledTasksSheet key={JSON.stringify([scheduledSheet.serverId,scheduledSheet.deviceId,scheduledSheet.epoch])} client={scheduledHost.client} serverId={scheduledSheet.serverId} deviceId={scheduledSheet.deviceId} conversation={{id:scheduledSheet.conversation.conversationId,title:title(scheduledSheet.conversation)}} allowCreate={!scheduledSheet.conversation.archivedAt} onClose={()=>setScheduledSheet(null)}/>:null}
    {conversationMenu?<BottomSheetModal visible title={title(conversationMenu.conversation)} onClose={()=>setConversationMenu(null)}>
      <Pressable accessibilityRole="button" style={[styles.menuRow,{flexDirection:"row",alignItems:"center",gap:12}]} onPress={()=>{const host=hosts.find(h=>h.profile.serverId===conversationMenu.serverId&&h.client);if(host)setScheduledSheet({...conversationMenu,deviceId:host.profile.deviceId,epoch:host.epoch});setConversationMenu(null);}}>
        <Clock size={17} color={colors.fg.secondary}/>
        <Text style={{color:colors.fg.primary}}>Scheduled Tasks{(conversationMenu.conversation.scheduledTaskCount??0)>0?" · "+conversationMenu.conversation.scheduledTaskCount:""}</Text>
      </Pressable>
      <Pressable disabled={changingArchive} accessibilityRole="button" style={[styles.menuRow,{flexDirection:"row",alignItems:"center",gap:12}]} onPress={()=>void changeArchive()}>
        <Archive size={17} color={colors.fg.secondary}/>
        <Text style={{color:colors.fg.primary}}>{conversationMenu.conversation.archivedAt?"Unarchive":"Archive"}</Text>
        {changingArchive?<ActivityIndicator color={colors.fg.secondary}/>:null}
      </Pressable>
      {!conversationMenu.conversation.conversationId.startsWith("system:")?<Pressable disabled={changingArchive} accessibilityRole="button" style={[styles.menuRow,{flexDirection:"row",alignItems:"center",gap:12}]} onPress={deleteThread}>
        <Trash2 size={17} color={colors.fg.secondary}/>
        <Text style={{color:colors.fg.primary}}>{L("スレッドを削除","Delete thread")}</Text>
      </Pressable>:null}
    </BottomSheetModal>:null}
    {menu?<BottomSheetModal visible title={menu.name} onClose={()=>setMenu(null)}>
      <Pressable accessibilityRole="button" style={styles.menuRow} onPress={()=>{setNewChat(menu);setMenu(null);}}><Text style={{color:colors.fg.primary}}>{t("newConversation")}</Text></Pressable>
      {menu.project?.pinned!==undefined?<Pressable accessibilityRole="button" style={styles.menuRow} onPress={()=>void pinProject(menu)}><Text style={{color:colors.fg.primary}}>{menu.pinned?L("ピン留めを外す","Unpin"):L("ピン留め","Pin")}</Text></Pressable>:null}
      <Pressable accessibilityRole="button" style={styles.menuRow} onPress={()=>{const e=menu;setMenu(null);onOpenProjectFiles({serverId:e.serverId,projectId:e.projectId});}}><Text style={{color:colors.fg.primary}}>{L("ファイルを開く","Open files")}</Text></Pressable>
      <Pressable accessibilityRole="button" style={styles.menuRow} onPress={()=>{const e=menu;setMenu(null);if(e.project)setEdit({serverId:e.serverId,project:e.project,roots:e.roots});}}><Text style={{color:colors.fg.primary}}>{t("projectEdit")}</Text></Pressable>
    </BottomSheetModal>:null}

  </View>;
}

const styles=StyleSheet.create({
  toolbar:{flexDirection:"row",alignItems:"center",paddingHorizontal:8,gap:2,borderBottomWidth:StyleSheet.hairlineWidth},
  hostHeading:{minHeight:42,paddingHorizontal:16,flexDirection:"row",alignItems:"center",gap:8,borderBottomWidth:StyleSheet.hairlineWidth},
  fab:{position:"absolute",right:16,bottom:16,width:52,height:52,borderRadius:26,alignItems:"center",justifyContent:"center",elevation:2},
  search:{flex:1,minWidth:0,flexDirection:"row",alignItems:"center",gap:6,paddingHorizontal:8},
  action:{width:48,height:48,alignItems:"center",justifyContent:"center"},
  filter:{flexDirection:"row",alignItems:"center",flexWrap:"wrap",gap:4,paddingHorizontal:12,borderBottomWidth:StyleSheet.hairlineWidth},
  filterAction:{minHeight:38,justifyContent:"center",paddingHorizontal:10},
  project:{flexDirection:"row",alignItems:"center",paddingLeft:12,paddingRight:4,borderBottomWidth:StyleSheet.hairlineWidth},
  projectToggle:{width:44,height:48,alignItems:"center",justifyContent:"center"},
  projectTitle:{flex:1,minWidth:0,minHeight:48,flexDirection:"row",alignItems:"center",gap:6},
  rowAction:{width:40,height:36},
  conversation:{minHeight:36,paddingLeft:34,paddingRight:12,flexDirection:"row",alignItems:"center",gap:6},
  // The ring separates the dot from the icon strokes; Mono cannot show "on" by color alone.
  onDot:{position:"absolute",top:-3,right:-4,width:10,height:10,borderRadius:5,borderWidth:2},
  updated:{fontSize:11,fontVariant:["tabular-nums"]},
  dot:{width:7,height:7,borderRadius:4},
  notice:{flexDirection:"row",gap:6,alignItems:"center",paddingHorizontal:12,paddingVertical:8},
  menuRow:{minHeight:48,justifyContent:"center"},
  loadMore:{minHeight:44,justifyContent:"center",paddingLeft:36,paddingRight:12}
});
