import React,{useRef,useState} from "react";
import {ActivityIndicator,Alert,StyleSheet,Text,View} from "react-native";
import {skipToken,useQuery,useQueryClient} from "@tanstack/react-query";
import type {NexusApiClient} from "@nexus/client/client";
import {type AutomationDefinition,BACKEND_LABELS} from "@nexus/client/types";
import {randomUUID} from "expo-crypto";
import {submitManualRun,manualRunSlot,automationActionLabel,automationDefinitionIssue,automationTargetLabel,automationTriggerLabel} from "@nexus/client/automations";
import {conditionLabel} from "@nexus/client/scheduledTasks";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {ExecutionDetailRow,ExecutionDetailAction} from "../../components/ExecutionDetail";
import {useTheme} from "../../theme";
import {useScreenActive} from "../../state/screenActivity";
import {runningSheetInterval} from "../../utils/pollingPolicy";

type Props={
  client:NexusApiClient;serverId:string;deviceId:string;epoch:number;hostName:string;id:string;unavailable:boolean;
  onClose:()=>void;onRuns:()=>void;onEditSchedule?:()=>void;onThread:(id:string)=>void;
};
export function AutomationDetailSheet({client,serverId,deviceId,epoch,hostName,id,unavailable,onClose,onRuns,onEditSchedule,onThread}:Props){
  const {theme:{colors}}=useTheme(),qc=useQueryClient();
  const active=useScreenActive();
  const definitionKey=["automation",serverId,deviceId,epoch,id] as const;
  const query=useQuery({queryKey:definitionKey,queryFn:({signal})=>client.getAutomation(id,signal),enabled:active,
    refetchInterval:current=>active?runningSheetInterval(Boolean(current.state.data?.running)):false,retry:false});
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const lock=useRef(false);
  const def=query.data;
  const triggerIssue=def?automationDefinitionIssue(def):null;
  const slot=manualRunSlot(serverId,deviceId,id,def?.revision);
  const retry=Boolean(useQuery<string|null>({...slot,queryFn:skipToken}).data);
  const blocked=unavailable||query.isError||busy||!def||Boolean(triggerIssue);
  const run=async(action:(value:AutomationDefinition)=>Promise<unknown>,value:AutomationDefinition,removed=false)=>{
    // A confirmation dialog can outlive the response that enabled the action.
    const current=qc.getQueryData<AutomationDefinition>(definitionKey);
    if(lock.current||blocked||!current||current.revision!==value.revision||automationDefinitionIssue(current))return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{
      await action(value);
      await Promise.all([
        qc.invalidateQueries({queryKey:["automations",serverId,deviceId]}),
        qc.invalidateQueries({queryKey:["system-activity",serverId,deviceId]}),
        qc.invalidateQueries({queryKey:["scheduled-runs",serverId,deviceId]}),
        qc.invalidateQueries({queryKey:["scheduled-tasks",serverId]})
      ]);
      if(removed)onClose();else await query.refetch();
    }catch(e){
      setError((e instanceof Error?e.message:"Request failed")+". Refresh and inspect the current state before retrying.");
      await query.refetch();
    }finally{lock.current=false;setBusy(false);}
  };
  const row=(label:string,value:string)=><ExecutionDetailRow label={label} value={value}/>;
  const action=(label:string,onPress:()=>void,disabled=false,danger=false,primary=false)=><ExecutionDetailAction label={label} onPress={onPress} disabled={disabled} danger={danger} primary={primary}/>;
  const body=def?.action.kind==="agent"?def.action.prompt:def?.action.script;
  return <BottomSheetModal visible expanded title={def?.name??"Automation"} onClose={onClose}>
    {row("Host",hostName)}
    {query.isLoading?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {query.isError?<Text style={{color:colors.status.danger}}>Definition unavailable. Any displayed data is last known.</Text>:null}
    {error?<Text style={{color:colors.status.danger}}>{error}</Text>:null}
    {notice?<Text style={{color:colors.fg.secondary}}>{notice}</Text>:null}
    {def?<View>
      {row("Status",def.running?"Dispatching":def.enabled?"Enabled":"Disabled")}
      {row("Trigger",automationTriggerLabel(def.trigger))}
      {row("Action",automationActionLabel(def))}
      {row("Target",automationTargetLabel(def))}
      {def.action.kind==="agent"&&def.action.backend?def.action.backend==="inherit"?row("Backend","inherit"):<ExecutionDetailRow label="Backend" value={BACKEND_LABELS[def.action.backend].full} backend={def.action.backend}/>:null}
      {def.action.kind==="agent"&&def.action.model?row("Model",def.action.model):null}
      {def.action.kind==="agent"&&def.action.reasoningEffort?row("Reasoning",def.action.reasoningEffort):null}
      {def.action.kind==="command"?row("Timeout",def.action.timeoutSec+"s"):null}
      {def.action.workTarget?row("Work target",def.action.workTarget==="source"?"Source project":[def.action.workTarget.projectId,def.action.workTarget.rootId,def.action.workTarget.workingDirectory].filter(Boolean).join(" / ")):null}
      {def.filter?.projectIds?.length?row("Projects",def.filter.projectIds.join(", ")):null}
      {def.filter?.conversationIds?.length?row("Threads",def.filter.conversationIds.join(", ")):null}
      {def.filter?.backends?.length?row("Backends",def.filter.backends.join(", ")):null}
      {def.filter?.origins?.length?row("Origins",def.filter.origins.join(", ")):null}
      {def.filter?.condition?row("Condition",conditionLabel(def.filter.condition)):null}
      {def.filter?.probe?row("Probe",def.filter.probe.command):null}
      {def.filter?.decision?row("Decision filter",(def.filter.decision.enabled?"On · ":"Off · ")+def.filter.decision.prompt):null}
      {def.nextRunAtMs!=null?row("Next run",new Date(def.nextRunAtMs).toLocaleString()):null}
      {def.lastDispatchStatus?row("Last dispatch",def.lastDispatchStatus):null}
      {body!==undefined?<View style={{gap:8,paddingVertical:12}}>
        <Text style={{color:colors.fg.secondary,fontWeight:"600"}}>{def.action.kind==="agent"?"Prompt":"Script"}</Text>
        <Text selectable style={{color:colors.fg.primary,fontSize:14}}>{body}</Text>
      </View>:null}
      {!def.permissions.readBody?<Text style={{color:colors.fg.secondary,paddingVertical:8}}>Full definition and management require host administrator authority. Use an authorized agent or the host CLI.</Text>:null}
      {action("Run history",onRuns)}
      {def.action.kind==="agent"&&def.action.target.kind==="conversation"?action("Open Thread",()=>{if(def.action.kind==="agent"&&def.action.target.kind==="conversation")onThread(def.action.target.conversationId);}):null}
      {def.permissions.manage&&!triggerIssue?<>
        {def.permissions.run?<View style={{paddingVertical:8}}>{action(retry?"Retry same request":"Run now",()=>Alert.alert(retry?"Retry the same request?":"Run automation?",retry?"Check Run history first. If not received, the action will start now.":"This executes the registered action now, even if automatic execution is disabled.",[
          {text:"Cancel",style:"cancel"},{text:retry?"Retry":"Run",onPress:()=>void run(async d=>{
            await submitManualRun(qc,slot,randomUUID,requestId=>client.runAutomation(d.id,d.revision,requestId));
            setNotice("Run requested. Inspect its actual outcome in Run history.");
          },def)}
        ]),blocked||def.running,false,true)}</View>:<Text style={{color:colors.fg.secondary,paddingVertical:8}}>Manual execution requires a source event.</Text>}
        <View style={{borderTopWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle,marginTop:4,paddingTop:4}}>
          {action(def.enabled?"Disable":"Enable",()=>void run(d=>client.setAutomationEnabled(d.id,!d.enabled,d.revision),def),blocked||def.running)}
          {def.permissions.test?action("Test condition",()=>Alert.alert("Execute condition probe?","This runs the registered probe on the host.",[
            {text:"Cancel",style:"cancel"},{text:"Test",onPress:()=>void run(async d=>{const result=await client.testAutomation(d.id,d.revision);setNotice((result.matched?"Matched":"Not matched")+" · Exit "+result.exitCode);},def)}
          ]),blocked||def.running||def.enabled):null}
          {def.trigger.kind==="schedule"&&def.action.kind==="agent"&&onEditSchedule?action("Edit schedule",onEditSchedule,blocked||def.running):null}
          {action("Delete automation",()=>Alert.alert("Delete automation?",def.name+" will stop triggering. Existing runs and Threads are retained.",[
            {text:"Cancel",style:"cancel"},{text:"Delete",style:"destructive",onPress:()=>void run(d=>client.deleteAutomation(d.id,d.revision),def,true)}
          ]),blocked||def.running,true)}
        </View>
      </>:null}
    </View>:null}
    {action("Refresh",()=>void query.refetch(),busy||query.isFetching)}
  </BottomSheetModal>;
}
