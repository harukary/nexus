import React, { useState } from "react";
import { ActivityIndicator, Alert, Keyboard, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import {skipToken,useQuery,useQueryClient} from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Clock, Plus, Trash2 } from "lucide-react-native";
import {randomUUID} from "expo-crypto";
import {submitManualRun,manualRunSlot} from "@nexus/client/automations";
import type { NexusApiClient } from "@nexus/client/client";
import type { ConversationSummary, ScheduledTask, ScheduledTaskCondition, ScheduledTaskSchedule, ScheduledTaskSettings } from "@nexus/client/types";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { ASCII_INPUT_PROPS } from "../../components/keyboard";
import { useTheme } from "../../theme";
import { useScreenActive } from "../../state/screenActivity";
import {runningSheetInterval} from "../../utils/pollingPolicy";
import { useI18n } from "../../i18n/I18nProvider";
import { useDecisionModel } from "./DecisionModelSection";
import { DECISION_MODEL_AUTH_OFF_MESSAGE, DECISION_PROMPT_TEMPLATES, insertDecisionTemplate } from "@nexus/client/decisionModel";
import { conversationDisplayName } from "../../utils/conversationName";
import { conditionLabel, deviceTimeZone, fromScheduleForm, scheduleLabel, toCondition, toScheduleForm, WEEKDAYS } from "../../utils/scheduledTasks";

const scheduleOptions: Array<[ScheduledTaskSchedule["kind"],string]>=[
  ["at","Once"],["every","Every N seconds"],["hourly","Hourly"],["interval","Aligned interval"],["daily","Daily"],["weekly","Weekly"]
];
const conditionOptions: Array<[ScheduledTaskCondition["kind"],string]>=[
  ["command_success","Exit code 0"],["command_exit_code","Exit code"],["stdout_contains","Output contains"],["stdout_regex","Output matches"],["stdout_changed","Output changed"],["always","Always"]
];
type Mode={kind:"list"}|{kind:"create"}|{kind:"edit";id:string};
type ConversationRef={id:string;title:string};
type BotRef={id:string;name:string};
type TargetSelection=({kind:"existing"}&ConversationRef)|{kind:"new";projectId:string;projectName:string};
type Props={
  client:NexusApiClient;
  serverId:string;
  deviceId:string;
  conversation?:ConversationRef;
  bot?:BotRef;
  initialJobId?:string;
  startCreate?:boolean;
  allowCreate?:boolean;
  onClose:()=>void;
  onOpenRunHistory?:(jobId:string)=>void;
};
function failure(error:unknown):string {
  const message=error instanceof Error?error.message:String(error);
  if(message.includes("scheduled_task_changed"))return "This task was changed elsewhere. Close and reopen it to load the latest settings.";
  if(message.includes("scheduled_task_running")||message.includes("already_running"))return "The task is running. Try again when it finishes.";
  if(message.includes("scheduled_time_must_be_future"))return "Choose a future date and time.";
  if(message.includes("probe_failed"))return "The trigger failed or exceeded the test timeout. No agent was started.";
  return message;
}
export function ScheduledTasksSheet({client,serverId,deviceId,conversation,bot,initialJobId,startCreate,allowCreate=true,onClose,onOpenRunHistory}:Props) {
  const {theme}=useTheme();
  const {colors}=theme;
  const queryClient=useQueryClient();
  const active=useScreenActive();
  const [mode,setMode]=useState<Mode>(initialJobId?{kind:"edit",id:initialJobId}:startCreate?{kind:"create"}:{kind:"list"});
  const [pickingTarget,setPickingTarget]=useState(false);
  const list=useQuery({
    queryKey:["scheduled-tasks",serverId,deviceId,conversation?.id??(bot?`bot:${bot.id}`:"all")],
    queryFn:()=>client.listScheduledTasks(bot?{botId:bot.id}:conversation?.id),
    enabled:active&&mode.kind==="list",
    refetchInterval:query=>active?runningSheetInterval(Boolean(query.state.data?.some(task=>task.running))):false
  });
  const detail=useQuery({
    queryKey:["scheduled-task",serverId,deviceId,mode.kind==="edit"?mode.id:""],
    queryFn:()=>client.getScheduledTask(mode.kind==="edit"?mode.id:""),
    enabled:active&&mode.kind==="edit",
    staleTime:0,
    refetchOnMount:"always",
    refetchInterval:query=>active?runningSheetInterval(Boolean(query.state.data?.running)):false
  });
  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({queryKey:["scheduled-tasks",serverId]}),
      queryClient.invalidateQueries({queryKey:["scheduled-task",serverId]}),
      queryClient.invalidateQueries({queryKey:["system-activity",serverId]}),
      queryClient.invalidateQueries({queryKey:["automations",serverId]}),
      queryClient.invalidateQueries({queryKey:["bots",serverId]}),
      queryClient.invalidateQueries({queryKey:["bot",serverId]}),
      queryClient.invalidateQueries({queryKey:["conversations",serverId]}),
      queryClient.invalidateQueries({queryKey:["snapshot",serverId]})
    ]);
  }
  const back=()=>setMode({kind:"list"});
  const editing=mode.kind==="edit";
  const job=editing?detail.data:undefined;
  // Keep the editor mounted while its own mutation invalidates queries; its local draft is independent of server polling.
  return <BottomSheetModal visible expanded title={pickingTarget?"Select conversation":mode.kind==="list"?"Scheduled Tasks":mode.kind==="create"?"New Scheduled Task":"Scheduled Task"}
    scrollResetKey={pickingTarget?"target":mode.kind} onClose={()=>{if(pickingTarget){Keyboard.dismiss();setPickingTarget(false);}else onClose();}}>
    {mode.kind==="list"?<>
      {conversation?<Text style={{fontSize:13,color:colors.fg.secondary}}>{conversation.title}</Text>:null}
      {allowCreate?<Pressable accessibilityRole="button" onPress={()=>setMode({kind:"create"})} style={[styles.action,{borderColor:colors.border.default}]}><Plus size={17} color={colors.accent.text}/><Text style={{color:colors.accent.text,fontWeight:"600"}}>New Scheduled Task</Text></Pressable>:null}
      {list.isLoading?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {list.isError?<Pressable onPress={()=>void list.refetch()}><Text style={{color:colors.status.danger}}>Could not load tasks. Tap to retry.</Text></Pressable>:null}
      {list.data?.map(task=><Pressable key={task.id} accessibilityRole="button" onPress={()=>setMode({kind:"edit",id:task.id})} style={[styles.row,{borderColor:colors.border.subtle}]}>
        <Clock size={17} color={colors.fg.secondary}/><View style={{flex:1,gap:3}}><Text style={{color:colors.fg.primary,fontWeight:"600"}}>{task.name}</Text><Text style={{color:colors.fg.secondary,fontSize:12}}>{task.running?"Running":task.enabled?"Enabled":"Paused"} · {scheduleLabel(task.schedule)}{task.conditional?" · Conditional":""}</Text></View><ChevronRight size={16} color={colors.fg.muted}/>
      </Pressable>)}
      {list.isSuccess&&!list.data.length?<Text style={{color:colors.fg.muted}}>No scheduled tasks.</Text>:null}
    </>:<>
      {!pickingTarget&&!initialJobId&&!startCreate?<Pressable accessibilityRole="button" onPress={back} style={{flexDirection:"row",alignItems:"center",gap:6,minHeight:36}}><ArrowLeft size={16} color={colors.accent.text}/><Text style={{color:colors.accent.text}}>Scheduled Tasks</Text></Pressable>:null}
      {editing&&detail.isError?<Pressable onPress={()=>void detail.refetch()}><Text style={{color:colors.status.danger}}>Could not load task. Tap to retry.</Text></Pressable>:null}
      {editing&&!job&&!detail.isError?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {mode.kind==="create"||job?<TaskEditor key={job?.id??"new"} client={client} serverId={serverId} deviceId={deviceId} conversation={conversation} bot={bot} job={job} pickingTarget={pickingTarget} onPickingTarget={setPickingTarget} onOpenRunHistory={job&&onOpenRunHistory?()=>onOpenRunHistory(job.id):undefined} onChanged={refresh} onDone={initialJobId||startCreate?onClose:back}/>:null}
    </>}
  </BottomSheetModal>;
}

function TaskEditor({client,serverId,deviceId,conversation,bot,job,pickingTarget,onPickingTarget,onOpenRunHistory,onChanged,onDone}:{
  client:NexusApiClient;serverId:string;deviceId:string;conversation?:ConversationRef;bot?:BotRef;job?:ScheduledTask;
  pickingTarget:boolean;onPickingTarget:(value:boolean)=>void;onOpenRunHistory?:()=>void;onChanged:()=>Promise<void>;onDone:()=>void;
}) {
  const {theme}=useTheme();
  const {colors,radius}=theme;
  const [saved,setSaved]=useState(job);
  const qc=useQueryClient();
  const slot=manualRunSlot(serverId,deviceId,saved?.id,saved?.configVersion);
  const retry=Boolean(useQuery<string|null>({...slot,queryFn:skipToken}).data);
  const [name,setName]=useState(job?.name??"");
  const [message,setMessage]=useState(job?.message??"");
  const [enabled,setEnabled]=useState(job?.enabled??true);
  const [deleteAfterRun,setDeleteAfterRun]=useState(job?.deleteAfterRun??false);
  const [schedule,setSchedule]=useState(()=>toScheduleForm(job?.schedule));
  const originalCondition=job?.condition;
  const [conditionKind,setConditionKind]=useState<ScheduledTaskCondition["kind"]>(originalCondition?.kind??"command_success");
  const [conditionValue,setConditionValue]=useState(originalCondition?.kind==="command_exit_code"?String(originalCondition.exitCode):originalCondition?.kind==="stdout_contains"?originalCondition.value:originalCondition?.kind==="stdout_regex"?originalCondition.pattern:"");
  const [flags,setFlags]=useState(originalCondition?.kind==="stdout_regex"?originalCondition.flags??"":"");
  const [target,setTarget]=useState<TargetSelection|null>(null);
  const [targetMode,setTargetMode]=useState<"existing"|"new">("existing");
  const [decisionEnabled,setDecisionEnabled]=useState(job?.decision?.enabled??false);
  const [decisionPrompt,setDecisionPrompt]=useState(job?.decision?.prompt??"");
  const decisionModel=useDecisionModel(client,serverId,deviceId);
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [search,setSearch]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [testResult,setTestResult]=useState("");
  const [uncertain,setUncertain]=useState(false);
  const runtime=job??saved;
  const running=Boolean(runtime?.running);
  const configChanged=Boolean(job&&saved&&job.configVersion!==saved.configVersion);
  const canChooseTarget=!saved&&!conversation&&!bot;
  const projects=useQuery({queryKey:["projects",serverId,deviceId],queryFn:()=>client.listProjects(),enabled:canChooseTarget&&pickingTarget&&targetMode==="new"});
  const available=useQuery({
    queryKey:["scheduled-task-targets",serverId,deviceId,search.trim()],
    queryFn:async()=>{
      const page=await client.listConversations({limit:100,q:search.trim()||undefined,order:"recent"});
      return page.conversations.filter(c=>!c.archivedAt&&!c.conversationId.startsWith("system:"));
    },
    enabled:canChooseTarget&&pickingTarget&&targetMode==="existing"
  });
  const linked=useQuery({
    queryKey:["scheduled-task-linked",serverId,deviceId,saved?.conversationId],
    queryFn:()=>client.getConversation(saved!.conversationId!),
    enabled:Boolean(saved?.conversationId&&!conversation)
  });
  const label=(value:string)=><Text style={{fontSize:13,fontWeight:"600",color:colors.fg.secondary}}>{value}</Text>;
  const field=(labelText:string,value:string,onChange:(s:string)=>void,options:{multiline?:boolean;ascii?:boolean;placeholder?:string;editable?:boolean}={})=><View style={{gap:5}}>
    {label(labelText)}
    <TextInput accessibilityLabel={labelText} value={value} onChangeText={onChange} editable={!busy&&options.editable!==false} multiline={options.multiline} placeholder={options.placeholder} placeholderTextColor={colors.fg.muted} {...(options.ascii?ASCII_INPUT_PROPS:{})} style={[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.sm},options.multiline&&{minHeight:104,textAlignVertical:"top"}]}/>
  </View>;
  const choices=<T extends string|number>(items:Array<[T,string]>,selected:T,onChange:(v:T)=>void)=><View style={styles.choices}>{items.map(([id,title])=><Pressable key={id} disabled={busy} accessibilityRole="button" accessibilityState={{selected:id===selected}} onPress={()=>onChange(id)} style={[styles.choice,{borderColor:id===selected?colors.accent.text:colors.border.subtle,backgroundColor:id===selected?colors.accent.soft:"transparent",borderRadius:radius.sm}]}><Text style={{color:id===selected?colors.accent.text:colors.fg.secondary,fontSize:13,fontWeight:id===selected?"600":"400"}}>{title}</Text></Pressable>)}</View>;
  const button=(title:string,run:()=>void,opts:{disabled?:boolean;primary?:boolean;danger?:boolean}={})=><Pressable accessibilityRole="button" disabled={busy||opts.disabled} onPress={run} style={[styles.action,{opacity:busy||opts.disabled?0.45:1,borderColor:opts.danger?colors.status.danger:opts.primary?colors.accent.solid:colors.border.default,borderRadius:radius.sm,backgroundColor:opts.primary?colors.accent.solid:"transparent"}]}><Text style={{fontWeight:"600",color:opts.danger?colors.status.danger:opts.primary?colors.fg.onAccent:colors.fg.primary}}>{title}</Text></Pressable>;
  const updateSchedule=(patch:Partial<typeof schedule>)=>setSchedule(s=>({...s,...patch}));
  const condition=():ScheduledTaskCondition|null=>{
    if(!saved?.probe)return null;
    if(!originalCondition&&conditionKind==="command_success")return null;
    if(originalCondition?.kind==="stdout_contains"&&conditionKind==="stdout_contains"&&conditionValue===originalCondition.value)return originalCondition;
    if(originalCondition?.kind==="stdout_regex"&&conditionKind==="stdout_regex"&&conditionValue===originalCondition.pattern&&flags===(originalCondition.flags??""))return originalCondition;
    return toCondition(conditionKind,conditionValue,flags);
  };
  function buildSettings():ScheduledTaskSettings {
    if(!name.trim()||!message.trim())throw new Error("Enter a task name and instructions.");
    if(name.trim().length>200)throw new Error("Task names must be at most 200 characters.");
    const next=fromScheduleForm(schedule,saved?.schedule);
    const nextEnabled=saved?.enabled??enabled;
    if(nextEnabled&&next.kind==="at"&&next.atMs<=Date.now())throw new Error("Choose a future date and time.");
    return {name:name.trim(),message:message.trim(),enabled:nextEnabled,schedule:next,deleteAfterRun:next.kind==="at"?deleteAfterRun:saved?.schedule.kind===next.kind?saved.deleteAfterRun:false};
  }
  const decisionChanged=Boolean(saved?.probe)&&(decisionEnabled!==(saved?.decision?.enabled??false)||decisionPrompt.trim()!==(saved?.decision?.prompt??""));
  async function save() {
    if(busy||uncertain||configChanged||running)return;
    setError("");setTestResult("");
    let input:ScheduledTaskSettings;let nextCondition:ScheduledTaskCondition|null;
    try{input=buildSettings();nextCondition=condition();}
    catch(e){setError(failure(e));return;}
    if(!saved&&!target&&!conversation&&!bot){setError("Select or create a conversation.");return;}
    if(saved?.probe&&decisionEnabled&&!decisionPrompt.trim()){setError("Enter what the Decision filter should look for.");return;}
    setBusy(true);
    try{
      if(saved){
        const result=await client.updateScheduledTask(saved.id,{...input,expectedConfigVersion:saved.configVersion,...(saved.probe?{condition:nextCondition}:{}),
          ...(decisionChanged?{decision:{enabled:decisionEnabled,prompt:decisionPrompt.trim()}}:{})});
        setSaved(result);
      } else if (bot) {
        const result=await client.createScheduledTask({...input,botId:bot.id});
        setSaved(result);
      } else {
        let id=conversation?.id??(target?.kind==="existing"?target.id:undefined);
        if(!id&&target?.kind==="new"){
          const created=await client.createConversation({projectId:target.projectId,title:input.name});
          id=created.conversationId;
          setTarget({kind:"existing",id,title:created.title??input.name});
          void onChanged();
        }
        if(!id)throw new Error("Select or create a conversation.");
        const result=await client.createScheduledTask({...input,conversationId:id});
        setSaved(result);
      }
      await onChanged();
      onDone();
    }catch(e){
      setError(failure(e));
      if(!saved&&e instanceof Error&&("kind" in e)&&(e.kind==="uncertain"||e.kind==="network")){
        setUncertain(true);
        setError("The create request may have been accepted. Close this sheet and check the task list before creating again.");
        void onChanged();
      }
    }finally{setBusy(false);}
  }
  async function runSaved() {
    if(!saved||busy||configChanged||running)return;
    setBusy(true);setError("");setTestResult("");
    try{
      await submitManualRun(qc,slot,randomUUID,requestId=>client.runAutomation(saved.id,saved.configVersion,requestId));
      setTestResult("Run requested. Inspect its actual outcome in Run history.");
      await onChanged();
    }catch(e){setError(failure(e));}finally{setBusy(false);}
  }
  async function mutateEnabled() {
    if(!saved||busy||configChanged||running)return;
    setBusy(true);setError("");setTestResult("");
    try{
      const result=await client.setScheduledTaskEnabled(saved.id,!saved.enabled,saved.configVersion);
      setSaved(result);await onChanged();
    }catch(e){setError(failure(e));}finally{setBusy(false);}
  }
  async function remove() {
    if(!saved||busy||configChanged||running)return;
    setBusy(true);setError("");
    try{await client.deleteScheduledTask(saved.id,saved.configVersion);await onChanged();onDone();}
    catch(e){setError(failure(e));}finally{setBusy(false);}
  }
  async function test() {
    if(!saved||busy||configChanged||running)return;
    setBusy(true);setError("");setTestResult("");
    try{
      const result=await client.testScheduledTask(saved.id,saved.configVersion);
      setTestResult((result.matched?"Condition matched":"Condition not matched")+" · Exit code "+result.exitCode+". No agent was started.");
    }catch(e){setError(failure(e));}finally{setBusy(false);void onChanged();}
  }
  const selectTarget=(value:TargetSelection)=>{
    setTarget(value);
    Keyboard.dismiss();
    onPickingTarget(false);
  };
  const selectedConversation=(item:ConversationSummary)=>selectTarget({kind:"existing",id:item.conversationId,title:conversationDisplayName(item,"Untitled")});
  const targetTitle=bot?`Bot · ${bot.name}`:conversation?.title??(target?.kind==="existing"?target.title:target?.kind==="new"?"New conversation · "+target.projectName:undefined)??(linked.data?conversationDisplayName(linked.data,"Untitled"):saved?.target.kind==="bot"?"Bot":saved?.target.kind==="dedicated"?"Dedicated conversation":saved?.target.kind==="new_each_run"?"New conversation each run":saved?.conversationId);
  if(pickingTarget&&canChooseTarget)return <View style={{gap:12}}>
    {choices([["existing","Existing"],["new","New conversation"]],targetMode,setTargetMode)}
    {targetMode==="existing"?<>
      {field("Search conversations",search,setSearch,{placeholder:"Title or project"})}
      {available.isPending?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {available.isError?<Pressable accessibilityRole="button" onPress={()=>void available.refetch()}><Text style={{color:colors.status.danger}}>Could not load conversations. Tap to retry.</Text></Pressable>:null}
      {available.data?.map(c=><Pressable key={c.conversationId} accessibilityRole="button" disabled={busy} onPress={()=>selectedConversation(c)} style={[styles.row,{borderColor:colors.border.subtle}]}><View style={{flex:1}}><Text style={{color:colors.fg.primary}}>{conversationDisplayName(c,"Untitled")}</Text><Text style={{fontSize:12,color:colors.fg.secondary}}>{c.project?.name??"Other chats"}</Text></View><ChevronRight size={16} color={colors.fg.muted}/></Pressable>)}
      {available.isSuccess&&!available.data.length?<Text style={{color:colors.fg.muted}}>No matching conversations.</Text>:null}
    </>:<>
      {label("Select a project")}
      {projects.isLoading?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {projects.isError?<Pressable accessibilityRole="button" onPress={()=>void projects.refetch()}><Text style={{color:colors.status.danger}}>Could not load projects. Tap to retry.</Text></Pressable>:null}
      {projects.data?.projects.map(p=><Pressable key={p.id} accessibilityRole="button" disabled={busy} onPress={()=>selectTarget({kind:"new",projectId:p.id,projectName:p.name})} style={[styles.row,{borderColor:colors.border.subtle}]}><Text style={{flex:1,color:colors.fg.primary}}>{p.name}</Text><ChevronRight size={16} color={colors.fg.muted}/></Pressable>)}
      {projects.isSuccess&&!projects.data.projects.length?<Text style={{color:colors.fg.muted}}>No registered projects.</Text>:null}
    </>}
  </View>;
  const isDirty=Boolean(saved&&(
    name.trim()!==saved.name||
    message.trim()!==saved.message||
    deleteAfterRun!==saved.deleteAfterRun||
    JSON.stringify(schedule)!==JSON.stringify(toScheduleForm(saved.schedule))||
    decisionChanged||
    (saved.probe&&(
      conditionKind!==(originalCondition?.kind??"command_success")||
      conditionValue!==(originalCondition?.kind==="command_exit_code"?String(originalCondition.exitCode):originalCondition?.kind==="stdout_contains"?originalCondition.value:originalCondition?.kind==="stdout_regex"?originalCondition.pattern:"")||
      flags!==(originalCondition?.kind==="stdout_regex"?originalCondition.flags??"":"")
    ))
  ));
  return <View style={{gap:16}}>
    {saved?<View style={{gap:8,paddingBottom:12,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle}}>
      <Text style={{fontSize:13,color:isDirty?colors.status.attention:colors.fg.secondary}}>{isDirty?"Save changes before running":(running?"Running":runtime?.enabled?"Enabled":"Paused")+(runtime?.lastStatus?" · Last: "+runtime.lastStatus:"")+(runtime?.nextRunAtMs?" · Next: "+new Date(runtime.nextRunAtMs).toLocaleString("en-US"):"")}</Text>
      <View style={{flexDirection:"row",gap:8,flexWrap:"wrap"}}>
        {button(saved.enabled?"Pause":"Resume",()=>void mutateEnabled(),{disabled:running||configChanged})}
        {button(retry?"Retry same request":"Run Now",()=>Alert.alert(retry?"Retry the same request?":"Run saved task?",
          retry?"Check Run history first. If not received, the action will start now.":saved.probe?"The registered trigger will be checked before starting the agent.":"This will run the saved instructions now.",
          [{text:"Cancel",style:"cancel"},{text:retry?"Retry":"Run Now",onPress:()=>void runSaved()}]),{disabled:running||configChanged||isDirty})}
        {onOpenRunHistory?button("Run history",onOpenRunHistory):null}
      </View>
    </View>:null}
    {field("Name",name,setName,{placeholder:"Daily project review"})}
    <View style={{gap:6}}>
      {label("Conversation")}
      {canChooseTarget?<Pressable accessibilityRole="button" accessibilityLabel={targetTitle?"Change conversation: "+targetTitle:"Choose conversation"} disabled={busy}
        onPress={()=>{Keyboard.dismiss();setSearch("");setTargetMode(target?.kind??"existing");onPickingTarget(true);}}
        style={[styles.target,{borderColor:colors.border.default,borderRadius:radius.sm,minHeight:48}]}>
        <Text style={{flex:1,color:targetTitle?colors.fg.primary:colors.accent.text}}>{targetTitle??"Choose conversation"}</Text>
        <ChevronRight size={16} color={colors.fg.muted}/>
      </Pressable>:<View style={[styles.target,{borderColor:colors.border.default,borderRadius:radius.sm}]}>
        <Text style={{flex:1,color:colors.fg.primary}}>{targetTitle??"Conversation unavailable"}</Text>
      </View>}
    </View>
    <View style={{gap:6}}>
      {label("Schedule")}
      {choices(scheduleOptions,schedule.kind,kind=>updateSchedule({kind}))}
      {schedule.kind==="at"?<>{field("Date and time ("+deviceTimeZone()+")",schedule.dateTime,dateTime=>updateSchedule({dateTime}),{ascii:true,placeholder:"YYYY-MM-DD HH:mm"})}<View style={styles.switchRow}><Text style={{flex:1,color:colors.fg.primary}}>Delete after successful run</Text><ThemedSwitch disabled={busy} value={deleteAfterRun} onValueChange={setDeleteAfterRun}/></View></>:null}
      {schedule.kind==="every"?field("Interval (seconds, min 60)",schedule.everySeconds,everySeconds=>updateSchedule({everySeconds}),{ascii:true}):null}
      {schedule.kind==="interval"?field("Interval (hours, divides 24)",schedule.intervalHours,intervalHours=>updateSchedule({intervalHours}),{ascii:true}):null}
      {schedule.kind==="weekly"?choices(WEEKDAYS.map((day,index)=>[index,day]),schedule.weekday,weekday=>updateSchedule({weekday})):null}
      {schedule.kind==="hourly"?field("Minute (0–59)",schedule.minute,minute=>updateSchedule({minute}),{ascii:true}):null}
      {["daily","weekly","interval"].includes(schedule.kind)?field(schedule.kind==="interval"?"Anchor time (HH:mm)":"Time (HH:mm)",schedule.time,time=>updateSchedule({time}),{ascii:true}):null}
      {schedule.kind!=="at"&&schedule.kind!=="every"?field("Time zone",schedule.timeZone,timeZone=>updateSchedule({timeZone}),{ascii:true}):null}
    </View>
    {field("Instructions",message,setMessage,{multiline:true,placeholder:"What should the agent do?"})}
    {saved?.probe?<View style={{gap:8}}>
      {label("Trigger")}
        <Text style={{color:colors.fg.primary,fontWeight:"600"}}>Conditional</Text>
        <View style={[styles.target,{borderColor:colors.border.subtle,borderRadius:radius.sm,flexDirection:"column",alignItems:"stretch"}]}>
          <Text selectable style={{color:colors.fg.primary,fontSize:13,fontFamily:"monospace"}}>{saved.probe.command}</Text>
          {saved.probe.cwd?<Text selectable style={{color:colors.fg.secondary,fontSize:12}}>{saved.probe.cwd}</Text>:null}
          <Text style={{color:colors.fg.secondary,fontSize:12}}>Timeout: {saved.probe.timeoutSec??300}s · Managed by host agent</Text>
        </View>
        {label("Run agent when")}
        {choices(conditionOptions,conditionKind,setConditionKind)}
        {["command_exit_code","stdout_contains","stdout_regex"].includes(conditionKind)?field(conditionKind==="command_exit_code"?"Exit code":conditionKind==="stdout_regex"?"Regular expression":"Expected output",conditionValue,setConditionValue,{ascii:conditionKind!=="stdout_contains"}):null}
        {conditionKind==="stdout_regex"?field("Flags (optional)",flags,setFlags,{ascii:true}):null}
        {button("Test Trigger",()=>Alert.alert("Test saved trigger?", "This runs the registered command (up to 60 seconds) without starting the agent. The script may update its own state.",[{text:"Cancel",style:"cancel"},{text:"Test Trigger",onPress:()=>void test()}]),{disabled:saved.enabled||running||configChanged})}
        <Text style={{color:colors.fg.secondary,fontSize:12}}>{saved.enabled?"Pause the task before testing.":"Tests use the saved condition: "+conditionLabel(saved.condition)+". Save changes before testing."}</Text>
    </View>:null}
    {saved?.probe?<View style={{gap:8}}>
      <View style={styles.switchRow}><Text style={{flex:1,color:colors.fg.primary,fontWeight:"600"}}>Decision filter</Text><ThemedSwitch accessibilityLabel="Decision filter" disabled={busy} value={decisionEnabled} onValueChange={setDecisionEnabled}/></View>
      {decisionEnabled?<>
        {label("Insert a template")}
        <View style={{flexDirection:"row",flexWrap:"wrap",gap:8}}>{DECISION_PROMPT_TEMPLATES.map(item=><Pressable key={item.id} accessibilityRole="button" accessibilityLabel={"Insert template: "+item.label} disabled={busy} onPress={()=>setDecisionPrompt(current=>insertDecisionTemplate(current,item.prompt))}
          style={{minHeight:44,justifyContent:"center",paddingHorizontal:12,borderWidth:1,borderColor:colors.border.default,borderRadius:radius.sm,opacity:busy?0.45:1}}><Text style={{fontSize:13,color:colors.fg.primary}}>{item.label}</Text></Pressable>)}</View>
        {field("Start only when",decisionPrompt,setDecisionPrompt,{multiline:true,placeholder:"Which changes are worth waking the agent for?"})}
        {decisionModel.data&&!decisionModel.data.apiKeyConfigured?<Text style={{fontSize:12,color:colors.status.attention}}>No API key: mechanical checks only</Text>:null}
        {decisionModel.data?.apiKeyConfigured&&!decisionModel.data.enabled?<Text style={{fontSize:12,color:colors.status.attention}}>{decisionModel.data.disabledReason==="auth_error"?DECISION_MODEL_AUTH_OFF_MESSAGE:"Decision Model is off: mechanical checks only"}</Text>:null}
        {decisionModel.isError?<Text style={{fontSize:12,color:colors.status.danger}}>Decision Model status unavailable.</Text>:null}
      </>:null}
    </View>:<Text style={{fontSize:12,color:colors.fg.secondary}}>The Decision filter needs a trigger command registered through the host CLI.</Text>}
    {testResult?<Text style={{color:colors.fg.primary,fontSize:13}}>{testResult}</Text>:null}
    {!saved?<View style={styles.switchRow}><Text style={{flex:1,color:colors.fg.primary,fontWeight:"600"}}>Enabled</Text><ThemedSwitch accessibilityLabel="Enabled" disabled={busy} value={enabled} onValueChange={setEnabled}/></View>:null}
    {configChanged?<Text style={{color:colors.status.attention,fontSize:13}}>Settings changed elsewhere. Close and reopen this task.</Text>:null}
    {error?<Text accessibilityRole="alert" style={{color:colors.status.danger,fontSize:13}}>{error}</Text>:null}
    {button(saved?"Save Task":"Create Task",()=>void save(),{primary:true,disabled:uncertain||running||configChanged})}
    {busy?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {saved?<Pressable accessibilityRole="button" disabled={busy||running||configChanged} onPress={()=>Alert.alert("Delete scheduled task?","The schedule will be removed. Its conversation and messages will remain.",[{text:"Cancel",style:"cancel"},{text:"Delete",style:"destructive",onPress:()=>void remove()}])} style={[styles.action,{borderColor:colors.border.subtle,borderRadius:radius.sm,opacity:busy||running||configChanged?0.45:1}]}><Trash2 size={16} color={colors.status.danger}/><Text style={{color:colors.status.danger,fontWeight:"600"}}>Delete Task</Text></Pressable>:null}
  </View>;
}
const styles=StyleSheet.create({
  input:{borderWidth:1,minHeight:46,paddingHorizontal:12,paddingVertical:10,fontSize:14},
  target:{borderWidth:1,padding:12,flexDirection:"row",alignItems:"center",gap:8},
  choices:{flexDirection:"row",flexWrap:"wrap",gap:6},
  choice:{borderWidth:1,paddingHorizontal:10,minHeight:38,justifyContent:"center"},
  row:{flexDirection:"row",alignItems:"center",gap:10,paddingVertical:12,borderBottomWidth:StyleSheet.hairlineWidth,minHeight:48},
  action:{borderWidth:1,minHeight:44,flexDirection:"row",alignItems:"center",justifyContent:"center",gap:8,paddingHorizontal:12},
  switchRow:{flexDirection:"row",alignItems:"center",minHeight:48,gap:8}
});
