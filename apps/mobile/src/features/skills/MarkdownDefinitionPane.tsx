import { BackendIcon } from "../../components/BackendIcon";
import React,{useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,StyleSheet,Text,TextInput,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {Plus} from "lucide-react-native";
import type {ContextLocation,ContextPrompt,ContextDefinitionKind,ContextSubagent,PromptDetail,SubagentDetail,SubagentMetadata} from "@nexus/client/types";
import {NexusApiError} from "@nexus/client/client";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {useAuth} from "../../state/authStore";
import {useTheme} from "../../theme";
import {editorText,applyEditorChange} from "@nexus/client/fileEditing";
import {invalidateFileMutation} from "../files/fileMutationState";
import {CatalogIconButton,DefinitionList} from "./SkillList";
import {useI18n} from "../../i18n/I18nProvider";
import {SubagentFields,emptySubagent,subagentAvailabilityLabel} from "./SubagentFields";

type Entry=ContextPrompt|ContextSubagent;
type Detail=PromptDetail|SubagentDetail;
const label=(kind:ContextDefinitionKind)=>kind==="prompt"?"Prompt":"Subagent";
export function contextLocationKey(location:ContextLocation){
  return location.kind==="shared"?["shared"]:["repository",location.projectId,location.rootId];
}
function errorLabel(kind:ContextDefinitionKind,error:unknown):string {
  if(error instanceof NexusApiError){
    const name=label(kind);
    const code=(error.code??"").replace(new RegExp("^"+kind+"_"),"");
    const messages:Record<string,string>={
      revision_conflict:`The ${name} changed. Reload before editing again.`,
      name_reserved:`A Common ${name} already owns this name.`,
      read_only:"This scope is read only.",
      repository_required:`Select a Git checkout to manage repository ${name}s.`,
      target_unavailable:"The selected checkout is unavailable.",
      publish_failed:"Publication failed. The previous source was restored. Check generated status.",
      mutation_unconfirmed:"The result is unconfirmed. Read the current source before another attempt.",
      not_found:`The ${name} no longer exists.`,
      invalid_content:`The ${name} definition is invalid. Check its fields and instructions.`,
      ["invalid_"+kind+"_name"]:kind==="prompt"?"Use letters, numbers, underscores, hyphens or dots, separated by /.":"Use letters, numbers, underscores, hyphens or dots.",
      ["invalid_"+kind+"_request"]:"Check the required fields and supported settings.",
    };
    return messages[code]??error.message;
  }
  return "Could not confirm the operation. Reload the current source.";
}

export function MarkdownDefinitionPane({kind,location,active=true}:{kind:ContextDefinitionKind;location:ContextLocation;active?:boolean}){
  const {activeProfile}=useAuth();
  return <ScopedDefinitionPane key={JSON.stringify([kind,activeProfile?.serverId,activeProfile?.deviceId,...contextLocationKey(location)])} kind={kind} location={location} active={active}/>;
}

function ScopedDefinitionPane({kind,location,active}:{kind:ContextDefinitionKind;location:ContextLocation;active:boolean}){
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors}}=useTheme();
  const cache=useQueryClient();
  const title=label(kind);
  const {locale}=useI18n();
  const searchLabel=locale==="ja"?(kind==="prompt"?"Promptを検索":"Subagentを検索"):"Search "+title+"s";
  const key=["context-"+kind+"s",activeProfile?.serverId,activeProfile?.deviceId,...contextLocationKey(location)] as const;
  const query=useQuery({queryKey:key,queryFn:async({signal}):Promise<{items:Entry[];canCreate:boolean}>=>
    kind==="prompt"?apiClient!.listPrompts(location,signal):apiClient!.listSubagents(location,signal),
    enabled:Boolean(apiClient&&active),staleTime:0,retry:false});
  const [selected,setSelected]=useState<Entry|"new"|null>(null);
  const catalog=apiClient&&(!query.isError||query.error instanceof NexusApiError&&query.error.kind==="network")?query.data:undefined;
  const items=catalog?.items??[];
  const sections=location.kind==="shared"?[
    {title:"Common",data:items.filter(item=>item.scope==="common")},
    {title:"User",data:items.filter(item=>item.scope==="user")},
  ]:[{data:items}];
  return <View style={{flex:1}}>
    <DefinitionList sections={sections} itemKey={item=>item.scope+":"+item.name} onOpen={setSelected}
      actions={<CatalogIconButton icon={Plus} label={locale==="ja"?"新規"+title:"New "+title} primary
        disabled={!apiClient||!query.isSuccess||!catalog?.canCreate} onPress={()=>setSelected("new")}/>} refreshDisabled={!apiClient}
      renderMeta={item=>{
        if(!("metadata" in item))return null;
        const text={flexShrink:1,fontSize:12,color:item.problem?colors.status.attention:colors.fg.secondary};
        if(item.problem||!item.metadata)return <Text numberOfLines={2} style={text}>
          {item.problem==="conflict"?"Name conflict":item.problem==="invalid"?"Invalid definition":item.problem?"Source unavailable":"Unavailable"}
        </Text>;
        return <View style={{flexDirection:"row",alignItems:"center",gap:6}}>
          <BackendIcon backend={item.metadata.backend} size={14}/>
          <Text numberOfLines={2} style={text}>{item.metadata.model} · {item.metadata.sandbox}</Text>
        </View>;
      }}
      searchLabel={searchLabel} emptyLabel={"No "+title+"s"} loading={Boolean(apiClient)&&!catalog&&query.isPending} error={query.isError||!apiClient} retry={()=>query.refetch()}/>
    {selected?<DefinitionEditor kind={kind} location={location} selected={selected} catalogKey={key}
      onClose={()=>{setSelected(null);void cache.invalidateQueries({queryKey:key});}}
      onChanged={()=>{if(location.kind==="repository"&&activeProfile)
        void invalidateFileMutation(cache,activeProfile.serverId,activeProfile.deviceId,location.projectId);}}/>:null}
  </View>;
}

type Draft={name:string;content:string;expectedRevision:string|null;original:string;metadata?:SubagentMetadata};
const fingerprint=(draft:Pick<Draft,"content"|"metadata">)=>JSON.stringify([draft.content,draft.metadata??null]);
function definitionDraft(kind:ContextDefinitionKind,current?:Detail):Draft {
  const subagent=current&&"definition" in current?current.definition:null;
  const draft:Draft={name:current?.entry.name??"",content:subagent?.instructions??current?.content??"",
    expectedRevision:current?.revision??null,original:"",
    ...(kind==="subagent"?{metadata:subagent?{
      description:subagent.description,backend:subagent.backend,model:subagent.model,
      reasoningEffort:subagent.reasoningEffort,sandbox:subagent.sandbox}:emptySubagent()}:{}),
  };
  return {...draft,original:fingerprint(draft)};
}
function matches(draft:Draft,current:Detail):boolean{
  if(current.entry.name!==draft.name)return false;
  if("publication" in current)return current.content===draft.content&&current.publication==="current";
  if(!current.definition||!draft.metadata)return false;
  const {instructions,...metadata}=current.definition;
  return instructions===draft.content&&fingerprint({content:instructions,metadata})===
    fingerprint({...draft,metadata:{...draft.metadata,description:draft.metadata.description.trim()}});
}

function DefinitionEditor({kind,location,selected,catalogKey,onClose,onChanged}:{
  kind:ContextDefinitionKind;location:ContextLocation;selected:Entry|"new";catalogKey:readonly unknown[];onClose:()=>void;onChanged:()=>void;
}){
  const {apiClient}=useAuth();
  const {theme:{colors,radius}}=useTheme();
  const cache=useQueryClient();
  const title=label(kind);
  const isNew=selected==="new";
  const scope=isNew?(location.kind==="shared"?"user":"repo"):selected.scope;
  const name=isNew?"":selected.name;
  const detailKey=[...catalogKey,"entry",scope,name] as const;
  const read=(entryName:string,signal?:AbortSignal):Promise<Detail>=>kind==="prompt"?
    apiClient!.getPrompt(location,scope,entryName,signal):apiClient!.getSubagent(location,scope,entryName,signal);
  const query=useQuery({queryKey:detailKey,enabled:Boolean(apiClient&&!isNew),
    queryFn:({signal})=>read(name,signal),staleTime:0,retry:false});
  const [draft,setDraft]=useState<Draft|null>(isNew?definitionDraft(kind):null);
  const [error,setError]=useState<string|null>(null);
  const [saving,setSaving]=useState(false);
  const [needsReadback,setNeedsReadback]=useState(false);
  const inFlight=useRef(false);
  const detail=apiClient&&(!query.isError||query.error instanceof NexusApiError&&query.error.kind==="network")?query.data:undefined;
  const close=()=>{
    if(inFlight.current)return;
    if(needsReadback||(draft&&(Boolean(isNew&&draft.name)||fingerprint(draft)!==draft.original))){
      Alert.alert("Discard editor?","Unsaved text will be lost. Check the source if an operation was interrupted.",
        [{text:"Keep editing",style:"cancel"},{text:"Close",style:"destructive",onPress:onClose}]);
    }else onClose();
  };
  function edit(current:Detail){
    setDraft(definitionDraft(kind,current));setError(null);setNeedsReadback(false);
  }
  function failed(e:unknown){
    setError(errorLabel(kind,e));
    setNeedsReadback(!(e instanceof NexusApiError&&e.statusCode!==undefined&&e.statusCode>=400&&e.statusCode<500&&
      e.code!==kind+"_revision_conflict"&&e.code!==kind+"_not_found"));
  }
  async function save(){
    if(!apiClient||(!isNew&&!query.isSuccess)||!draft||inFlight.current||scope==="common"||needsReadback)return;
    inFlight.current=true;setSaving(true);setError(null);
    try{
      const result=kind==="prompt"?await apiClient.savePrompt(location,scope,draft.name,draft.content,draft.expectedRevision):
        await apiClient.saveSubagent(location,scope,draft.name,draft.metadata!,draft.content,draft.expectedRevision);
      if(result.entry.scope!==scope||!matches(draft,result))throw new Error("Definition write unconfirmed");
      onClose();
    }catch(e){failed(e);}
    finally{onChanged();inFlight.current=false;setSaving(false);}
  }
  async function remove(current:Detail){
    if(!apiClient||!query.isSuccess||inFlight.current||scope==="common"||needsReadback)return;
    inFlight.current=true;setSaving(true);setError(null);
    try{
      const result=kind==="prompt"?await apiClient.deletePrompt(location,scope,current.entry.name,current.revision):
        await apiClient.deleteSubagent(location,scope,current.entry.name,current.revision);
      if(result.status!=="deleted"||("publication" in result&&result.publication!=="current"))throw new Error("Definition delete unconfirmed");
      onClose();
    }catch(e){failed(e);}
    finally{onChanged();inFlight.current=false;setSaving(false);}
  }
  async function readback(){
    if(!apiClient||inFlight.current)return;
    inFlight.current=true;setSaving(true);
    try{
      const current=await read(draft?.name??name);
      if(draft&&matches(draft,current)){onClose();return;}
      if(!isNew)cache.setQueryData(detailKey,current);
      if(!draft){setNeedsReadback(false);setError(null);}
      else setError(isNew?`A ${title} already exists. Close the editor and open the saved source.`:"Latest source loaded. Your draft is preserved; discard it to edit the latest revision.");
    }catch(e){
      if(e instanceof NexusApiError&&e.code===kind+"_not_found"&&isNew){setNeedsReadback(false);setError(`No saved ${title} was found. You can submit creation again.`);}
      else{setError(errorLabel(kind,e));setNeedsReadback(true);}
    }finally{inFlight.current=false;setSaving(false);}
  }
  const btn=(text:string,fn:()=>void,disabled=false,primary=false)=><Pressable accessibilityRole="button" accessibilityState={{disabled}} disabled={disabled}
    onPress={fn} style={[styles.action,{minHeight:48,paddingHorizontal:12,borderRadius:radius.md,backgroundColor:primary?colors.accent.solid:colors.bg.subtle,opacity:disabled?.45:1}]}>
    <Text style={{fontWeight:"600",color:primary?colors.fg.onAccent:colors.accent.text}}>{text}</Text>
  </Pressable>;
  const field={color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.md,backgroundColor:colors.bg.canvas};
  const disabled=saving||needsReadback;
  const validMetadata=!draft?.metadata||Boolean(draft.metadata.description.trim()&&draft.metadata.model.trim());
  return <BottomSheetModal visible expanded title={isNew?"New "+title:name} onClose={close}>
    <Text style={{fontSize:13,color:colors.fg.secondary}}>{scope==="common"?"Common · Read only":scope==="user"?"User":"Repository"}</Text>
    <Pressable accessibilityRole={query.isError?"button":"text"} disabled={!query.isError||saving} onPress={()=>void query.refetch()}>
      <Text numberOfLines={1} accessibilityLiveRegion="polite" style={{fontSize:12,color:query.isError?colors.status.attention:colors.fg.secondary}}>{saving?"Saving…":query.isError?errorLabel(kind,query.error)+" · Retry":" "}</Text>
    </Pressable>
    {error?<Text accessibilityRole="alert" style={{color:colors.status.attention}}>{error}</Text>:null}
    {needsReadback?btn("Read current source",()=>void readback(),saving):null}
    {draft?<>
      {isNew?<TextInput accessibilityLabel={title+" name"} placeholder={kind==="prompt"?"e.g. review/changes":"e.g. code-reviewer"} placeholderTextColor={colors.fg.muted} autoCapitalize="none" autoCorrect={false}
        value={draft.name} maxLength={kind==="prompt"?512:128} editable={!disabled} onChangeText={name=>setDraft(current=>current?{...current,name}:current)} style={[styles.input,field]}/>:null}
      {draft.metadata?<SubagentFields value={draft.metadata} disabled={disabled}
        onChange={metadata=>setDraft(current=>current?{...current,metadata}:current)}/>:null}
      <TextInput accessibilityLabel={title+" instructions"} multiline textAlignVertical="top" autoCapitalize="none" autoCorrect={false}
        value={editorText(draft.content)} editable={!disabled} onChangeText={value=>setDraft(current=>current?{...current,content:applyEditorChange(current.content,value)}:current)}
        placeholder={title+" instructions (Markdown)"} placeholderTextColor={colors.fg.muted} style={[styles.input,field,{minHeight:220}]}/>
      {btn(kind==="prompt"?"Save & publish":"Save definition",()=>void save(),disabled||!apiClient||(!isNew&&!query.isSuccess)||!draft.name.trim()||!draft.content.trim()||!validMetadata,true)}
      {!isNew?btn("Discard changes",()=>Alert.alert("Discard changes?","Read the latest saved source.",[
        {text:"Keep editing",style:"cancel"},{text:"Discard",style:"destructive",onPress:()=>{setDraft(null);setNeedsReadback(false);setError(null);void query.refetch();}}
      ]),saving):null}
    </>:detail?<>
        {"publication" in detail?<Text style={{fontSize:12,color:detail.publication==="current"?colors.fg.secondary:colors.status.attention}}>
          {detail.publication==="current"?"Managed generated files match. Running sessions may retain older Context.":detail.publication==="out_of_sync"?"Generated files differ from the source.":"Generated publication could not be verified."}
        </Text>:<>
          {detail.definition?<View style={{gap:4}}>
            <Text style={{color:colors.fg.primary,fontWeight:"600"}}>{detail.definition.description}</Text>
            <View style={{flexDirection:"row",alignItems:"center",gap:6}}><BackendIcon backend={detail.definition.backend} size={14}/><Text selectable style={{flexShrink:1,color:colors.fg.secondary}}>{detail.definition.model}</Text></View>
            <Text style={{color:colors.fg.secondary}}>{detail.definition.reasoningEffort??"Default effort"} · {detail.definition.sandbox}</Text>
          </View>:null}
          <Text style={{fontSize:12,color:detail.availability==="available"&&!detail.problem?colors.fg.secondary:colors.status.attention}}>
            {detail.problem==="conflict"?"Conflicting name; cannot invoke.":detail.problem?"Invalid source; edit the definition to repair it.":subagentAvailabilityLabel(detail.availability)}
          </Text>
        </>}
        <Text selectable style={{color:colors.fg.primary,fontSize:14,lineHeight:21}}>
          {("definition" in detail?detail.definition?.instructions??detail.content:detail.content)||"(Empty "+title+")"}
        </Text>
        {detail.entry.editable&&scope!=="common"?<>
          {btn("Edit",()=>edit(detail),saving||query.isFetching||query.isError||needsReadback)}
          {btn("Delete",()=>Alert.alert("Delete "+title+"?",detail.entry.name+(kind==="prompt"?" will be removed from its source and generated files.":" will be removed. Existing runs are unchanged."),[
            {text:"Cancel",style:"cancel"},{text:"Delete",style:"destructive",onPress:()=>void remove(detail)}
          ]),saving||query.isFetching||query.isError||needsReadback)}
        </>:null}
      </>:query.isError?btn("Reload source",()=>void query.refetch(),query.isFetching):<ActivityIndicator color={colors.fg.secondary}/>}
  </BottomSheetModal>;
}
const styles=StyleSheet.create({
  action:{minHeight:44,flexDirection:"row",gap:8,justifyContent:"center",alignItems:"center"},
  input:{minHeight:48,borderWidth:1,padding:12,fontSize:14},
});
