import {useEffect,useRef,useState} from "react";
import {useInfiniteQuery,useQueries,useQuery,useQueryClient} from "@tanstack/react-query";
import {botMatchesNotificationTarget,type BotSummary} from "@nexus/client/bots";
import {notificationContextLabel,notificationTargetKind,type CloudEventType,type CloudNotification} from "@nexus/client/cloudNotifications";
import {formatListTime} from "@nexus/client/time";
import {unwrap,type BridgeResult,type CloudResult,type HostStatus} from "../shared/bridge";
import {NeedsYou,botsKey,useBotNeedsYou} from "./BotsView";
import {botsEnabled} from "./botsEnabled";
import {ActivityView} from "./ActivityView";
import {X} from "lucide-react";
import {TaskDialog} from "./ExecutionPane";
import {RunsDialog} from "./AutomationPane";

async function cloud<T>(request:Promise<BridgeResult<CloudResult<T>>>):Promise<T>{
  const result=unwrap(await request);
  if(result.error!==undefined)throw new Error(result.error);
  return result.value;
}
const titles:Record<CloudEventType,string>={
  "approval.requested":"Approval needed","question.requested":"Question for you","turn.completed":"Turn finished","turn.failed":"Turn failed","turn.interrupted":"Turn interrupted",
  "automation.completed":"Automation finished","automation.failed":"Automation failed","automation.stopped":"Automation stopped","task.completed":"Task finished","task.failed":"Task failed",
  "queue.paused":"Queue paused","goal.completed":"Goal completed","goal.stopped":"Goal stopped","host.started":"Host started","host.restart_completed":"Host restarted",
  "host.restart_failed":"Host restart failed","host.update_completed":"Host updated","host.update_failed":"Host update failed","backend.unavailable":"Backend unavailable",
  "usage.low":"Usage running low","usage.exhausted":"Usage exhausted","usage.recovered":"Usage recovered"
};
const botTitles:Partial<Record<CloudEventType,string>>={
  "turn.completed":"Update from Bot",
  "question.requested":"Question from Bot"
};
export function resolveInboxBotTarget<T extends Pick<BotSummary,"id"|"homeConversationId"|"previousHomeConversationIds">>(
  item:Pick<CloudNotification,"eventType"|"targetId">,
  bots:readonly T[]
):T|null{
  if(notificationTargetKind(item.eventType)!=="thread")return null;
  return bots.find(b=>botMatchesNotificationTarget(b,item.targetId))??null;
}
export function inboxNotificationTitle(
  item:Pick<CloudNotification,"eventType"|"targetId">,
  bots:readonly Pick<BotSummary,"id"|"homeConversationId"|"previousHomeConversationIds">[]
):string{
  if(resolveInboxBotTarget(item,bots)){
    return botTitles[item.eventType]??titles[item.eventType];
  }
  return titles[item.eventType];
}

/** Bot requests of every connected host, beside the waiting threads. */
function BotRequests({hosts,serverId,openThread}:{hosts:HostStatus[];serverId:string;openThread:(host:HostStatus,threadId:string)=>void}){
  const needsYou=useBotNeedsYou(hosts);
  const lists=useQueries({queries:hosts.map(host=>({queryKey:[...botsKey(host),"list"],enabled:host.state==="connected",retry:false,staleTime:30000,
    queryFn:()=>window.nexus.call(host.serverId,"listBots").then(unwrap)}))});
  return <>{hosts.map((host,i)=>host.state!=="connected"||serverId&&host.serverId!==serverId?null:
    <NeedsYou key={host.serverId} expanded title={hosts.length>1?"Bots on "+host.name:"Bots"} host={host} items={needsYou.queries[i]?.data?.items??[]} bots={lists[i]?.data?.bots??[]} openThread={openThread}/>)}</>;
}

type ActivityProps=Omit<Parameters<typeof ActivityView>[0],"botRequests"|"cloud">;

/** Everything waiting on the user, in one panel over the workspace. */
export function NotificationsPanel({close,botCount,unread,openBot,...activity}:ActivityProps&{close:()=>void;botCount:number;unread:number;openBot?:(host:HostStatus,botId:string)=>void}){
  const panel=useRef<HTMLElement>(null);
  const {hosts,openThread}=activity;
  useEffect(()=>{
    const before=document.activeElement as HTMLElement|null;
    if(!panel.current?.contains(document.activeElement))panel.current?.focus({preventScroll:true});
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!e.defaultPrevented&&!document.querySelector("dialog[open]")){e.preventDefault();close();}};
    window.addEventListener("keydown",escape);
    return()=>{window.removeEventListener("keydown",escape);if(panel.current?.contains(document.activeElement))before?.focus({preventScroll:true});};
  },[]);
  return <>
    <div className="notifications-scrim" aria-hidden="true" onClick={close}/>
    <aside ref={panel} tabIndex={-1} className="notifications-panel" role="dialog" aria-label="Notifications">
      <header className="notifications-header"><h2>Notifications</h2><button className="icon-button" aria-label="Close notifications" onClick={close}><X size={17}/></button></header>
      <ActivityView {...activity}
        botRequests={botsEnabled?{count:botCount,content:serverId=><BotRequests hosts={hosts} serverId={serverId} openThread={openThread}/>}:undefined}
        cloud={{unread,content:<CloudInbox hosts={hosts} openThread={openThread} openBot={openBot}/>}}/>
    </aside>
  </>;
}

function CloudInbox({hosts,openThread,openBot}:{hosts:HostStatus[];openThread:(host:HostStatus,threadId:string)=>void;openBot?:(host:HostStatus,botId:string)=>void}){
  const qc=useQueryClient();
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const [filter,setFilter]=useState<"all"|"unread">("all"),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const status=useQuery({queryKey:["connect","status"],queryFn:()=>cloud(window.nexus.connectStatus()),staleTime:0});
  const inbox=useInfiniteQuery({queryKey:["connect","inbox",filter],enabled:status.data?.signedIn===true,retry:false,initialPageParam:null as number|null,
    queryFn:({pageParam})=>cloud(window.nexus.connectInbox(filter,pageParam)),getNextPageParam:page=>page.nextBefore??undefined});
  const rows=inbox.data?.pages.flatMap(page=>page.items)??[];
  const botsQueries=useQueries({queries:hosts.map(host=>({
    queryKey:[...botsKey(host),"list"],
    enabled:status.data?.signedIn===true&&host.state==="connected",
    queryFn:()=>window.nexus.call(host.serverId,"listBots").then(unwrap),
    staleTime:30000,retry:false
  }))});
  const botsFor=(item:CloudNotification)=>{
    const index=hosts.findIndex(h=>h.serverId===item.serverId);
    return index>=0?botsQueries[index]?.data?.bots??[]:[];
  };
  const act=async(work:()=>Promise<unknown>)=>{
    setBusy(true);setError("");
    try{await work();await qc.invalidateQueries({queryKey:["connect"]});}catch(e){setError((e as Error).message);}finally{setBusy(false);}
  };
  const hostFor=(item:CloudNotification)=>hosts.find(h=>h.serverId===item.serverId);
  const [detail,setDetail]=useState<{kind:"task"|"automation";serverId:string;id:string}|null>(null);
  const detailHost=detail&&hosts.find(h=>h.serverId===detail.serverId&&h.state==="connected");
  const open=async(item:CloudNotification)=>{
    const host=hostFor(item),target=notificationTargetKind(item.eventType);
    if(item.readAt===null)void act(()=>cloud(window.nexus.connectRead(item.id)));
    if(target==="inbox")return;
    if(host?.state!=="connected"){setError((host?.name??"This host")+" is not connected. The notification stays in your inbox.");return;}
    if(target==="thread"){
      if(botsEnabled){
        let bot=resolveInboxBotTarget(item,botsFor(item));
        if(!bot){
          try{
            const fresh=await qc.fetchQuery({queryKey:[...botsKey(host),"list"],queryFn:()=>window.nexus.call(host.serverId,"listBots").then(unwrap),staleTime:0,retry:false});
            bot=resolveInboxBotTarget(item,fresh.bots);
            if(!bot&&fresh.bots.length&&fresh.bots.some(b=>b.previousHomeConversationIds===undefined||b.previousHomeConversationIds.length>=100)){
              const snap=await window.nexus.call(host.serverId,"getSnapshot",item.targetId).then(unwrap).catch(()=>null);
              if(snap?.conversation.botRole==="home"&&snap.conversation.botId){
                bot=fresh.bots.find(b=>b.id===snap.conversation.botId)??null;
              }
            }
          }catch{/* Older Hosts without Bots still open the Thread directly. */}
        }
        if(!alive.current)return;
        if(bot){
          if(openBot){openBot(host,bot.id);return;}
          if(bot.homeConversationId){openThread(host,bot.homeConversationId);return;}
        }
      }
      openThread(host,item.targetId);
    }else setDetail({kind:target,serverId:host.serverId,id:item.targetId});
  };
  if(detail&&detailHost){
    const back=()=>setDetail(null),thread=(id:string)=>openThread(detailHost,id);
    return detail.kind==="task"?<TaskDialog host={detailHost} id={detail.id} close={back}/>:
      <RunsDialog host={detailHost} runId={detail.id} close={back} openThread={thread} openTask={id=>setDetail({kind:"task",serverId:detail.serverId,id})} select={back}/>;
  }
  return <div className="cloud-inbox">
    {status.isError&&<p role="alert" className="error">{status.error.message}</p>}
    {status.data&&!status.data.configured&&<div className="inbox-setup ui-card">
      <div className="ui-card-body">
        <strong>Connect cloud notifications</strong>
        <p className="meta">Cloud notifications require your own Nexus Connect configuration file on this Mac.</p>
        <div className="inbox-fields">
          <span className="meta">Required JSON keys</span>
          <div className="inbox-keys"><code>origin</code><code>firebaseApiKey</code><code>googleClientId</code><code>googleClientSecret</code></div>
          <span className="meta">Use a “Desktop app” OAuth client.</span>
        </div>
        <div className="inbox-fields">
          <span className="meta">Config file path</span>
          <code className="inbox-path">{status.data.configPath}</code>
        </div>
        <p className="meta">See the Desktop README for step-by-step setup instructions.</p>
      </div>
    </div>}
    {status.data?.configured&&!status.data.signedIn&&<div className="inbox-setup">
      <p>Sign in with the Google account you use in the mobile app. Your browser opens.</p>
      <button className="primary" disabled={busy} onClick={()=>void act(()=>cloud(window.nexus.connectSignIn()))}>{busy?"Waiting for the browser…":"Sign in with Google"}</button>
    </div>}
    {status.data?.signedIn&&<>
      <div className="inbox-toolbar">
        <div className="ui-segmented" role="group" aria-label="Filter">{(["all","unread"] as const).map(value=><button key={value} aria-pressed={filter===value} onClick={()=>setFilter(value)}>{value==="all"?"All":"Unread"}</button>)}</div>
        <div className="inline-actions">
          <button className="secondary" disabled={busy||!rows.length} onClick={()=>void act(()=>cloud(window.nexus.connectReadAll(rows[0]!.id)))}>Mark all read</button>
          <button className="secondary" disabled={busy||inbox.isFetching} onClick={()=>void inbox.refetch()}>Refresh</button>
          <button className="secondary" disabled={busy} onClick={()=>void act(()=>cloud(window.nexus.connectSignOut()))}>Sign out</button>
        </div>
      </div>
      {inbox.isError&&<p role="alert" className="error">{inbox.error.message}</p>}
      {inbox.isLoading&&<p className="meta">Loading notifications…</p>}
      {inbox.isSuccess&&!rows.length&&<p className="meta">{filter==="unread"?"No unread notifications":"No notifications"}</p>}
      <div className="inbox-list">{rows.map(item=><button key={item.id} className={"inbox-row"+(item.readAt===null?" unread":"")} onClick={()=>void open(item)}>
        <span className={"thread-dot "+(item.readAt===null?"unread":"")} aria-hidden="true"/>
        <span><strong>{inboxNotificationTitle(item,botsFor(item))}</strong><small className="meta">{[hostFor(item)?.name,notificationContextLabel(item.context)].filter(Boolean).join(" · ")}</small></span>
        <small className="meta">{formatListTime(new Date(item.occurredAt).toISOString())}</small>
      </button>)}</div>
      {inbox.hasNextPage&&<button className="secondary" disabled={inbox.isFetchingNextPage} onClick={()=>void inbox.fetchNextPage()}>Load older</button>}
    </>}
    {error&&<p role="alert" className="error">{error}</p>}
  </div>;
}
