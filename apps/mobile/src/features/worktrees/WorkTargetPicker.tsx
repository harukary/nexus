import React from "react";
import {ActivityIndicator,Pressable,StyleSheet,Text,TextInput,View} from "react-native";
import {useQuery} from "@tanstack/react-query";
import {Check,Folder,GitBranch} from "lucide-react-native";
import type {ProjectRoot,ProjectWorkTargets,ProjectWorktree,WorkTargetSelection} from "@nexus/client/types";
import {useAuth} from "../../state/authStore";
import {useTheme} from "../../theme";
import {targetForRoot,workTargetsKey} from "./workTarget";

export function useProjectWorkTargets(projectId:string|null,enabled=true) {
  const {apiClient,activeProfile}=useAuth();
  return useQuery({
    queryKey:workTargetsKey(activeProfile?.serverId,activeProfile?.deviceId,projectId),
    enabled:Boolean(apiClient&&projectId&&enabled),
    queryFn:({signal})=>apiClient!.listProjectWorktrees(projectId!,signal),staleTime:0
  });
}

export function WorkTargetRows({data,rootId,onSelect,disabled=false,renderAction}:{
  data:ProjectWorkTargets;
  rootId:string;
  onSelect:(rootId:string)=>void;
  disabled?:boolean;
  renderAction?:(root:ProjectRoot,tree:ProjectWorktree|undefined)=>React.ReactNode;
}) {
  const {theme:{colors}}=useTheme();
  return <View accessibilityRole="radiogroup">
    {data.roots.map(root=>{
      const tree=data.worktrees.find(candidate=>candidate.rootId===root.rootId);
      const selected=rootId===root.rootId;
      return <View key={root.rootId} style={[styles.row,{borderColor:colors.border.subtle}]}>
        <Pressable accessibilityRole="radio" accessibilityState={{selected,disabled}} disabled={disabled}
          onPress={()=>onSelect(root.rootId)} style={styles.choice}>
          {tree?<GitBranch size={18} color={colors.fg.secondary}/>:<Folder size={18} color={colors.fg.secondary}/>}
          <View style={{flex:1,minWidth:0,gap:3}}>
            <Text numberOfLines={1} style={{fontSize:15,fontWeight:selected?"600":"400",color:colors.fg.primary}}>
              {root.isPrimary?"Main checkout":root.label}
            </Text>
            {tree?<Text numberOfLines={2} style={{fontSize:12,color:colors.fg.secondary}}>
              {[tree.branch??(tree.head?"Detached "+tree.head.slice(0,7):"No commits"),tree.dirtyCount===null?"Status unavailable":tree.dirtyCount===0?"Clean":tree.dirtyCount+" changed",tree.locked?"Locked":null,root.access==="read_only"?"Read only":null].filter(Boolean).join(" · ")}
            </Text>:root.access==="read_only"?<Text style={{fontSize:12,color:colors.fg.secondary}}>Read only</Text>:null}
          </View>
          {selected?<Check size={18} color={colors.accent.text}/>:null}
        </Pressable>
        {renderAction?.(root,tree)}
      </View>;
    })}
  </View>;
}

export function WorkTargetPicker({query,value,onChange,disabled=false,showDirectory=true}:{
  query:ReturnType<typeof useProjectWorkTargets>;
  value:WorkTargetSelection;
  onChange:(value:WorkTargetSelection)=>void;
  disabled?:boolean;
  showDirectory?:boolean;
}) {
  const {theme:{colors,radius}}=useTheme();
  return <View style={{gap:8}}>
    <Text style={{fontSize:13,fontWeight:"600",color:colors.fg.secondary}}>Work target</Text>
    {query.isPending?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {query.isError?<Pressable accessibilityRole="button" onPress={()=>void query.refetch()}><Text style={{color:colors.status.attention}}>Could not load work targets · Retry</Text></Pressable>:null}
    {query.data?<WorkTargetRows data={query.data} rootId={value.rootId} onSelect={rootId=>onChange(targetForRoot(value,rootId))}
      disabled={disabled||query.isError}/>:null}
    {query.isSuccess&&!query.data?.roots.some(root=>root.rootId===value.rootId)?
      <Text accessibilityRole="alert" style={{color:colors.status.attention}}>The selected checkout is unavailable. Choose another target.</Text>:null}
    {showDirectory&&query.data?.roots.some(root=>root.rootId===value.rootId)?<>
      <Text style={{fontSize:13,color:colors.fg.secondary}}>Working directory (relative to checkout)</Text>
      <TextInput accessibilityLabel="Working directory" value={value.workingDirectory??""}
        onChangeText={workingDirectory=>onChange({...value,workingDirectory})} editable={!disabled}
        autoCapitalize="none" autoCorrect={false} maxLength={1024} placeholder="Checkout root"
        placeholderTextColor={colors.fg.muted} style={[styles.input,{borderRadius:radius.md,color:colors.fg.primary,borderColor:colors.border.default,backgroundColor:colors.bg.subtle}]}/>
    </>:null}
  </View>;
}
const styles=StyleSheet.create({
  row:{minHeight:56,flexDirection:"row",alignItems:"center",borderBottomWidth:StyleSheet.hairlineWidth},
  choice:{minHeight:56,flex:1,flexDirection:"row",alignItems:"center",gap:10,paddingVertical:8},
  input:{minHeight:48,borderWidth:1,paddingHorizontal:12,fontSize:14}
});
