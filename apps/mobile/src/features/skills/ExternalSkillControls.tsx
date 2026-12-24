import React,{useRef,useState,type ReactNode} from "react";
import {ActivityIndicator,Alert,Pressable,StyleSheet,Text,TextInput,View} from "react-native";
import {Download,RefreshCw,Trash2} from "lucide-react-native";
import {useQueryClient} from "@tanstack/react-query";
import type {ExternalSkillPreview,ExternalSkillSource,SharedSkill,ExternalSkillResult} from "@nexus/client/types";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {useAuth} from "../../state/authStore";
import {useI18n} from "../../i18n/I18nProvider";
import {useTheme} from "../../theme";
import {invalidateSharedSkillMutation} from "../files/fileMutationState";

export function ExternalSkillControls({revision,skill,disabled,onRemoved,renderImport}:{
  revision?:string;skill?:SharedSkill;disabled?:boolean;onRemoved?:()=>void;
  renderImport?:(trigger:{open:()=>void;disabled:boolean})=>ReactNode;
}){
  const {apiClient,activeProfile}=useAuth();
  const {locale}=useI18n();
  const {theme:{colors,radius}}=useTheme();
  const cache=useQueryClient();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const installed=skill?.installed;
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [source,setSource]=useState<ExternalSkillSource>({kind:"git",location:"",directory:""});
  const [preview,setPreview]=useState<ExternalSkillPreview|null>(null),[selected,setSelected]=useState<string[]>([]);
  const [observedRevision,setObservedRevision]=useState(revision??"");
  const lock=useRef(false);
  const changed=()=>{if(activeProfile)void invalidateSharedSkillMutation(cache,activeProfile.serverId,activeProfile.deviceId);};
  const report=(result:ExternalSkillResult)=>{
    changed();
    if(!result.context.published)Alert.alert(L("保存済み・公開失敗","Saved · Publication failed"),L("公開のみ再試行してください。","Use Publish to retry."));
    else if(Object.values(result.context.runtime).some(state=>state.status==="failed"))Alert.alert(L("公開済み・再読み込み未確認","Published · Reload unconfirmed"));
  };
  const start=()=>{
    if(disabled||busy||!apiClient||revision===undefined)return;
    setSource(installed?.source??{kind:"git",location:"",directory:""});
    setObservedRevision(revision);setPreview(null);setSelected([]);setError("");setOpen(true);
  };
  const fetchPreview=async()=>{
    if(disabled||!apiClient||lock.current)return;
    lock.current=true;setBusy(true);setError("");setPreview(null);setSelected([]);
    try{
      const result=await apiClient.previewExternalSkills(source);
      setPreview(result);
      if(installed){
        const item=result.items.find(item=>item.name===skill?.name&&item.path===installed.path);
        if(!item)setError(L("元のSkillが見つかりません。","The original Skill is missing from the source."));
        else setSelected([item.path]);
      }
    }catch(cause){setError(cause instanceof Error?cause.message:L("取得失敗","Preview failed"));}
    finally{lock.current=false;setBusy(false);}
  };
  const apply=async()=>{
    if(disabled||!apiClient||lock.current||!preview||!selected.length)return;
    lock.current=true;setBusy(true);setError("");
    try{
      const selections=preview.items.filter(item=>selected.includes(item.path)).map(({name,path,digest})=>({name,path,digest}));
      const result=await apiClient.applyExternalSkills({source:preview.source,commit:preview.commit,selections,expectedRevision:observedRevision,confirm:true,...(skill?{updateName:skill.name}:{})});
      setOpen(false);report(result);
    }catch(cause){setError(cause instanceof Error?cause.message:L("結果を確認してください","Check the current catalog."));setPreview(null);changed();}
    finally{lock.current=false;setBusy(false);}
  };
  const remove=()=>{
    if(disabled||!apiClient||!skill||lock.current||revision===undefined)return;
    Alert.alert(L("アンインストールしますか？","Uninstall Skill?"),skill.name,[
      {text:L("キャンセル","Cancel"),style:"cancel"},
      {text:L("アンインストール","Uninstall"),style:"destructive",onPress:()=>{void (async()=>{
        if(lock.current)return;
        lock.current=true;setBusy(true);
        try{const result=await apiClient.uninstallExternalSkill(skill.name,revision);report(result);onRemoved?.();}
        catch(cause){Alert.alert(L("削除結果を確認してください","Check removal result"),cause instanceof Error?cause.message:undefined);changed();}
        finally{lock.current=false;setBusy(false);}
      })();}}
    ]);
  };
  const field={color:colors.fg.primary,borderColor:colors.border.default,backgroundColor:colors.bg.canvas,borderRadius:radius.md};
  const unavailable=Boolean(disabled||busy||!apiClient||revision===undefined);
  const action=(label:string,onPress:()=>void,primary=false,off=false)=><Pressable accessibilityRole="button" onPress={onPress} disabled={unavailable||off}
    style={[styles.action,{justifyContent:"center",borderRadius:radius.md,backgroundColor:primary?colors.accent.solid:colors.bg.canvas,opacity:unavailable||off?.45:1}]}>
      <Text style={{color:primary?colors.fg.onAccent:colors.accent.text,fontWeight:"600"}}>{label}</Text>
    </Pressable>;
  if(skill&&!installed)return null;
  return <>
    {installed?<View style={{paddingHorizontal:12,paddingBottom:4}}>
      <Text selectable style={{color:colors.fg.secondary,fontSize:12}}>{installed.source.location}{installed.source.directory?"/"+installed.source.directory:""}{installed.path?"/"+installed.path:""}{installed.commit?" · "+installed.commit.slice(0,8):""}</Text>
      <View style={styles.actions}>
        <Pressable accessibilityRole="button" onPress={start} disabled={unavailable} style={styles.action}><RefreshCw size={16} color={colors.accent.text}/><Text style={{color:colors.accent.text}}>{L("更新","Update")}</Text></Pressable>
        <Pressable accessibilityRole="button" onPress={remove} disabled={unavailable} style={styles.action}><Trash2 size={16} color={colors.status.danger}/><Text style={{color:colors.status.danger}}>{L("アンインストール","Uninstall")}</Text></Pressable>
      </View>
    </View>:renderImport?renderImport({open:start,disabled:unavailable}):<Pressable accessibilityRole="button" onPress={start} disabled={unavailable} style={[styles.action,{alignSelf:"flex-end",paddingHorizontal:12,opacity:unavailable?.45:1}]}><Download size={16} color={colors.accent.text}/><Text style={{color:colors.accent.text,fontWeight:"600"}}>{L("Skillsを導入","Import Skills")}</Text></Pressable>}
    {open?<BottomSheetModal visible expanded title={installed?L("Skillを更新","Update Skill"):L("Skillsを導入","Import Skills")} onClose={()=>{if(!lock.current)setOpen(false);}}>
      {!installed?<View style={styles.actions}>{(["git","local"] as const).map(kind=><Pressable key={kind} accessibilityRole="button" accessibilityState={{selected:source.kind===kind}} onPress={()=>{setSource({...source,kind});setPreview(null);}} disabled={busy} style={styles.action}><Text style={{color:source.kind===kind?colors.accent.text:colors.fg.secondary,fontWeight:"600"}}>{kind==="git"?"Git":L("ローカル","Local")}</Text></Pressable>)}</View>:null}
      <TextInput accessibilityLabel={L("導入元","Source")} value={source.location} onChangeText={location=>{setSource({...source,location});setPreview(null);}} editable={!busy&&!installed} placeholder={source.kind==="git"?"owner/repository":"~/workspace/skills"} placeholderTextColor={colors.fg.muted} autoCapitalize="none" autoCorrect={false} style={[styles.field,field]}/>
      {!installed?<TextInput accessibilityLabel={L("サブディレクトリ（任意）","Subdirectory (optional)")} value={source.directory} onChangeText={directory=>{setSource({...source,directory});setPreview(null);}} editable={!busy} placeholder="skills" placeholderTextColor={colors.fg.muted} autoCapitalize="none" autoCorrect={false} style={[styles.field,field]}/>:null}
      {action(L("内容を確認","Preview"),()=>void fetchPreview(),false,!source.location.trim())}
      {busy?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {error?<Text accessibilityRole="alert" style={{color:colors.status.danger}}>{error}</Text>:null}
      {preview?<View style={{gap:8}}>
        <Text style={{color:colors.fg.secondary,fontSize:12}}>{installed?L("現在: ","Current: ")+(installed.commit??installed.digest).slice(0,8)+" → ":""}{(preview.commit??"").slice(0,12)}</Text>
        {preview.items.filter(item=>!installed||item.path===installed.path&&item.name===skill?.name).map(item=><Pressable key={item.path} accessibilityRole="checkbox" accessibilityState={{checked:selected.includes(item.path)}} disabled={busy||!!installed} onPress={()=>setSelected(values=>values.includes(item.path)?values.filter(value=>value!==item.path):[...values,item.path])}
          style={[styles.row,{borderColor:colors.border.subtle}]}>
          <Text style={{color:colors.accent.text,fontSize:18}}>{selected.includes(item.path)?"☑":"☐"}</Text><View style={{flex:1}}><Text style={{color:colors.fg.primary,fontWeight:"600"}}>{item.name}</Text><Text style={{color:colors.fg.secondary,fontSize:12}}>{item.description}</Text></View>
        </Pressable>)}
        {preview.rejected.length?<Text style={{color:colors.status.attention}}>{L("導入できないSkill: ","Rejected packages: ")}{preview.rejected.join(", ")}</Text>:null}
        <Text style={{color:colors.fg.secondary,fontSize:12}}>{L("導入元の指示とスクリプトを信頼できる場合のみ続けてください。","Continue only if you trust the source instructions and scripts.")}</Text>
        {action(installed?L("更新を確定","Confirm update"):L("選択したSkillsを導入","Install selected Skills"),()=>void apply(),true,!selected.length)}
      </View>:null}
    </BottomSheetModal>:null}
  </>;
}
const styles=StyleSheet.create({
  actions:{flexDirection:"row",alignItems:"center",gap:8},
  action:{minHeight:44,flexDirection:"row",alignItems:"center",gap:6,paddingHorizontal:8},
  field:{minHeight:44,borderWidth:1,padding:10},
  row:{flexDirection:"row",gap:10,alignItems:"center",paddingVertical:8,borderBottomWidth:StyleSheet.hairlineWidth},
});
