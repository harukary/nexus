import React,{useState} from "react";
import {Pressable,Text,View} from "react-native";
import {Folder,ChevronRight} from "lucide-react-native";
import {useAuth} from "../../state/authStore";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {ProjectFolderPicker} from "../project-add/ProjectFolderPicker";

/** The folder picker only selects; it never registers a project. */
export function UnassignedDirectoryPicker({value,onChange,disabled=false,allowDefault=true,onBrowsingChange}:{
  value:string|null;
  onChange:(value:string|null)=>void;
  disabled?:boolean;
  allowDefault?:boolean;
  onBrowsingChange?:(browsing:boolean)=>void;
}){
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors}}=useTheme();
  const {locale}=useI18n(),ja=locale==="ja";
  const [browsing,setBrowsing]=useState(false);
  const browse=(next:boolean)=>{setBrowsing(next);onBrowsingChange?.(next);};
  return <View style={{gap:8}}>
    <Text style={{fontWeight:"600",fontSize:13,color:colors.fg.secondary}}>{ja?"作業ディレクトリ":"Working directory"}</Text>
    {browsing&&apiClient&&activeProfile?<View style={{gap:8}}>
      <ProjectFolderPicker client={apiClient} serverId={activeProfile.serverId} deviceId={activeProfile.deviceId}
        {...(value?{initialPath:value}:{})} onSelect={folder=>{onChange(folder.path);browse(false);}}/>
      <Pressable accessibilityRole="button" onPress={()=>browse(false)} style={{minHeight:44,justifyContent:"center"}}>
        <Text style={{color:colors.accent.text}}>{ja?"キャンセル":"Cancel"}</Text>
      </Pressable>
    </View>:<>
      <Pressable accessibilityRole="button" disabled={disabled||!apiClient||!activeProfile}
        accessibilityLabel={ja?"作業ディレクトリを選択":"Choose working directory"}
        onPress={()=>browse(true)} style={{flexDirection:"row",alignItems:"center",gap:10,minHeight:48}}>
        <Folder size={18} color={colors.fg.secondary}/>
        <Text style={{flex:1,color:colors.fg.primary,fontSize:14}}>{value??(ja?"ホストの既定値":"Host default")}</Text>
        <ChevronRight size={18} color={colors.fg.secondary}/>
      </Pressable>
      {value&&allowDefault?<Pressable accessibilityRole="button" disabled={disabled} onPress={()=>onChange(null)}
        style={{minHeight:44,justifyContent:"center"}}><Text style={{color:colors.accent.text}}>{ja?"既定値に戻す":"Use host default"}</Text></Pressable>:null}
    </>}
    <Text style={{color:colors.fg.secondary,fontSize:12}}>{ja?"選択したフォルダはProjectとして登録されません。":"Selecting a folder does not register a project."}</Text>
  </View>;
}
