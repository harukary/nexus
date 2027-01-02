import React,{useEffect,useRef,useState} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {ActivityIndicator,Alert,FlatList,Linking,Pressable,ScrollView,StyleSheet,Text,View} from "react-native";
import {useInfiniteQuery,useQueries,useQuery,useQueryClient} from "@tanstack/react-query";
import {Stack,useLocalSearchParams,useRouter} from "expo-router";
import PagerView from "react-native-pager-view";
import {useSafeAreaInsets} from "react-native-safe-area-context";
import {ArrowLeft,Bot,ChevronDown,ChevronRight,CircleDot,GitBranch,GitPullRequest,Plus,MessageSquare,MessageSquarePlus,Clock,ExternalLink,Pencil,RefreshCw} from "lucide-react-native";
import {HostScope,useAuth} from "../../src/state/authStore";
import { botsEnabled } from "../../src/features/tabs/botsEnabled";
import {useDraftMarkerStore,useReadMarkerStore} from "../../src/state/localStore";
import {classifyThreadActivity,threadAttentionReason} from "@nexus/client/threadActivity";
import {conversationDisplayName} from "../../src/utils/conversationName";
import {mergeProjectThreads} from "../../src/utils/projectThreads";
import {StatusBadge} from "../../src/components/StatusBadge";
import {useScreenActive} from "../../src/state/screenActivity";
import {useAndroidBack} from "../../src/utils/useAndroidBack";
import {useTheme} from "../../src/theme";
import {RetainedPane} from "../../src/components/RetainedPane";
import {ScreenTabs} from "../../src/components/ScreenTabs";
import {DefinitionList} from "../../src/features/skills/SkillList";
import {MarkdownDefinitionPane} from "../../src/features/skills/MarkdownDefinitionPane";
import {HookContextPane} from "../../src/features/skills/HookContextPane";
import {SkillDetail} from "../../src/features/skills/SkillDetail";
import {SkillCatalogActions} from "../../src/features/skills/SkillPackageControls";
import {FilesViewerPane} from "../../src/features/files/FilesViewerPane";
import {ProjectPagesPane} from "../../src/features/pages/ProjectPagesPane";
import {GitChangesPane} from "../../src/features/changes/GitChangesPane";
import {NewConversationSheet} from "../../src/features/tabs/NewConversationSheet";
import {useProjectWorkTargets} from "../../src/features/worktrees/WorkTargetPicker";
import {WorktreeManagerSheet} from "../../src/features/worktrees/WorktreeManagerSheet";
import {githubWorkResult,githubWorkStorageKey,parsePendingGitHubWork,resolvedGitHubWork,type PendingGitHubWork} from "../../src/features/worktrees/githubWorkRequest";
import {workTargetsKey} from "../../src/features/worktrees/workTarget";
import {NexusApiError} from "@nexus/client/client";
import {MarkdownContent} from "../../src/components/MarkdownContent";
import type {GitHubItemKind,GitHubItemSummary,GitHubWorkResult,NavigationConversation,ProjectSkill} from "@nexus/client/types";

const tabs=["Threads","Issues","PRs","Context","Files"] as const;
type Tab=typeof tabs[number];
function ProjectDetail({projectId,serverId,initialName}:{projectId:string;serverId:string;initialName:string}){
  const router=useRouter(),insets=useSafeAreaInsets();
  const {theme:{colors}}=useTheme();
  const {apiClient,activeProfile}=useAuth();
  const local=useReadMarkerStore(),drafts=useDraftMarkerStore(),cache=useQueryClient(),screenActive=useScreenActive();
  const [tab,setTab]=useState<Tab>("Threads");
  const pager=useRef<PagerView>(null);
  const [visited,setVisited]=useState<Set<Tab>>(new Set(["Threads"]));
  const [newThread,setNewThread]=useState(false);
  const [threadFilter,setThreadFilter]=useState<"Active"|"Bots"|"Archived"|"All">("Active");
  const [filesView,setFilesView]=useState<"files"|"pages"|"changes">("files");
  const gitMode=filesView==="changes";
  const [gitVisited,setGitVisited]=useState(false),[pagesVisited,setPagesVisited]=useState(false);
  const [pullRefreshing,setPullRefreshing]=useState<Partial<Record<Tab,boolean>>>({});
  const pullLocks=useRef(new Set<Tab>());
  const refreshList=async(key:Tab,refresh:()=>Promise<unknown>)=>{
    if(pullLocks.current.has(key))return;
    pullLocks.current.add(key);setPullRefreshing(old=>({...old,[key]:true}));
    try{await refresh();}finally{pullLocks.current.delete(key);setPullRefreshing(old=>({...old,[key]:false}));}
  };
  const [fileRootId,setFileRootId]=useState("primary");
  const [worktreesOpen,setWorktreesOpen]=useState(false);
  const workTargets=useProjectWorkTargets(projectId,screenActive&&(tab==="Files"||tab==="Context"));
  const [contextTab,setContextTab]=useState<"Skills"|"Prompts"|"Subagents"|"Hooks">("Skills");
  const fileRoot=workTargets.data?.roots.find(root=>root.rootId===fileRootId);
  const fileTree=workTargets.data?.worktrees.find(tree=>tree.rootId===fileRootId);
  const checkoutScoped=tab==="Context"||tab==="Files";
  const checkoutLabel=fileRoot&&!workTargets.isError
    ?[fileRoot.isPrimary?"Main checkout":fileRoot.label,fileTree?.branch].filter(Boolean).join(" · ")
    :workTargets.isPending?"Checking checkout…":"Checkout unavailable";
  const [state,setState]=useState<Record<GitHubItemKind,"open"|"closed"|"merged"|"all">>({issues:"open",pulls:"open"});
  const [selectedItems,setSelectedItems]=useState<Partial<Record<GitHubItemKind,GitHubItemSummary>>>({});
  const activeKind:GitHubItemKind|null=tab==="Issues"?"issues":tab==="PRs"?"pulls":null;
  const activeItem=activeKind?selectedItems[activeKind]:undefined;
  const selected:{kind:GitHubItemKind;item:GitHubItemSummary}|null=activeKind&&activeItem?{kind:activeKind,item:activeItem}:null;
  const [skill,setSkill]=useState<ProjectSkill|null>(null);
  const [working,setWorking]=useState(false);
  const workingRef=useRef(false);
  const githubStorageKey=githubWorkStorageKey(serverId,activeProfile?.deviceId??"",projectId);
  const [pendingWork,setPendingWork]=useState<PendingGitHubWork|null>(null);
  const [workLoaded,setWorkLoaded]=useState(false);
  const [workError,setWorkError]=useState<string|null>(null);
  useEffect(()=>{
    let current=true;
    void AsyncStorage.getItem(githubStorageKey).then(raw=>{
      if(!current)return;
      const parsed=parsePendingGitHubWork(raw);
      if(raw&&!parsed){setWorkError("Saved work request could not be read. New work requests are disabled.");return;}
      setPendingWork(parsed);setWorkLoaded(true);
    }).catch(()=>{if(current)setWorkError("Could not load saved work request.");});
    return()=>{current=false;};
  },[githubStorageKey]);
  const key=[serverId,activeProfile?.deviceId,projectId];
  const workReceipt=useQuery({
    queryKey:["github-work-receipt",...key,pendingWork?.requestId],
    enabled:Boolean(apiClient&&pendingWork&&workLoaded&&screenActive),
    queryFn:({signal})=>apiClient!.getWorktreeOperation(projectId,pendingWork!.requestId,signal),
    refetchInterval:q=>q.state.data?.status==="running"?1200:false,
    retry:false
  });
  const workResult=pendingWork?resolvedGitHubWork(workReceipt.data,pendingWork.requestId):null;
  const workTerminal=workReceipt.data?.status==="failed"||workReceipt.data?.status==="interrupted";
  const workMissing=workReceipt.error instanceof NexusApiError&&workReceipt.error.code==="worktree_operation_not_found";
  const projects=useQuery({queryKey:["projects",serverId,activeProfile?.deviceId],enabled:Boolean(apiClient&&screenActive),queryFn:({signal})=>apiClient!.listProjects(signal),staleTime:60_000});
  const project=projects.data?.projects.find(p=>p.id===projectId);
  // Navigation has no Bot-only page; that filter reads the conversation list.
  const botFilter=threadFilter==="Bots"?"bots" as const:threadFilter==="All"?"all" as const:null;
  const botThreads=useInfiniteQuery({queryKey:["conversations",...key,"project-detail-bots",botFilter],enabled:Boolean(apiClient&&screenActive&&tab==="Threads"&&botFilter),initialPageParam:undefined as string|undefined,queryFn:({pageParam})=>apiClient!.listConversations({projectId,botFilter:botFilter!,includeArchived:botFilter==="all",limit:30,cursor:pageParam}),getNextPageParam:p=>p.nextCursor??undefined,staleTime:20_000,refetchInterval:screenActive&&tab==="Threads"&&botFilter?30_000:false});
  const threads=useInfiniteQuery({queryKey:["conversations",...key,"project-detail"],enabled:Boolean(apiClient&&screenActive&&tab==="Threads"&&threadFilter==="Active"),initialPageParam:undefined as string|undefined,queryFn:({pageParam,signal})=>apiClient!.listNavigation({projectId,limit:30,cursor:pageParam,signal}),getNextPageParam:p=>p.nextCursor??undefined,staleTime:20_000,refetchInterval:screenActive&&tab==="Threads"&&threadFilter==="Active"?30_000:false});
  const archivedThreads=useInfiniteQuery({queryKey:["conversations",...key,"project-detail-archived"],enabled:Boolean(apiClient&&screenActive&&tab==="Threads"&&threadFilter==="Archived"),initialPageParam:undefined as string|undefined,queryFn:({pageParam,signal})=>apiClient!.listNavigation({projectId,archived:true,limit:30,cursor:pageParam,signal}),getNextPageParam:p=>p.nextCursor??undefined,staleTime:20_000,refetchInterval:screenActive&&tab==="Threads"&&threadFilter==="Archived"?30_000:false});
  const issues=useInfiniteQuery({queryKey:["project-github",...key,"issues",state.issues],enabled:Boolean(apiClient&&screenActive&&tab==="Issues"&&!selectedItems.issues),initialPageParam:1,queryFn:({pageParam,signal})=>apiClient!.listGitHubItems(projectId,"issues",state.issues,pageParam,signal),getNextPageParam:p=>p.nextPage??undefined,staleTime:60_000});
  const pulls=useInfiniteQuery({queryKey:["project-github",...key,"pulls",state.pulls],enabled:Boolean(apiClient&&screenActive&&tab==="PRs"&&!selectedItems.pulls),initialPageParam:1,queryFn:({pageParam,signal})=>apiClient!.listGitHubItems(projectId,"pulls",state.pulls,pageParam,signal),getNextPageParam:p=>p.nextPage??undefined,staleTime:60_000});
  const [issueDetail,pullDetail]=useQueries({queries:(["issues","pulls"] as const).map(kind=>({
    queryKey:["project-github-item",...key,kind,selectedItems[kind]?.number],
    enabled:Boolean(apiClient&&screenActive&&activeKind===kind&&selectedItems[kind]),
    queryFn:({signal}:{signal:AbortSignal})=>apiClient!.getGitHubItem(projectId,kind,selectedItems[kind]!.number,signal),
    staleTime:30_000
  }))});
  const skills=useQuery({queryKey:["project-skills",...key,fileRootId],enabled:Boolean(apiClient&&screenActive&&tab==="Context"&&contextTab==="Skills"&&fileRoot&&!workTargets.isError),queryFn:({signal})=>apiClient!.listProjectSkills(projectId,fileRootId,signal),staleTime:60_000});
  const threadStatus=(item:NavigationConversation)=>{
    const bucket=classifyThreadActivity(item,(item.latestSeq??0)>local.getReadSeq(serverId,item.conversationId));
    if(bucket==="unread")return "New reply";
    if(bucket==="running")return "Running";
    if(!bucket)return "";
    const reason=threadAttentionReason(item);
    return reason==="approval"?"Approval required":reason==="question"?"Question waiting":reason==="failed"?"Failed":"Needs attention";
  };
  const openThread=(id:string)=>router.push({pathname:"/conversation/[id]",params:{id,serverId}});
  const switchTab=(next:Tab)=>{if(!workingRef.current) pager.current?.setPage(tabs.indexOf(next));};
  const detailOpen=Boolean(selected||(tab==="Context"&&contextTab==="Skills"&&skill));
  const back=()=>{
    if(workingRef.current)return;
    if(selected){setSelectedItems(p=>({...p,[selected.kind]:undefined}));return;}
    if(tab==="Context"&&contextTab==="Skills"&&skill){setSkill(null);return;}
    router.back();
  };
  useAndroidBack(working||detailOpen?back:null);
  const row=(label:string,sub:string,Icon:typeof MessageSquare,onPress:()=>void,draft=false,archived=false,bot=false)=>(
    <Pressable accessibilityHint={[bot?"Bot":"",draft?"Draft":""].filter(Boolean).join(", ")||undefined} onPress={onPress} style={[styles.row,{borderColor:colors.border.subtle}]} accessibilityRole="button"><Icon size={17} color={colors.fg.secondary}/><View style={{flex:1,minWidth:0,gap:4}}><Text numberOfLines={2} style={{color:colors.fg.primary,fontSize:15,fontWeight:"600"}}>{label}</Text>{sub?<Text numberOfLines={2} style={{fontSize:12,color:colors.fg.secondary}}>{sub}</Text>:null}</View>{archived?<StatusBadge kind="neutral" label="Archived" compact/>:null}{draft?<Pencil size={14} color={colors.fg.muted}/>:null}<ChevronRight size={16} color={colors.fg.muted}/></Pressable>
  );
  const action=(label:string,onPress:()=>void,disabled=false)=><Pressable accessibilityRole="button" disabled={disabled} onPress={onPress} style={{paddingHorizontal:14,paddingVertical:12,opacity:disabled?.45:1}}><Text style={{color:colors.accent.text,fontWeight:"600"}}>{label}</Text></Pressable>;
  const iconAction=(label:string,Icon:typeof MessageSquare,onPress:()=>void,disabled=false,busy=false)=>(
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{disabled,busy}} disabled={disabled} onPress={onPress} style={({pressed})=>[styles.iconButton,{backgroundColor:pressed?colors.bg.pressed:"transparent",opacity:disabled&&!busy?.45:1}]}>
      {busy?<ActivityIndicator color={colors.accent.text}/>:<Icon size={21} color={colors.fg.primary}/>}
    </Pressable>
  );
  const empty=(loading:boolean,error:boolean,retry:()=>void,label:string)=>loading?<ActivityIndicator style={{margin:24}} color={colors.accent.text}/>:error?action("Could not load · Retry",retry):<Text style={{padding:20,color:colors.fg.muted}}>{label}</Text>;
  const title=project?.name??initialName??projectId;
  const refreshWork=()=>{
    void cache.invalidateQueries({queryKey:["conversations",serverId]});
    void cache.invalidateQueries({queryKey:workTargetsKey(serverId,activeProfile?.deviceId,projectId)});
  };
  async function openWorkResult(result:GitHubWorkResult,generation:number){
    if(!apiClient||!local.isCurrent(serverId,generation))return;
    const conversation=await apiClient.getConversation(result.conversationId);
    await local.hydrateThread(serverId,result.conversationId);
    if(!local.isCurrent(serverId,generation))return;
    if(!local.isThreadHydrated(serverId,result.conversationId))throw new Error("Could not load existing draft.");
    // A recovered receipt may refer to a Thread already opened from the list.
    // Never replace a user-edited draft or reinsert the prompt into used history.
    if(conversation.lastMessagePreview===null&&!conversation.activeTurn&&
      local.getDraft(serverId,result.conversationId).updatedAt===0&&!local.getPendingSend(serverId,result.conversationId)){
      local.setDraft(serverId,result.conversationId,{text:result.draft},generation);
      await local.flushThread(serverId,result.conversationId);
    }
    if(!local.isCurrent(serverId,generation))return;
    await AsyncStorage.removeItem(githubStorageKey);
    setPendingWork(null);setWorkError(null);
    refreshWork();
    openThread(result.conversationId);
  }
  async function submitWork(request:PendingGitHubWork,save:boolean){
    if(!apiClient||!workLoaded||workingRef.current||(save&&pendingWork))return;
    workingRef.current=true;setWorking(true);setWorkError(null);
    const generation=local.generation(serverId);
    try{
      if(save){
        await AsyncStorage.setItem(githubStorageKey,JSON.stringify(request));
        setPendingWork(request);
      }
      const response=await apiClient.workOnGitHubItem(projectId,request.kind,request.number,request.requestId);
      const result=githubWorkResult(response);
      if(result)await openWorkResult(result,generation);
    }catch(e){setWorkError(e instanceof Error?e.message:String(e));}
    finally{
      void cache.invalidateQueries({queryKey:["github-work-receipt",...key,request.requestId]});
      refreshWork();workingRef.current=false;setWorking(false);
    }
  }
  async function acknowledgeWork(){
    if(workingRef.current)return;
    workingRef.current=true;setWorking(true);
    try{await AsyncStorage.removeItem(githubStorageKey);setPendingWork(null);setWorkError(null);refreshWork();}
    catch(e){setWorkError(e instanceof Error?e.message:String(e));}
    finally{workingRef.current=false;setWorking(false);}
  }
  function work(kind:GitHubItemKind,item:GitHubItemSummary){
    if(activeKind!==kind)return;
    void submitWork({requestId:`mob_${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`,kind,number:item.number,title:item.title},true);
  }
  async function openRecoveredWork(){
    if(!workResult||workingRef.current)return;
    workingRef.current=true;setWorking(true);
    try{await openWorkResult(workResult,local.generation(serverId));}
    catch(e){setWorkError(e instanceof Error?e.message:String(e));}
    finally{workingRef.current=false;setWorking(false);}
  }
  const threadList=()=>{
    const stream=botFilter?botThreads:threadFilter==="Archived"?archivedThreads:threads;
    const loading=stream.isLoading;
    const failed=stream.isError&&!stream.data;
    const fetching=stream.isFetchingNextPage;
    const retry=()=>void stream.refetch();
    // The conversation list keeps its own order; navigation streams keep theirs.
    const items:NavigationConversation[]=botFilter
      ?(botThreads.data?.pages.flatMap(p=>p.conversations).filter(row=>!row.conversationId.startsWith("system:")&&(botFilter!=="bots"||Boolean(row.botId)))??[])
      :mergeProjectThreads([{pages:(threadFilter==="Archived"?archivedThreads:threads).data?.pages??[],hasNextPage:Boolean(stream.hasNextPage)}]);
    return <><View style={[styles.controls,{borderBottomColor:colors.border.subtle}]}>{(["Active","Bots","Archived","All"] as const).filter(v=>botsEnabled||v!=="Bots").map(v=><Pressable key={v} accessibilityRole="button" accessibilityState={{selected:threadFilter===v}} onPress={()=>setThreadFilter(v)} style={{padding:9,borderRadius:6,backgroundColor:threadFilter===v?colors.accent.soft:"transparent"}}><Text style={{fontWeight:threadFilter===v?"600":"400",color:threadFilter===v?colors.accent.text:colors.fg.secondary}}>{v}</Text></Pressable>)}</View>
      <FlatList data={items} refreshing={Boolean(pullRefreshing.Threads)} onRefresh={()=>void refreshList("Threads",()=>stream.refetch())} keyExtractor={i=>i.conversationId} renderItem={({item}: {item:NavigationConversation})=>{
        const archived=Boolean(item.archivedAt),status=archived?"":threadStatus(item);
        return row(conversationDisplayName(item,"Untitled"),status,item.botId?Bot:item.scheduledTaskCount?Clock:MessageSquare,()=>openThread(item.conversationId),drafts.hasDraft(serverId,item.conversationId)&&status!=="New reply",archived,Boolean(item.botId));
      }} ListEmptyComponent={empty(loading,failed,retry,"No threads")} ListFooterComponent={items.length&&stream.isError?action("Could not load · Retry",retry):!loading&&stream.hasNextPage?action(fetching?"Loading…":"Load more",()=>void stream.fetchNextPage(),fetching):undefined}/>
    </>;
  };
  const githubList=(kind:GitHubItemKind)=>{
    const q=kind==="issues"?issues:pulls;
    const items=q.data?.pages.flatMap(p=>p.items)??[];
    return <><View style={[styles.controls,{borderBottomColor:colors.border.subtle}]}>{(kind==="issues"?["open","closed"] as const:["open","merged","closed"] as const).map(v=><Pressable key={v} onPress={()=>setState(p=>({...p,[kind]:v}))} style={{padding:9,borderRadius:6,backgroundColor:state[kind]===v?colors.accent.soft:"transparent"}}><Text style={{fontWeight:state[kind]===v?"600":"400",color:state[kind]===v?colors.accent.text:colors.fg.secondary}}>{v[0].toUpperCase()+v.slice(1)}</Text></Pressable>)}</View>
      <FlatList data={items} refreshing={Boolean(pullRefreshing[kind==="issues"?"Issues":"PRs"])} onRefresh={()=>void refreshList(kind==="issues"?"Issues":"PRs",()=>q.refetch())} keyExtractor={i=>String(i.number)} renderItem={({item})=>row(item.title,`#${item.number} · ${item.state}`,kind==="issues"?CircleDot:GitPullRequest,()=>setSelectedItems(p=>({...p,[kind]:item})))} ListEmptyComponent={empty(q.isLoading,q.isError,()=>void q.refetch(),q.hasNextPage?"No items on this page":"No items")} ListFooterComponent={q.hasNextPage?action(q.isFetchingNextPage?"Loading…":"Load more",()=>void q.fetchNextPage(),q.isFetchingNextPage):undefined}/>
    </>;
  };
  const githubPage=(kind:GitHubItemKind)=>{
    const item=selectedItems[kind];
    const detail=kind==="issues"?issueDetail:pullDetail;
    const label=kind==="issues"?"Work on Issue":"Work on PR";
    const disabled=working||!workLoaded||Boolean(pendingWork)||activeKind!==kind||!detail.data||!apiClient;
    return <View style={{flex:1,position:"relative"}}>
      <RetainedPane active={!item}>{githubList(kind)}</RetainedPane>
      {item?<RetainedPane active>
        <ScrollView contentContainerStyle={{padding:16,paddingBottom:100,gap:12}}>
          <Text style={{color:colors.fg.primary,fontSize:20,fontWeight:"700"}}>{item.title}</Text>
          <Text style={{color:colors.fg.secondary}}>#{item.number} · {detail.data?.state??item.state}</Text>
          {detail.data?<>
            {detail.data.changes?<Text style={{color:colors.fg.secondary,fontSize:12}}>{detail.data.changes.files} files · +{detail.data.changes.additions} / −{detail.data.changes.deletions}</Text>:null}
            <MarkdownContent text={detail.data.body||"No description"}/>
            {detail.data.comments.map(c=><View key={c.id} style={{borderTopWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle,paddingTop:12,gap:5}}>
              <Text style={{color:colors.fg.secondary,fontWeight:"600"}}>{c.author??"Unknown"} · {new Date(c.createdAt).toLocaleDateString()}</Text>
              <MarkdownContent text={c.body}/>
            </View>)}
          </>:empty(detail.isPending,detail.isError,()=>void detail.refetch(),"No details")}
        </ScrollView>
        <View pointerEvents="box-none" style={styles.fabContainer}>
          <Pressable accessibilityRole="button" accessibilityLabel={working?"Creating thread":label} accessibilityState={{disabled,busy:working}}
            disabled={disabled} onPress={()=>void work(kind,item)}
            style={({pressed})=>[styles.fab,{backgroundColor:disabled&&!working?colors.bg.raised:colors.accent.solid,opacity:pressed?.86:1}]}>
            {working?<ActivityIndicator color={colors.fg.onAccent}/>:<MessageSquarePlus size={20} color={disabled?colors.fg.muted:colors.fg.onAccent}/>}
            <Text style={{fontSize:15,fontWeight:"600",color:disabled&&!working?colors.fg.muted:colors.fg.onAccent}}>{working?"Creating thread…":label}</Text>
          </Pressable>
        </View>
      </RetainedPane>:null}
    </View>;
  };
  const renderPage=(t:Tab)=>{
    switch(t){
      case "Threads":
        return threadList();
      case "Issues": return githubPage("issues");
      case "PRs": return githubPage("pulls");
      case "Context":
        return <>
          <ScreenTabs compact tabs={([{id:"Skills",label:"Skills"},{id:"Prompts",label:"Prompts"},{id:"Subagents",label:"Subagents"},{id:"Hooks",label:"Hooks"}] as const)} value={contextTab} onChange={setContextTab}/>
          {fileRoot&&!workTargets.isError?<View style={{flex:1,position:"relative"}}>
            <RetainedPane active={contextTab==="Skills"}>
              <RetainedPane active={!skill}>
                <SkillCatalogActions key={fileRootId} location={{kind:"repository",projectId,rootId:fileRootId}} creationToken={skills.data?.creationToken}
                  disabled={!skills.isSuccess} active={tab==="Context"&&contextTab==="Skills"&&!skill&&screenActive}>
                  {actions=><DefinitionList sections={[{data:apiClient&&(!skills.isError||skills.error instanceof NexusApiError&&skills.error.kind==="network")?skills.data?.skills??[]:[]}]} onOpen={setSkill}
                    loading={!skills.data&&skills.isLoading} error={skills.isError} retry={()=>skills.refetch()} actions={actions} refreshDisabled={!apiClient}/>}
                </SkillCatalogActions>
              </RetainedPane>
              {skill?<RetainedPane active><SkillDetail skill={skill} source={{kind:"repository-skill",projectId,checkoutRootId:fileRootId,skillName:skill.name}}
                backActive={tab==="Context"&&contextTab==="Skills"} onBack={()=>setSkill(null)}/></RetainedPane>:null}
            </RetainedPane>
            <RetainedPane active={contextTab==="Prompts"}>
              <MarkdownDefinitionPane kind="prompt" location={{kind:"repository",projectId,rootId:fileRootId}} active={tab==="Context"&&contextTab==="Prompts"&&screenActive}/>
            </RetainedPane>
            <RetainedPane active={contextTab==="Subagents"}>
              <MarkdownDefinitionPane kind="subagent" location={{kind:"repository",projectId,rootId:fileRootId}} active={tab==="Context"&&contextTab==="Subagents"&&screenActive}/>
            </RetainedPane>
            <RetainedPane active={contextTab==="Hooks"}>
              <HookContextPane key={fileRootId} location={{kind:"repository",projectId,rootId:fileRootId}} active={tab==="Context"&&contextTab==="Hooks"&&screenActive}/>
            </RetainedPane>
          </View>:empty(workTargets.isPending,workTargets.isError,()=>void workTargets.refetch(),"Selected checkout is unavailable.")}
        </>;
      case "Files":
        return <>
          <ScreenTabs compact tabs={[{id:"files",label:"Files"},{id:"pages",label:"Pages"},{id:"changes",label:"Changes & Commits"}] as const} value={filesView} onChange={value=>{setFilesView(value);if(value==="changes")setGitVisited(true);if(value==="pages")setPagesVisited(true);}}/>
          <View style={{flex:1,position:"relative"}}>
            {pagesVisited?<RetainedPane active={filesView==="pages"}><ProjectPagesPane projectId={projectId} visible={tab==="Files"&&filesView==="pages"}/></RetainedPane>:null}
            <RetainedPane active={filesView!=="pages"}>
              {fileRoot&&!workTargets.isError?<View style={{flex:1,position:"relative"}}>
                <RetainedPane active={!gitMode}><FilesViewerPane source={{kind:"project",projectId,rootId:fileRootId}} backActive={tab==="Files"&&filesView==="files"}/></RetainedPane>
                {gitVisited?<RetainedPane active={gitMode}><GitChangesPane key={fileRootId} projectId={projectId} rootId={fileRootId} visible={tab==="Files"&&gitMode}/></RetainedPane>:null}
              </View>:empty(workTargets.isPending,workTargets.isError,()=>void workTargets.refetch(),"Selected checkout is unavailable. Choose another worktree.")}
            </RetainedPane>
          </View>
        </>;
    }
  };
  return <View style={{flex:1,backgroundColor:colors.bg.canvas,paddingTop:insets.top,paddingBottom:insets.bottom}}>
    <Stack.Screen options={{gestureEnabled:!detailOpen&&!working}}/>
    <View style={[styles.header,{borderColor:colors.border.subtle}]}>
      {iconAction(detailOpen?"Back to "+tab:"Back to Projects",ArrowLeft,back,working)}
      <View style={{flex:1,minWidth:0}}>
        <Text numberOfLines={1} style={{fontSize:18,fontWeight:"700",color:colors.fg.primary}}>{title}</Text>
        {checkoutScoped?<Pressable accessibilityRole="button" accessibilityLabel={"Choose checkout: "+checkoutLabel} accessibilityState={{disabled:detailOpen||working}} disabled={detailOpen||working} onPress={()=>setWorktreesOpen(true)} style={{minHeight:44,flexDirection:"row",alignItems:"center",gap:5}}>
          <GitBranch size={14} color={colors.fg.secondary}/>
          <Text numberOfLines={2} style={{flex:1,fontSize:12,color:colors.fg.secondary}}>{[activeProfile?.displayName,checkoutLabel].filter(Boolean).join(" · ")}</Text>
          {!detailOpen?<ChevronDown size={14} color={colors.fg.secondary}/>:null}
        </Pressable>:<Text numberOfLines={1} style={{fontSize:12,color:colors.fg.secondary}}>{activeProfile?.displayName??""}</Text>}
      </View>
      {selected?iconAction("Open GitHub",ExternalLink,()=>void Linking.openURL(selected.item.url)):tab==="Threads"?iconAction("New thread",Plus,()=>setNewThread(true),!apiClient):null}
    </View>
    {!detailOpen?<View style={[styles.tabs,{borderColor:colors.border.subtle}]}>
      {tabs.map(t=><Pressable key={t} accessibilityRole="tab" accessibilityState={{selected:t===tab,disabled:working}} disabled={working} onPress={()=>switchTab(t)} style={[styles.tab,{borderBottomColor:t===tab?colors.accent.text:"transparent"}]}><Text style={{color:t===tab?colors.accent.text:colors.fg.secondary,fontSize:13,fontWeight:"600"}}>{t}</Text></Pressable>)}
    </View>:null}
    {!apiClient?<Text style={{padding:20,color:colors.fg.muted}}>Host unavailable.</Text>:null}
    {pendingWork||workError?<View style={{paddingHorizontal:14,paddingVertical:8,gap:4,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle}}>
      {pendingWork?<Text numberOfLines={2} style={{fontWeight:"600",color:colors.fg.primary}}>
        {pendingWork.kind==="pulls"?"PR":"Issue"} #{pendingWork.number} · {pendingWork.title}
      </Text>:null}
      {pendingWork?<Text style={{color:colors.fg.secondary,fontSize:12}}>
        {working||workReceipt.isPending?"Checking work request…":workResult?"Thread created":
          workTerminal?workReceipt.data?.status==="interrupted"?"Interrupted. Inspect Threads and Files before starting again.":workReceipt.data?.error??"Request failed":
          workMissing?"Receipt not found. Submit the same request ID to retry.":workReceipt.isError?"Result unavailable. Check status again.":"Creating work thread…"}
      </Text>:null}
      {workError?<Text style={{color:colors.status.attention,fontSize:12}} numberOfLines={3}>{workError}</Text>:null}
      {pendingWork?<View style={{flexDirection:"row",flexWrap:"wrap"}}>
        {workResult?action("Open thread",()=>void openRecoveredWork(),working):
          workTerminal?action("Done",()=>void acknowledgeWork(),working):
          action("Check status",()=>void workReceipt.refetch(),working||workReceipt.isFetching)}
        {workMissing&&!workTerminal&&!workResult?action("Submit same request",()=>void submitWork(pendingWork,false),working):null}
        {workResult?action("Dismiss",()=>void acknowledgeWork(),working):null}
      </View>:null}
    </View>:null}
    <PagerView ref={pager} style={{flex:1}} initialPage={0} scrollEnabled={!working&&!detailOpen}
      onPageSelected={event=>{
        const next=tabs[event.nativeEvent.position];
        if(!next)return;
        setTab(next);
        setVisited(previous=>previous.has(next)?previous:new Set([...previous,next]));
      }}>
      {tabs.map(t=><View key={t} collapsable={false} style={{width:"100%",height:"100%",backgroundColor:colors.bg.canvas}}
        accessibilityElementsHidden={tab!==t} importantForAccessibility={tab===t?"auto":"no-hide-descendants"}>
        {visited.has(t)?renderPage(t):<ActivityIndicator color={colors.accent.text} style={{margin:24}}/>}
      </View>)}
    </PagerView>
    {newThread?<NewConversationSheet projects={[{id:projectId,name:title}]} initialProjectId={projectId} onClose={()=>setNewThread(false)} onCreated={c=>{setNewThread(false);openThread(c.conversationId);}}/>:null}
    {worktreesOpen?<WorktreeManagerSheet projectId={projectId} rootId={fileRootId} onSelect={id=>{if(id!==fileRootId)setSkill(null);setFileRootId(id);setWorktreesOpen(false);}} onClose={()=>setWorktreesOpen(false)}/>:null}
  </View>;
}
export default function ProjectRoute(){
  const params=useLocalSearchParams<{projectId:string;serverId:string;name?:string}>();
  const {hosts}=useAuth(),router=useRouter(),{theme:{colors}}=useTheme();
  const host=hosts.find(h=>h.profile.serverId===params.serverId);
  if(!host?.client)return <View style={{flex:1,backgroundColor:colors.bg.canvas,justifyContent:"center",padding:20}}><Text onPress={()=>router.back()} style={{color:colors.fg.primary}}>Host unavailable · Back</Text></View>;
  return <HostScope serverId={host.profile.serverId}><ProjectDetail key={JSON.stringify([host.profile.serverId,host.profile.deviceId,params.projectId])} projectId={params.projectId} serverId={host.profile.serverId} initialName={params.name??params.projectId}/></HostScope>;
}
const styles=StyleSheet.create({header:{minHeight:56,paddingVertical:4,flexDirection:"row",alignItems:"center",borderBottomWidth:StyleSheet.hairlineWidth},iconButton:{width:48,height:48,alignItems:"center",justifyContent:"center",borderRadius:24},fabContainer:{position:"absolute",left:0,right:0,bottom:16,alignItems:"center"},fab:{minHeight:56,flexDirection:"row",alignItems:"center",justifyContent:"center",paddingHorizontal:22,paddingVertical:14,gap:10,borderRadius:28,elevation:4,shadowColor:"#000",shadowOffset:{width:0,height:3},shadowOpacity:0.2,shadowRadius:8},tabs:{flexDirection:"row",borderBottomWidth:StyleSheet.hairlineWidth},tab:{flex:1,alignItems:"center",justifyContent:"center",height:44,borderBottomWidth:2},row:{flexDirection:"row",alignItems:"center",gap:10,minHeight:60,paddingHorizontal:16,paddingVertical:10,borderBottomWidth:StyleSheet.hairlineWidth},controls:{flexDirection:"row",alignItems:"center",paddingHorizontal:8,borderBottomWidth:StyleSheet.hairlineWidth}});
