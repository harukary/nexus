import { BackendName } from "../../components/BackendIcon";
import React, {useEffect,useRef,useState,type ReactNode} from "react";
import {ActivityIndicator,Alert,Keyboard,Pressable,StyleSheet,Text,TextInput,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {Plus,Trash2,Ellipsis} from "lucide-react-native";
import {CatalogIconButton} from "./SkillList";
import {ExternalSkillControls} from "./ExternalSkillControls";
import {useAndroidBack} from "../../utils/useAndroidBack";
import {BACKEND_DISPLAY_ORDER,type ContextLocation,type SkillPublication,type SharedSkill,type SkillPublicationState} from "@nexus/client/types";
import {NexusApiError} from "@nexus/client/client";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {useAuth} from "../../state/authStore";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {invalidateFileMutation,invalidateSharedSkillMutation,fileMutationOutcome} from "../files/fileMutationState";

function useSkillMutation(location:ContextLocation){
  const {activeProfile}=useAuth();
  const cache=useQueryClient();
  return ()=>{
    if(!activeProfile)return;
    if(location.kind==="shared")void invalidateSharedSkillMutation(cache,activeProfile.serverId,activeProfile.deviceId);
    else void invalidateFileMutation(cache,activeProfile.serverId,activeProfile.deviceId,location.projectId);
  };
}

export function skillPackageKey(location:ContextLocation,serverId?:string,deviceId?:string,name?:string){
  return ["skill-package",serverId,deviceId,location.kind,...(location.kind==="repository"?[location.projectId,location.rootId]:[]),name];
}

function publicationFeedback(context:SkillPublication|undefined,L:(ja:string,en:string)=>string){
  if(!context)return;
  if(!context.published)Alert.alert(L("公開失敗","Publication failed"),
    L("正本の変更は保存されています。Publishで公開のみ再試行してください。","The source change was saved. Use Publish to retry publication only."));
  else if(Object.values(context.runtime).some(state=>state.status==="failed"))Alert.alert(L("公開済み・再読み込み未確認","Published · Reload unconfirmed"),
    L("生成ファイルは公開済みです。一部の実行環境で再読み込みを確認できませんでした。","Generated files were published. A runtime reload could not be confirmed."));
}

export function SkillCatalogActions({location,creationToken,revision,disabled=false,active=true,children}:{
  location:ContextLocation;creationToken:string|null|undefined;revision?:string;disabled?:boolean;active?:boolean;
  children:(actions:ReactNode)=>ReactNode;
}){
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors,radius}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const changed=useSkillMutation(location);
  const [open,setOpen]=useState(false);
  const [menu,setMenu]=useState(false);
  useEffect(()=>{if(!active)setMenu(false);},[active]);
  useAndroidBack(active&&menu?()=>setMenu(false):null);
  const [name,setName]=useState(""),[description,setDescription]=useState(""),[instructions,setInstructions]=useState("");
  // Capture the root capability when the user opens the sheet, not at submit.
  const [token,setToken]=useState<string|null>(null);
  const [busy,setBusy]=useState(false),[blocked,setBlocked]=useState(false),[error,setError]=useState<string|null>(null);
  const inFlight=useRef(false);
  const close=()=>{
    if(inFlight.current)return;
    if(name||description||instructions)Alert.alert(L("下書きを破棄しますか？","Discard draft?"),undefined,[
      {text:L("キャンセル","Cancel"),style:"cancel"},{text:L("破棄","Discard"),style:"destructive",onPress:()=>setOpen(false)}
    ]);
    else setOpen(false);
  };
  const start=()=>{
    if(disabled||!creationToken||!apiClient)return;
    setToken(creationToken);setName("");setDescription("");setInstructions("");setBlocked(false);setError(null);setOpen(true);
  };
  async function create(){
    if(disabled||!apiClient||!token||inFlight.current||blocked)return;
    inFlight.current=true;setBusy(true);setError(null);
    try{
      const result=await apiClient.createSkill(location,{name,description,instructions,rootToken:token});
      setOpen(false);publicationFeedback(result.context,L);
    }catch(cause){
      const uncertain=fileMutationOutcome(cause)!=="rejected"||(cause instanceof NexusApiError&&cause.code==="root_changed");
      setBlocked(uncertain);
      setError(uncertain?L("結果または編集先を確認できません。現在の一覧を確認してください。","The result or target could not be confirmed. Review the current catalog."):
        cause instanceof Error?cause.message:L("作成失敗","Creation failed"));
    }finally{changed();inFlight.current=false;setBusy(false);}
  }
  async function publish(){
    if(disabled||!apiClient||inFlight.current)return;
    inFlight.current=true;setBusy(true);
    try{
      const {context}=await apiClient.publishSharedSkills();
      if(context.published&&!Object.values(context.runtime).some(state=>state.status==="failed"))
        Alert.alert(L("公開済み","Published"),L("実行中のセッションは以前のContextを保持する場合があります。","Running sessions may retain earlier Context."));
      else if(!context.published)Alert.alert(L("公開失敗","Publication failed"),
        L("正本は変更していません。ホストのContext公開状態を確認してください。","No source edit was made. Check publication on the host."));
      else publicationFeedback(context,L);
    }catch{Alert.alert(L("公開結果を確認できません","Publication unconfirmed"));}
    finally{changed();inFlight.current=false;setBusy(false);}
  }
  const field={color:colors.fg.primary,borderColor:colors.border.default,backgroundColor:colors.bg.canvas,borderRadius:radius.md};
  const unavailable=disabled||busy||!apiClient||!activeProfile;
  const catalog=(importControl?:{open:()=>void;disabled:boolean})=><View style={{flex:1,position:"relative"}}>
    <View style={{flex:1}} accessibilityElementsHidden={menu&&active} importantForAccessibility={menu&&active?"no-hide-descendants":"auto"}>
    {children(<>
      <CatalogIconButton icon={Plus} label={L("新規Skill","New Skill")} primary disabled={unavailable||!creationToken} onPress={start}/>
      {location.kind==="shared"?<CatalogIconButton icon={Ellipsis} label={L("Skillのその他の操作","More skill actions")}
        disabled={!activeProfile} busy={busy&&!open} expanded={menu} onPress={()=>{Keyboard.dismiss();setMenu(value=>!value);}}/>:null}
    </>)}
    </View>
    {menu&&active?<View style={[StyleSheet.absoluteFill,{zIndex:10}]} accessibilityViewIsModal>
      <Pressable style={StyleSheet.absoluteFill} accessibilityLabel={L("閉じる","Close menu")} onPress={()=>setMenu(false)}/>
      <View style={[styles.menu,{backgroundColor:colors.bg.raised,borderColor:colors.border.default,borderRadius:radius.md}]}>
        {[
          {label:L("Skillsを導入","Import Skills"),disabled:!importControl||importControl.disabled||unavailable,action:()=>importControl?.open()},
          {label:L("公開","Publish"),disabled:unavailable,action:()=>void publish()},
        ].map(item=><Pressable key={item.label} accessibilityRole="button" disabled={item.disabled} accessibilityState={{disabled:item.disabled}}
          onPress={()=>{setMenu(false);item.action();}} style={({pressed})=>[styles.menuItem,{backgroundColor:pressed?colors.bg.pressed:"transparent"}]}>
          <Text style={{fontSize:14,color:item.disabled?colors.fg.muted:colors.fg.primary}}>{item.label}</Text>
        </Pressable>)}
      </View>
    </View>:null}
  </View>;
  return <>
    {location.kind==="shared"?<ExternalSkillControls revision={revision} disabled={unavailable} renderImport={catalog}/>:catalog()}
    {open?<BottomSheetModal visible expanded title={L("新規Skill","New Skill")} onClose={close}>
      <Text style={{color:colors.fg.secondary}}>{location.kind==="shared"?"User":"Repository"}</Text>
      <TextInput accessibilityLabel="Skill name" placeholder="my-skill" placeholderTextColor={colors.fg.muted} autoCapitalize="none" autoCorrect={false} maxLength={128}
        value={name} onChangeText={setName} editable={!busy&&!blocked} style={[styles.field,field]}/>
      <TextInput accessibilityLabel={L("説明","Description")} placeholder={L("どのようなときに使うか","When to use this Skill")} placeholderTextColor={colors.fg.muted}
        multiline maxLength={2000} value={description} onChangeText={setDescription} editable={!busy&&!blocked} style={[styles.field,field,{minHeight:72}]}/>
      <TextInput accessibilityLabel={L("指示","Instructions")} placeholder="Markdown instructions" placeholderTextColor={colors.fg.muted}
        multiline autoCapitalize="none" autoCorrect={false} textAlignVertical="top" value={instructions} onChangeText={setInstructions} editable={!busy&&!blocked} style={[styles.field,field,{minHeight:220}]}/>
      {error?<Text accessibilityRole="alert" style={{color:colors.status.attention}}>{error}</Text>:null}
      <Pressable accessibilityRole="button" disabled={disabled||busy||blocked||!name.trim()||!description.trim()||!instructions.trim()||!apiClient} onPress={()=>void create()}
        style={[styles.action,{minHeight:48,borderRadius:radius.md,backgroundColor:colors.accent.solid,justifyContent:"center",opacity:(busy||blocked||!name.trim()||!description.trim()||!instructions.trim()||!apiClient)?0.45:1}]}>
        <Text style={{color:colors.fg.onAccent,fontWeight:"600"}}>{busy?L("作成中","Creating…"):L("作成","Create")}</Text>
      </Pressable>
    </BottomSheetModal>:null}
  </>;
}

export function DeleteSkillButton({location,name,packageId,sourcePath,active,onDeleted}:{location:ContextLocation;name:string;packageId:string;sourcePath?:string;active:boolean;onDeleted:()=>void}){
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const changed=useSkillMutation(location);
  const busy=useRef(false);
  const [deleting,setDeleting]=useState(false);
  const query=useQuery({queryKey:skillPackageKey(location,activeProfile?.serverId,activeProfile?.deviceId,packageId),
    enabled:Boolean(active&&apiClient),queryFn:({signal})=>apiClient!.getSkillPackage(location,packageId,signal),staleTime:0,retry:false});
  async function remove(revision:string){
    if(!apiClient||busy.current)return;
    busy.current=true;setDeleting(true);
    try{
      const result=await apiClient.deleteSkill(location,packageId,revision);
      onDeleted();publicationFeedback(result.context,L);
    }catch(cause){
      Alert.alert(L("削除結果を確認してください","Check removal result"),cause instanceof Error?cause.message:undefined);
      void query.refetch();
    }finally{changed();busy.current=false;setDeleting(false);}
  }
  const revision=query.data?.deleteRevision;
  if(!revision)return null;
  return <Pressable accessibilityRole="button" accessibilityLabel={L("Skillをゴミ箱へ移動","Move Skill to Trash")}
    disabled={deleting||query.isFetching||query.isError||!active||!apiClient} style={{width:44,height:44,alignItems:"center",justifyContent:"center"}}
    onPress={()=>Alert.alert(L("Skillを削除しますか？","Remove Skill?"),L((sourcePath??name)+" と関連ファイルをホストのゴミ箱に移動します。",(sourcePath??name)+" and all its associated files will be moved to the host’s Trash."),[
      {text:L("キャンセル","Cancel"),style:"cancel"},
      {text:L("ゴミ箱へ移動","Move to Trash"),style:"destructive",onPress:()=>void remove(revision)}
    ])}>
    {deleting?<ActivityIndicator color={colors.fg.secondary}/>:<Trash2 size={18} color={colors.status.danger}/>}
  </Pressable>;
}

export function SkillPublicationSummary({skill,active}:{skill:SharedSkill;active:boolean}){
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [expanded,setExpanded]=useState(false);
  const location={kind:"shared"} as const;
  const query=useQuery({queryKey:skillPackageKey(location,activeProfile?.serverId,activeProfile?.deviceId,skill.packageId),
    enabled:Boolean(active&&apiClient),queryFn:({signal})=>apiClient!.getSkillPackage(location,skill.packageId,signal),staleTime:0,retry:false});
  const labels:Record<SkillPublicationState,string>={
    current:L("一致","In sync"),out_of_sync:L("未反映","Out of sync"),excluded:L("対象外","Excluded"),
    unverified:L("未確認","Unverified"),conflict:L("競合","Conflict")
  };
  const publication=query.isError?undefined:query.data?.publication;
  const states=BACKEND_DISPLAY_ORDER.filter(backend=>skill.applicableBackends.includes(backend)).map(backend=>({
    backend,state:publication?.[backend]??"unverified" as SkillPublicationState
  }));
  const issue=skill.problem==="name_conflict"?L("同名のSkillが存在します。対象を確認して不要なUser Skillを削除してください。","Duplicate invocation name. Review the sources and remove the unwanted User Skill."):
    skill.problem==="system_conflict"?L("システムSkillと名前が競合しています。","Conflicts with a system Skill."):
    skill.problem==="invalid_definition"?L("SKILL.mdの名前または定義が不正です。","Invalid SKILL.md identity or definition."):
    skill.problem==="unverified"?L("予約名を確認できません。","Reserved names could not be verified."):null;
  return <View style={{paddingHorizontal:12,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle}}>
    {issue?<Text style={{paddingTop:8,color:colors.status.attention,fontSize:12}}>{issue}</Text>:null}
    <Pressable accessibilityRole="button" accessibilityState={{expanded}} onPress={()=>setExpanded(value=>!value)}
      style={{minHeight:44,flexDirection:"row",alignItems:"center",gap:8}}>
      <Text style={{flex:1,color:colors.fg.secondary,fontSize:12}}>
        {L("生成ファイル","Generated files")} · {query.isError?L("未確認","Unverified"):!query.data?L("確認中","Checking"):states.length?states.filter(s=>s.state==="current"||s.state==="excluded").length+"/"+states.length+" "+L("一致・対象外","in sync / excluded"):L("対象なし","No configured backend")}
      </Text>
      <Text style={{color:colors.accent.text,fontSize:12}}>{expanded?L("閉じる","Hide"):L("詳細","Details")}</Text>
    </Pressable>
    {expanded?<View style={{gap:5,paddingBottom:10}}>
      {states.map(({backend,state})=><View key={backend} style={{flexDirection:"row",justifyContent:"space-between",gap:8}}>
        <BackendName backend={backend} variant="short" size={14} style={{color:colors.fg.primary,fontSize:12}}/>
        <Text style={{color:state==="current"||state==="excluded"?colors.fg.secondary:colors.status.attention,fontSize:12}}>{labels[state]}</Text>
      </View>)}
      <Pressable accessibilityRole="button" disabled={query.isFetching} onPress={()=>void query.refetch()} style={{minHeight:44,justifyContent:"center"}}>
        <Text style={{color:colors.accent.text,fontSize:12}}>{L("再確認","Check again")}</Text>
      </Pressable>
      <Text style={{color:colors.fg.secondary,fontSize:12}}>{L("生成ファイルを照合した結果です。実行中セッションの再読み込みは保証しません。","Checks generated files only. Running sessions may retain earlier Context.")}</Text>
    </View>:null}
  </View>;
}

const styles=StyleSheet.create({
  menu:{position:"absolute",top:58,right:12,minWidth:180,maxWidth:"90%",paddingVertical:4,borderWidth:StyleSheet.hairlineWidth,elevation:8},
  menuItem:{minHeight:48,paddingHorizontal:16,paddingVertical:10,justifyContent:"center"},
  action:{flexDirection:"row",alignItems:"center",minHeight:44,gap:6},
  field:{borderWidth:1,minHeight:48,padding:12,fontSize:14},
});
