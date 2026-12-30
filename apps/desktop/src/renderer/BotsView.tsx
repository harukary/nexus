import {useEffect,useRef,useState,type ReactNode} from "react";
import {useQueries,useQuery,useQueryClient} from "@tanstack/react-query";
import {ArrowUpRight,CalendarClock,ChevronDown,ChevronRight,CircleAlert,Layers,MessageSquare,Plus,SlidersHorizontal,X} from "lucide-react";
import {
  BOT_NEEDS_YOU_LABELS,botAgo,botAutomationLiveness,botCreationPrompt,botHomeToolControlLabel,botHomeToolProfilePreset,botNeedsYouText,botNoticeText,botWorkRows,orderBots,selectedBot,
  type BotAutomation,type BotDetail,type BotHomeToolBackend,type BotHomeToolProfile,type BotHomeToolProfilePreset,type BotNeedsYouItem,type BotSummary,type BotWorkRow
} from "@nexus/client/bots";
import { scheduleLabel } from "@nexus/client/scheduledTasks";
import type { ScheduledTask } from "@nexus/client/types";
import { ScheduledTaskDialog } from "./ScheduledTaskDialog";
import {HostList} from "./SectionNavigators";
import {unwrap,type HostStatus} from "../shared/bridge";
import {hostKey} from "./Navigation";
import {Modal} from "./Modal";
import {BotReport} from "./BotReport";
import {ThreadLinkContext} from "./Markdown";

export const botsKey=(host:HostStatus)=>[...hostKey(host),"bots"];

/** One Needs you query per host, shared by the sidebar badge and the Bots view. */
export function useBotNeedsYou(hosts:HostStatus[]){
  const queries=useQueries({queries:hosts.map(host=>({
    queryKey:[...botsKey(host),"needs-you"],
    queryFn:()=>window.nexus.call(host.serverId,"listBotNeedsYou").then(unwrap),
    enabled:host.state==="connected",retry:false,refetchInterval:30000
  }))});
  return {queries,totalCount:hosts.reduce((sum,host,i)=>sum+(host.state==="connected"?queries[i]?.data?.totalCount??0:0),0)};
}

type OpenThread=(host:HostStatus,threadId:string,messageId?:number)=>void;
type RenderChat=(host:HostStatus,threadId:string)=>ReactNode;
type Act=(operation:()=>Promise<unknown>)=>Promise<boolean>;
export type BotSegment="chat"|"threads"|"automations"|"setup";

const BOT_ERRORS:Record<string,string>={
  bot_home_busy:"The Bot is replying. Try again after it finishes.",
  memory_undo_conflict:"MEMORY.md changed after that edit, so it was not restored.",
  memory_undo_unavailable:"There is no memory edit to undo.",
  bot_revision_conflict:"The Bot changed elsewhere. Review it and try again.",
  bot_file_too_large:"The file is too large.",
  bot_ask_closed:"This question is already closed."
};

/** Runs one Bot mutation at a time and refreshes every Bot projection of the host afterwards. */
function useBotAction(host:HostStatus){
  const qc=useQueryClient();
  const lock=useRef(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const run:Act=async operation=>{
    if(lock.current)return false;
    lock.current=true;setBusy(true);setError("");
    try{await operation();return true;}
    catch(e){const message=e instanceof Error?e.message:String(e);setError(BOT_ERRORS[message]??message);return false;}
    finally{
      void qc.invalidateQueries({queryKey:botsKey(host)});
      void qc.invalidateQueries({queryKey:[...hostKey(host),"navigation"]});
      lock.current=false;setBusy(false);
    }
  };
  return {busy:busy||host.state!=="connected",error,run};
}

export function NeedsYou({host,items,bots,openThread,expanded=false,compact=false,title="Needs you"}:{host:HostStatus;items:BotNeedsYouItem[];bots:BotSummary[];openThread:OpenThread;expanded?:boolean;compact?:boolean;title?:string}){
  const [open,setOpen]=useState(expanded);
  const rootRef=useRef<HTMLElement>(null);
  const action=useBotAction(host);
  useEffect(()=>{
    if(!compact||!open)return;
    const onKey=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!e.defaultPrevented&&!document.querySelector("dialog[open]")){e.preventDefault();setOpen(false);}};
    window.addEventListener("keydown",onKey);
    return()=>{window.removeEventListener("keydown",onKey);};
  },[compact,open]);
  if(!items.length)return null;
  return <section ref={rootRef} className={"bots-needs"+(compact?" is-compact":"")+(open?" is-open":"")} aria-label={title}>
    <button className={"bots-needs-toggle"+(compact?" is-pill":"")} aria-expanded={open} onClick={()=>setOpen(v=>!v)}><CircleAlert size={compact?13:15}/><span>{title} · {items.length}</span></button>
    {open&&<div className={"bots-needs-list"+(compact?" is-popover":"")}>{items.map(item=>{
      const threadId=item.threadId??bots.find(bot=>bot.id===item.botId)?.homeConversationId;
      return <article className="ui-card bots-card" key={item.kind+":"+item.id}>
        <header><strong>{BOT_NEEDS_YOU_LABELS[item.kind]} · {item.botName}</strong>
          {item.kind==="bot_ask"&&<button className="icon-button" aria-label="Close without answering" title="Close without answering" disabled={action.busy} onClick={()=>void action.run(async()=>unwrap(await window.nexus.call(host.serverId,"dismissBotAsk",item.botId,item.id)))}><X size={15}/></button>}</header>
        <p>{botNeedsYouText(item)}</p>
        {item.kind==="bot_ask"&&item.scope==="rule_candidate"&&<p className="meta">May become a standing rule</p>}
        <div className="bots-card-actions">
          {item.kind==="bot_ask"&&item.options.length>0&&<div className="bots-card-options">{item.options.map(option=><button className="secondary" key={option} disabled={action.busy} onClick={()=>void action.run(async()=>unwrap(await window.nexus.call(host.serverId,"answerBotAsk",item.botId,item.id,option)))}>{option}</button>)}</div>}
          {threadId&&<button className="bots-card-open" onClick={()=>{if(compact)setOpen(false);openThread(host,threadId);}}><span>Open thread</span><ArrowUpRight size={13} aria-hidden="true"/></button>}
        </div>
      </article>;
    })}{action.error&&<p className="error" role="alert">{action.error}</p>}</div>}
  </section>;
}

/** Setup keeps the memory edit undo available until it can no longer be undone. */
function MemoryUndo({host,detail}:{host:HostStatus;detail:BotDetail}){
  const action=useBotAction(host);
  if(!detail.memoryUndo?.canUndo)return null;
  return <div className="ui-banner bots-undo"><span>Memory was updated</span>
    <button className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>unwrap(await window.nexus.call(host.serverId,"undoBotMemory",detail.bot.id)))}>Undo</button>
    {action.error&&<span className="error" role="alert">{action.error}</span>}
  </div>;
}

/** What the Bot reported. Closing one also keeps it from raising that topic again for a week. */
function Notices({host,detail,openThread}:{host:HostStatus;detail:BotDetail;openThread:OpenThread}){
  const action=useBotAction(host);
  if(!detail.notices?.length)return null;
  return <ThreadLinkContext.Provider value={(id,messageId)=>openThread(host,id,messageId)}><div className="bots-notices">{detail.notices.map(notice=><article className="ui-card bots-card" key={notice.id}>
    <header><strong>Report · {botAgo(notice.createdAt)}</strong>
      <button className="icon-button" aria-label="Close this topic" title="Close this topic" disabled={action.busy} onClick={()=>void action.run(async()=>unwrap(await window.nexus.call(host.serverId,"dismissBotAsk",detail.bot.id,notice.id)))}><X size={15}/></button></header>
    <BotReport text={botNoticeText(notice,false)}/>
  </article>)}{action.error&&<p className="error" role="alert">{action.error}</p>}</div></ThreadLinkContext.Provider>;
}

const THREAD_STATES:Record<BotWorkRow["state"],string>={attention:"Needs attention",running:"Running",failed:"Failed",done:"Finished",unknown:"Unconfirmed"};

function BotThreads({host,detail,openThread,openChat}:{host:HostStatus;detail:BotDetail;openThread:OpenThread;openChat?:()=>void}){
  const threads=useQuery({queryKey:[...botsKey(host),"threads"],enabled:host.state==="connected",queryFn:()=>window.nexus.call(host.serverId,"listBotThreads").then(unwrap),refetchInterval:15000});
  const rows=botWorkRows(detail.workThreads,threads.data?.conversations??[]);
  const line=(row:BotWorkRow)=><button className="ui-list-row bots-row" key={row.conversationId} onClick={()=>openThread(host,row.conversationId)}>
    <span>{row.title??"Untitled"}</span><span className="ui-list-row-meta">{[THREAD_STATES[row.state],row.projectName,botAgo(row.updatedAt)].filter(Boolean).join(" · ")}</span>
  </button>;
  return <>
    <h2>Active threads</h2>
    {rows.active.length?<div className="ui-card">{rows.active.map(line)}</div>:<div className="bots-threads-empty">
      <Layers size={22} aria-hidden="true"/>
      <strong>No active threads</strong>
      <p className="meta">Work threads delegated by {detail.bot.name||"this Bot"} will appear here.</p>
      {openChat&&<button className="secondary" onClick={openChat}>Go to Chat</button>}
    </div>}
    {!!rows.completed.length&&<><h2>Recently finished</h2><div className="ui-card">{rows.completed.map(line)}</div></>}
  </>;
}

function BotAutomations({host,detail}:{host:HostStatus;detail:BotDetail}){
  const action=useBotAction(host);
  const [editor,setEditor]=useState<{kind:"create"}|{kind:"edit";job:ScheduledTask}|null>(null);
  const openAutomation=(item:BotAutomation)=>{
    if(item.trigger.kind!=="schedule")return;
    void action.run(async()=>{
      const job=unwrap(await window.nexus.call(host.serverId,"getScheduledTask",item.id));
      setEditor({kind:"edit",job});
    });
  };
  const toggleAutomation=(item:BotAutomation)=>{
    void action.run(async()=>{
      unwrap(await window.nexus.call(host.serverId,"setAutomationEnabled",item.id,!item.enabled,item.revision));
    });
  };
  const automations=detail.automations??[];
  return <>
    <div className="bots-file-header"><h2>Automations</h2><button className="secondary" disabled={action.busy||host.state!=="connected"} onClick={()=>setEditor({kind:"create"})}>New automation</button></div>
    {action.error&&<p className="error" role="alert">{action.error}</p>}
    <div className="ui-card">{automations.map(item=>{
      const liveness=botAutomationLiveness(item,Boolean(detail.bot.pausedAt));
      const timing=item.trigger.kind==="schedule"?scheduleLabel(item.trigger.schedule):`Event · ${item.trigger.event}`;
      return <div className="ui-list-row" key={item.id}>
        <div>
          <div>{item.name}</div>
          <div className={liveness.tone==="error"?"error":"ui-list-row-meta"}>{timing} · {liveness.text}</div>
        </div>
        <div className="inline-actions">
          <button className="secondary" disabled={action.busy||item.running} onClick={()=>toggleAutomation(item)}>{item.enabled?"Pause":"Resume"}</button>
          {item.trigger.kind==="schedule"&&<button className="secondary" disabled={action.busy} onClick={()=>openAutomation(item)}>Edit</button>}
        </div>
      </div>;
    })}{!automations.length&&<div className="ui-empty">No automations</div>}</div>
    {editor&&<ScheduledTaskDialog host={host} job={editor.kind==="edit"?editor.job:undefined} bot={{id:detail.bot.id,name:detail.bot.name}} close={()=>setEditor(null)}/>}
  </>;
}

function FileEditor({host,detail,field,title}:{host:HostStatus;detail:BotDetail;field:"agentsMd"|"memoryMd";title:string}){
  const action=useBotAction(host);
  // While editing, the base text and draft stay fixed against background refreshes.
  const [edit,setEdit]=useState<{base:string;value:string}|null>(null);
  const current=detail[field]??"";
  const save=async()=>{
    if(!edit)return;
    const saved=await action.run(async()=>{
      const latest=unwrap(await window.nexus.call(host.serverId,"getBot",detail.bot.id));
      if((latest[field]??"")!==edit.base)throw new Error("bot_revision_conflict");
      unwrap(await window.nexus.call(host.serverId,"updateBot",detail.bot.id,{expectedRevision:latest.bot.revision,...(field==="agentsMd"?{agentsMd:edit.value}:{memoryMd:edit.value})}));
    });
    if(saved)setEdit(null);
  };
  return <section className="bots-file">
    <div className="bots-file-header"><h2>{title}</h2><div className="inline-actions">
      {edit?<><button className="secondary" onClick={()=>setEdit(null)}>Cancel</button><button className="primary" disabled={action.busy||edit.value===edit.base} onClick={()=>void save()}>Save</button></>:
        <button className="secondary" disabled={action.busy} onClick={()=>setEdit({base:current,value:current})}>Edit</button>}
    </div></div>
    <textarea aria-label={title} readOnly={!edit} value={edit?edit.value:current} onChange={e=>setEdit(old=>old&&{...old,value:e.target.value})} rows={10} spellCheck={false}/>
    {action.error&&<p className="error" role="alert">{action.error}</p>}
  </section>;
}

function Setup({host,detail,deleted}:{host:HostStatus;detail:BotDetail;deleted:()=>void}){
  const bot=detail.bot;
  const action=useBotAction(host);
  const projects=useQuery({queryKey:[...hostKey(host),"projects"],enabled:host.state==="connected",queryFn:()=>window.nexus.call(host.serverId,"listProjects").then(unwrap)});
  const [name,setName]=useState<string|null>(null);
  const [limit,setLimit]=useState<string|null>(null);
  const [confirm,setConfirm]=useState<{title:string;message:string;run:()=>Promise<unknown>}|null>(null);
  const [notice,setNotice]=useState("");
  const partial=(failed:number)=>setNotice(failed?failed+" items could not be stopped or archived. Run it again.":"");
  const update=(patch:{name?:string;projectIds?:string[]|null;homeToolProfile?:BotHomeToolProfile|null;dailyWakeLimit?:number})=>action.run(async()=>unwrap(await window.nexus.call(host.serverId,"updateBot",bot.id,{expectedRevision:bot.revision,...patch})));
  const limitValue=limit!==null&&/^\d{1,4}$/.test(limit)&&Number(limit)<=1000?Number(limit):null;
  const toolPreset=botHomeToolProfilePreset(bot);
  const capabilities=detail.homeToolCapabilities;
  const capabilityOrder:BotHomeToolBackend[]=["claude","codex","antigravity","opencode"];
  return <>
    <h2>Bot name</h2>
    <div className="inline-actions">
      <input aria-label="Bot name" maxLength={80} disabled={action.busy} value={name??bot.name} onChange={e=>setName(e.target.value)}/>
      <button className="secondary" disabled={action.busy||!name?.trim()||name.trim()===bot.name}
        onClick={()=>void update({name:name!.trim()}).then(saved=>{if(saved)setName(null);})}>Save</button>
    </div>
    <FileEditor host={host} detail={detail} field="agentsMd" title="AGENTS.md"/>
    <FileEditor host={host} detail={detail} field="memoryMd" title="MEMORY.md"/>
    <MemoryUndo host={host} detail={detail}/>
    <h2>Target Projects</h2>
    <div className="ui-card bots-card">
      <label><input type="checkbox" checked={bot.projectIds===null} disabled={action.busy} onChange={e=>void update({projectIds:e.target.checked?null:[]})}/> All Projects</label>
      {bot.projectIds!==null&&projects.data?.projects.map(project=><label key={project.id}><input type="checkbox" checked={bot.projectIds!.includes(project.id)} disabled={action.busy}
        onChange={e=>void update({projectIds:e.target.checked?[...bot.projectIds!,project.id]:bot.projectIds!.filter(id=>id!==project.id)})}/> {project.name}</label>)}
    </div>
    <h2>Daily wake limit</h2>
    <div className="inline-actions"><input type="number" min={0} max={1000} aria-label="Daily wake limit" value={limit??String(bot.dailyWakeLimit)} onChange={e=>setLimit(e.target.value)}/>
      <button className="secondary" disabled={action.busy||limitValue===null||limitValue===bot.dailyWakeLimit} onClick={()=>void update({dailyWakeLimit:limitValue!}).then(saved=>{if(saved)setLimit(null);})}>Save</button></div>
    <h2>Home tool profile</h2>
    <div className="ui-card bots-card">
      {([
        ["standard","Standard","Inherit full Host MCP servers and Skills on Home."],
        ["orchestrator","Orchestrator","Lightweight Bot Home profile (Work Threads keep full tools)."]
      ] as Array<[BotHomeToolProfilePreset,string,string]>).map(([preset,label,description])=><label key={preset}>
        <input type="radio" name={"home-tool-profile-"+bot.id} value={preset} checked={toolPreset===preset} disabled={action.busy}
          onChange={()=>void update({homeToolProfile:{profile:preset}})}/> {label} <span className="meta">— {description}</span>
      </label>)}
      <p className="meta">Applies to Bot Home only (Work Threads never inherit restrictions). Changes take effect on the next new session or after Reset Home (Claude applies MCP config on the next turn).</p>
      {capabilities&&<div className="meta">
        {capabilityOrder.map(kind=>{
          const cap=capabilities.backends[kind];
          if(!cap)return null;
          const active=capabilities.homeBackend===kind;
          return <p key={kind} title={cap.note}><strong>{kind}{active?" (Home)":""}</strong>: MCP {botHomeToolControlLabel(cap.mcpControl)} · Skills {botHomeToolControlLabel(cap.skillControl)} — {cap.note}</p>;
        })}
      </div>}
    </div>
    <h2>Controls</h2>
    <div className="inline-actions">
      <button className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>unwrap(await window.nexus.call(host.serverId,bot.pausedAt?"resumeBot":"pauseBot",bot.id)))}>{bot.pausedAt?"Resume":"Pause"}</button>
      <button className="danger-button" disabled={action.busy} onClick={()=>setConfirm({title:"Stop All",message:"Pause the Bot and interrupt its running work.",run:async()=>partial(unwrap(await window.nexus.call(host.serverId,"stopAllBot",bot.id)).failed.length)})}>Stop All</button>
      <button className="danger-button" disabled={action.busy} onClick={()=>setConfirm({title:"Reset Home",message:"Start with fresh context. Chat history, files, checks and threads remain.",run:async()=>unwrap(await window.nexus.call(host.serverId,"resetBotHome",bot.id))})}>Reset Home</button>
      {!bot.isLeader&&<button className="danger-button" disabled={action.busy} onClick={()=>setConfirm({title:"Delete Bot",message:"Stop its work and delete this Bot. Threads are archived and history is kept. This cannot be undone.",run:async()=>{
        const result=unwrap(await window.nexus.call(host.serverId,"deleteBot",bot.id));
        partial(result.failed.length+result.archiveFailed.length);deleted();
      }})}>Delete Bot</button>}
    </div>
    {notice&&<p className="error" role="alert">{notice}</p>}
    {action.error&&<p className="error" role="alert">{action.error}</p>}
    {confirm&&<Modal title={confirm.title} close={()=>setConfirm(null)}>
      <p>{confirm.message}</p>
      <div className="inline-actions"><button className="secondary" onClick={()=>setConfirm(null)}>Cancel</button>
        <button className="danger-button" disabled={action.busy} onClick={()=>{const run=confirm.run;setConfirm(null);void action.run(run);}}>{confirm.title}</button></div>
    </Modal>}
  </>;
}

const BOT_TABS:[BotSegment,string][]=[["chat","Chat"],["threads","Threads"],["automations","Automations"],["setup","Setup"]];

function BotPane({host,botId,segment,setSegment,openThread,renderChat,deleted}:{host:HostStatus;botId:string;segment:BotSegment;setSegment:(segment:BotSegment)=>void;openThread:OpenThread;renderChat:RenderChat;deleted:()=>void}){
  const detail=useQuery({queryKey:[...botsKey(host),"detail",botId],enabled:host.state==="connected",queryFn:()=>window.nexus.call(host.serverId,"getBot",botId).then(unwrap),refetchInterval:15000});
  const data=detail.data;
  const homeId=data?.bot.homeConversationId;
  const isChat=segment==="chat";
  return <>
    <div className="workspace-tabs" role="tablist" aria-label="Bot sections">{BOT_TABS.map(([id,label])=><button key={id} role="tab" aria-selected={segment===id} onClick={()=>setSegment(id)}>{label}</button>)}</div>
    <div className={isChat?"bots-chat-body":"bots-body"}>
      {data?.bot.pausedAt&&<p className={isChat?"meta bots-chat-meta":"meta"}>Paused</p>}
      {data&&detail.isError&&<p className={isChat?"error bots-chat-meta":"error"}>Unconfirmed · showing last known</p>}
      {!data?<div className={isChat?"bots-body":undefined}>{detail.isError?<p className="error">Bot unavailable. <button onClick={()=>void detail.refetch()}>Retry</button></p>:<p className="meta">Loading Bot…</p>}</div>:
        segment==="chat"?<><Notices host={host} detail={data} openThread={openThread}/>{homeId?<div className="bots-chat-frame">{renderChat(host,homeId)}</div>:<div className="bots-body"><p className="meta">The Bot chat is not ready yet.</p></div>}</>:
        segment==="threads"?<BotThreads host={host} detail={data} openThread={openThread} openChat={()=>setSegment("chat")}/>:
        segment==="automations"?<BotAutomations host={host} detail={data}/>:
        <Setup host={host} detail={data} deleted={deleted}/>}
    </div>
  </>;
}

/** What the Bots area remembers while another area is in front. */
export type BotChoice={bots:Record<string,string>;segments:Record<string,BotSegment>;expanded:Record<string,boolean>;creating:string|null};
export const noBotChoice:BotChoice={bots:{},segments:{},expanded:{},creating:null};

type Choice={hosts:HostStatus[];hostId:string;choice:BotChoice;setChoice:(update:(old:BotChoice)=>BotChoice)=>void};

function botChoiceKey(host:HostStatus,botId:string){return host.serverId+":"+botId;}
function activeSegment(choice:BotChoice,host:HostStatus,botId:string):BotSegment{return choice.segments[botChoiceKey(host,botId)]??"chat";}

function useBotDirectory({hosts,hostId,choice}:Choice){
  const connected=hosts.filter(host=>host.state==="connected");
  const host=connected.find(item=>item.serverId===hostId)??connected[0];
  const list=useQuery({queryKey:host?[...botsKey(host),"list"]:["bots","none"],enabled:!!host,retry:false,refetchInterval:30000,
    queryFn:()=>window.nexus.call(host!.serverId,"listBots").then(unwrap)});
  const bots=orderBots(list.data?.bots??[]);
  const bot=host?selectedBot(bots,choice.bots[host.serverId]??null):undefined;
  return {connected,host,list,bots,bot,leader:bots.find(item=>item.isLeader)};
}

function BotTreeThreads({host,botId,openThread}:{host:HostStatus;botId:string;openThread:OpenThread}){
  const detail=useQuery({queryKey:[...botsKey(host),"detail",botId],enabled:host.state==="connected",queryFn:()=>window.nexus.call(host.serverId,"getBot",botId).then(unwrap),refetchInterval:15000});
  const threads=useQuery({queryKey:[...botsKey(host),"threads"],enabled:host.state==="connected",queryFn:()=>window.nexus.call(host.serverId,"listBotThreads").then(unwrap),refetchInterval:15000});
  if(!detail.data?.workThreads.length)return null;
  const rows=botWorkRows(detail.data.workThreads,threads.data?.conversations??[]);
  const shown=[...rows.active,...rows.completed].slice(0,6);
  if(!shown.length)return null;
  return <div className="bot-tree-threads">{shown.map(row=><button key={row.conversationId} className="nav-button bot-thread-row" title={row.title??"Untitled"} onClick={()=>openThread(host,row.conversationId)}>
    <span className={"thread-dot "+(row.state==="attention"?"attention":row.state==="running"?"running":"")} aria-hidden="true"/>
    <span className="nav-label">{row.title??"Untitled"}</span>
  </button>)}</div>;
}

function BotButtons({directory,setChoice,className}:{directory:ReturnType<typeof useBotDirectory>;setChoice:Choice["setChoice"];className:string}){
  const {host,bots,bot,leader}=directory;
  if(!host)return null;
  return <>
    {bots.map(item=><button key={item.id} className={className} aria-pressed={item.id===bot?.id} onClick={()=>setChoice(old=>({...old,bots:{...old.bots,[host.serverId]:item.id}}))}><span className="nav-label">{item.name}</span></button>)}
    {leader?.homeConversationId&&<button className={className} aria-label="New Bot" title="New Bot" onClick={()=>setChoice(old=>({...old,creating:""}))}><Plus size={14}/>{className==="nav-button"&&<span className="nav-label">New Bot</span>}</button>}
  </>;
}

export function BotsNavigator({setHostId,openThread,...props}:Choice&{setHostId:(id:string)=>void;openThread:OpenThread}){
  const {hosts,choice,setChoice}=props;
  const directory=useBotDirectory(props);
  const {connected,host,bots,bot,leader}=directory;
  const needsYou=useBotNeedsYou(hosts);
  const hostItems=host?needsYou.queries[hosts.indexOf(host)]?.data?.items??[]:[];
  const select=(targetBot:BotSummary,segment?:BotSegment)=>host&&setChoice(old=>{
    const key=botChoiceKey(host,targetBot.id);
    return {
      ...old,
      bots:{...old.bots,[host.serverId]:targetBot.id},
      segments:segment?{...old.segments,[key]:segment}:old.segments,
      expanded:{...old.expanded,[key]:true}
    };
  });
  const toggle=(targetBot:BotSummary)=>host&&setChoice(old=>{
    const key=botChoiceKey(host,targetBot.id);
    const current=old.expanded[key]??(targetBot.id===bot?.id);
    return {...old,expanded:{...old.expanded,[key]:!current}};
  });
  return <div className="sidebar-scroll">
    {connected.length>1&&<>
      <h3 className="nav-heading">Host</h3>
      <HostList hosts={connected} selected={host?.serverId??""} select={setHostId}/>
    </>}
    <h3 className="nav-heading">Bots</h3>
    {!host?<p className="empty-small">No connected host</p>:<div className="bot-tree" role="group" aria-label="Bots">
      {bots.map(item=>{
        const key=botChoiceKey(host,item.id);
        const isCurrent=item.id===bot?.id;
        const expanded=choice.expanded[key]??isCurrent;
        const segment=activeSegment(choice,host,item.id);
        const waiting=hostItems.filter(entry=>entry.botId===item.id).length;
        const navItem=(id:BotSegment,label:string,Icon:typeof MessageSquare)=><button key={id} className="nav-button bot-leaf" aria-pressed={isCurrent&&segment===id} onClick={()=>select(item,id)}>
          <Icon size={14} aria-hidden="true"/><span className="nav-label">{label}</span>
        </button>;
        return <div className="bot-node" key={item.id}>
          <div className={"project-row"+(isCurrent?" selected":"")}>
            <button className="icon-button project-chevron" aria-label={(expanded?"Collapse ":"Expand ")+item.name} aria-expanded={expanded} onClick={()=>toggle(item)}>
              {expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}
            </button>
            <button className="project-toggle" aria-pressed={isCurrent} onClick={()=>select(item)}>
              <span className="nav-label">{item.name}</span>
              {waiting>0&&<span className="project-attention" aria-label={waiting+" waiting"}>{waiting}</span>}
            </button>
          </div>
          {expanded&&<div className="bot-children">
            {navItem("chat","Chat",MessageSquare)}
            {navItem("threads","Threads",Layers)}
            <BotTreeThreads host={host} botId={item.id} openThread={openThread}/>
            {navItem("automations","Automations",CalendarClock)}
            {navItem("setup","Setup",SlidersHorizontal)}
          </div>}
        </div>;
      })}
      {leader?.homeConversationId&&<button className="nav-button bot-new-entry" aria-label="New Bot" title="New Bot" onClick={()=>setChoice(old=>({...old,creating:""}))}><Plus size={14}/><span className="nav-label">New Bot</span></button>}
    </div>}
  </div>;
}

export function BotsView({setHostId,picker,openThread,renderChat,requestBot,...props}:Choice&{setHostId:(id:string)=>void;picker:boolean;openThread:OpenThread;renderChat:RenderChat;requestBot:(host:HostStatus,leaderThreadId:string,prompt:string)=>void}){
  const {hosts,choice,setChoice}=props;
  const directory=useBotDirectory(props);
  const {connected,host,list,bots,bot,leader}=directory;
  const needsYou=useBotNeedsYou(hosts);
  const creating=choice.creating;
  const setCreating=(value:string|null)=>setChoice(old=>({...old,creating:value}));
  if(!host)return <div className="page-view"><header className="page-header"><div><h1>Bots</h1></div></header><div className="page-body"><p className="meta">Connect a host to use Bots.</p></div></div>;
  const items=needsYou.queries[hosts.indexOf(host)]?.data?.items??[];
  const unsupported=list.error instanceof Error&&"kind" in list.error&&list.error.kind==="not_found";
  const segment=bot?activeSegment(choice,host,bot.id):"chat";
  const setSegment=(next:BotSegment)=>bot&&setChoice(old=>({...old,segments:{...old.segments,[botChoiceKey(host,bot.id)]:next}}));
  return <div className={"bots-view"+(bot&&segment==="chat"?" is-chat":"")}>
    <header className="page-header bots-header">
      <div className="bots-header-title">
        <h1>{bot?.name??"Bots"}</h1>
      </div>
      <div className="bots-header-actions">
        {bot&&<NeedsYou key={host.serverId} host={host} items={items} bots={bots} openThread={openThread} compact/>}
        {picker&&connected.length>1&&<select aria-label="Bot host" value={host.serverId} onChange={e=>setHostId(e.target.value)}>{connected.map(item=>{
          const count=needsYou.queries[hosts.indexOf(item)]?.data?.totalCount;
          return <option key={item.serverId} value={item.serverId}>{item.name}{count?" ("+count+")":""}</option>;
        })}</select>}
      </div>
    </header>
    {bot?<>
      {picker&&<div className="bots-pills" role="group" aria-label="Bots"><BotButtons directory={directory} setChoice={setChoice} className="bots-pill"/></div>}
      <BotPane key={host.serverId+":"+bot.id} host={host} botId={bot.id} segment={segment} setSegment={setSegment} openThread={openThread} renderChat={renderChat} deleted={()=>setChoice(old=>({...old,bots:{...old.bots,[host.serverId]:""}}))}/>
    </>:<div className="bots-body">{list.isLoading?<p className="meta">Loading Bots…</p>:unsupported?<p className="meta">This host does not support Bots yet. Update the host.</p>:
      list.isError?<p className="error">Bots unavailable. <button onClick={()=>void list.refetch()}>Retry</button></p>:<p className="meta">No Bots</p>}</div>}
    {creating!==null&&leader?.homeConversationId&&<Modal title="New Bot" close={()=>setCreating(null)}>
      <label className="field">What should the Bot take care of?<textarea aria-label="Bot role" rows={5} autoFocus value={creating} onChange={e=>setCreating(e.target.value)}/></label>
      <div className="inline-actions"><button className="primary" disabled={!creating.trim()} onClick={()=>{setCreating(null);requestBot(host,leader.homeConversationId!,botCreationPrompt(creating));}}>Review with {leader.name || "Nex"}</button></div>
    </Modal>}
  </div>;
}
