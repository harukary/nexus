import React,{useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,StyleSheet,Text,TextInput,View} from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {Plus,RefreshCw,Trash2} from "lucide-react-native";
import {NexusApiError} from "@nexus/client/client";
import type {ProjectWorktree,WorktreeOperationRequest} from "@nexus/client/types";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {useAuth} from "../../state/authStore";
import {useTheme} from "../../theme";
import {invalidateFileMutation} from "../files/fileMutationState";
import {useProjectWorkTargets,WorkTargetRows} from "./WorkTargetPicker";
import {parseWorktreeOperation,validWorktreeInput,workTargetsKey,worktreeFolderName,worktreeOperationKey} from "./workTarget";

const errorLabels:Record<string,string>={
  worktree_removal_not_allowed:"This checkout cannot be removed here.",
  worktree_referenced:"Used by a thread, task, or saved history.",
  worktree_dirty:"Contains local changes or untracked/ignored files.",
  worktree_status_unavailable:"Checkout status could not be verified.",
  worktree_revision_conflict:"The checkout changed. Refresh before removing it.",
  worktree_branch_invalid:"Invalid Git branch name.",
  worktree_destination_exists:"A folder already exists at the destination.",
  worktree_creation_failed:"Git did not confirm creation. Inspect the checkout list.",
  worktree_operation_interrupted:"The host restarted before recording the outcome.",
  worktree_operation_unconfirmed:"The operation outcome could not be confirmed."
};
const labelFor=(code:string|null|undefined)=>code?(errorLabels[code]??code):"Unknown outcome";
const newRequestId=()=>`mob_${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;

export function WorktreeManagerSheet({projectId,rootId,onSelect,onClose}:{
  projectId:string;rootId:string;onSelect:(rootId:string)=>void;onClose:()=>void;
}) {
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors,radius}}=useTheme();
  const cache=useQueryClient();
  const serverId=activeProfile?.serverId??"",deviceId=activeProfile?.deviceId??"";
  const storageKey=worktreeOperationKey(serverId,deviceId,projectId);
  const targets=useProjectWorkTargets(projectId);
  const [loaded,setLoaded]=useState(false);
  const [pending,setPending]=useState<WorktreeOperationRequest|null>(null);
  const [submitting,setSubmitting]=useState(false);
  const busyRef=useRef(false);
  const [storageError,setStorageError]=useState<string|null>(null);
  const [submitError,setSubmitError]=useState<string|null>(null);
  const [creating,setCreating]=useState(false);
  const [branch,setBranch]=useState("");
  const [customFolder,setCustomFolder]=useState<string|null>(null);
  const [createBranch,setCreateBranch]=useState(true);
  const folderName=customFolder??worktreeFolderName(branch);

  useEffect(()=>{
    let current=true;
    void AsyncStorage.getItem(storageKey).then(raw=>{
      if(!current)return;
      const request=parseWorktreeOperation(raw);
      if(raw&&!request){
        setStorageError("A saved operation could not be read. No new mutation will be sent.");
        return;
      }
      setPending(request);setLoaded(true);
    }).catch(()=>{if(current)setStorageError("Could not load the saved worktree operation.");});
    return()=>{current=false;};
  },[storageKey]);

  const receipt=useQuery({
    queryKey:["worktree-operation",serverId,deviceId,projectId,pending?.requestId],
    enabled:Boolean(apiClient&&loaded&&pending),
    queryFn:({signal})=>apiClient!.getWorktreeOperation(projectId,pending!.requestId,signal),
    refetchInterval:query=>query.state.data?.status==="running"?1200:false,
    retry:false,staleTime:0
  });
  const terminal=Boolean(receipt.data&&receipt.data.status!=="running");
  const missing=receipt.error instanceof NexusApiError&&receipt.error.code==="worktree_operation_not_found";
  const refreshTargets=()=>{
    void cache.invalidateQueries({queryKey:workTargetsKey(serverId,deviceId,projectId)});
    void invalidateFileMutation(cache,serverId,deviceId,projectId);
  };
  useEffect(()=>{
    if(terminal)refreshTargets();
  },[receipt.data?.requestId,receipt.data?.status]);

  async function submit(request:WorktreeOperationRequest,save:boolean) {
    if(!apiClient||!loaded||busyRef.current||(save&&pending))return;
    busyRef.current=true;setSubmitting(true);setSubmitError(null);
    try{
      // Persist before the network boundary so reopening the sheet can recover
      // the exact operation, including after the response was lost.
      if(save){
        await AsyncStorage.setItem(storageKey,JSON.stringify(request));
        setPending(request);
        setCreating(false);
      }
      try{await apiClient.submitWorktreeOperation(projectId,request);}
      catch(error){setSubmitError(error instanceof Error?error.message:String(error));}
      finally{
        await cache.invalidateQueries({queryKey:["worktree-operation",serverId,deviceId,projectId,request.requestId]});
        refreshTargets();
      }
    }catch(error){setStorageError(error instanceof Error?error.message:String(error));}
    finally{busyRef.current=false;setSubmitting(false);}
  }

  async function acknowledge():Promise<boolean> {
    if(busyRef.current)return false;
    busyRef.current=true;setSubmitting(true);
    try{
      await AsyncStorage.removeItem(storageKey);
      setPending(null);setSubmitError(null);setStorageError(null);setBranch("");setCustomFolder(null);setCreating(false);
      refreshTargets();
      return true;
    }catch{setStorageError("Could not clear the saved operation.");return false;}
    finally{busyRef.current=false;setSubmitting(false);}
  }

  function confirmRemove(tree:ProjectWorktree){
    if(!tree.revision||tree.removalBlocker||!loaded||pending||busyRef.current)return;
    const revision=tree.revision;
    Alert.alert("Remove worktree?",`${tree.label} · ${tree.branch??"detached"}\nThe checkout folder will be removed. The Git branch and commits will remain.`,[
      {text:"Cancel",style:"cancel"},
      {text:"Remove",style:"destructive",onPress:()=>void submit({requestId:newRequestId(),action:"remove",rootId:tree.rootId,expectedRevision:revision},true)}
    ]);
  }

  const button=(text:string,onPress:()=>void,disabled=false,primary=false,quiet=false)=><Pressable accessibilityRole="button" disabled={disabled}
    accessibilityState={{disabled}} onPress={onPress}
    style={[styles.button,{borderRadius:radius.pill,backgroundColor:quiet?"transparent":primary?(disabled?colors.bg.subtle:colors.accent.solid):colors.bg.subtle}]}>
    <Text style={{fontWeight:"600",color:disabled?colors.fg.muted:primary?colors.fg.onAccent:quiet?colors.fg.secondary:colors.fg.primary}}>{text}</Text>
  </Pressable>;
  const inputStyle=[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,backgroundColor:colors.bg.subtle,borderRadius:radius.md}];
  const canMutate=Boolean(apiClient&&loaded&&!pending&&!submitting&&!storageError&&targets.isSuccess);
  return <BottomSheetModal visible expanded title={creating&&!pending?"New worktree":"Worktrees"} scrollResetKey={creating?"create":"list"} onClose={onClose}>
    {storageError?<View style={{gap:8}}>
      <Text accessibilityRole="alert" style={{color:colors.status.danger}}>{storageError}</Text>
      {!loaded?button("Clear unreadable record",()=>Alert.alert(
        "Clear saved record?",
        "Check the checkout list first. Clearing the corrupted record re-enables worktree actions without canceling any operation already running on the host.",
        [{text:"Cancel",style:"cancel"},{text:"Clear",style:"destructive",onPress:()=>void (async()=>{
          if(await acknowledge())setLoaded(true);
        })()}]
      ),submitting):null}
    </View>:null}
    {pending?<View style={{gap:10,paddingBottom:12,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle}}>
      <Text style={{fontSize:16,fontWeight:"600",color:colors.fg.primary}}>{pending.action==="create"?"Create "+pending.folderName:"Remove worktree"}</Text>
      {submitting||receipt.isPending||receipt.data?.status==="running"?<View style={{flexDirection:"row",gap:8,alignItems:"center"}}>
        <ActivityIndicator color={colors.accent.text}/><Text style={{color:colors.fg.secondary}}>Checking operation…</Text>
      </View>:null}
      {terminal?<Text accessibilityRole="alert" style={{color:receipt.data?.status==="succeeded"?colors.fg.primary:colors.status.attention}}>
        {receipt.data?.status==="succeeded"?"Completed":labelFor(receipt.data?.error)}
      </Text>:null}
      {receipt.data?.status==="interrupted"?<Text style={{color:colors.fg.secondary}}>Review the refreshed checkout list. The operation will not be repeated automatically.</Text>:null}
      {receipt.isError&&!terminal?<Text accessibilityRole="alert" style={{color:colors.status.attention}}>
        {missing?"No receipt found. You can submit the same request ID without creating a duplicate.":"Could not check the operation. Its outcome is not confirmed."}
      </Text>:null}
      {submitError&&!terminal?<Text style={{color:colors.fg.secondary,fontSize:12}}>{submitError}</Text>:null}
      {terminal?button("Done",()=>void acknowledge(),submitting,true):button("Check status",()=>void receipt.refetch(),submitting||receipt.isFetching)}
      {missing&&!terminal&&!submitting?button("Submit same request",()=>void submit(pending,false)):null}
      {missing&&!terminal&&!submitting?button("Discard unrecorded request",()=>Alert.alert("Discard request?",
        "The host has no receipt yet. If an earlier request is still in transit, it may still complete. Check the worktree list before starting a new operation.",
        [{text:"Cancel",style:"cancel"},{text:"Discard",style:"destructive",onPress:()=>void acknowledge()}])):null}
    </View>:null}
    {creating&&!pending?<View style={{gap:10}}>
      <View style={{flexDirection:"row",gap:8}}>
        {[true,false].map(value=><Pressable key={String(value)} accessibilityRole="radio" accessibilityState={{selected:createBranch===value}}
          onPress={()=>setCreateBranch(value)} style={[styles.button,{flex:1,borderRadius:radius.md,backgroundColor:createBranch===value?colors.accent.soft:colors.bg.subtle}]}>
          <Text style={{color:createBranch===value?colors.accent.text:colors.fg.secondary,fontWeight:"600"}}>{value?"New branch":"Existing branch"}</Text>
        </Pressable>)}
      </View>
      <Text style={{color:colors.fg.secondary,fontSize:13}}>Branch</Text>
      <TextInput accessibilityLabel="Branch" value={branch} onChangeText={setBranch} autoCapitalize="none" autoCorrect={false} maxLength={200} style={inputStyle} placeholder="feature/example" placeholderTextColor={colors.fg.muted}/>
      <Text style={{color:colors.fg.secondary,fontSize:13}}>Folder name</Text>
      <TextInput accessibilityLabel="Worktree folder name" value={folderName} onChangeText={setCustomFolder} autoCapitalize="none" autoCorrect={false} maxLength={100} style={inputStyle}/>
      <Text style={{color:colors.fg.secondary,fontSize:12}}>{".worktree/"+(folderName||"…")}</Text>
      {createBranch?<Text style={{color:colors.fg.secondary,fontSize:12}}>Starts from the main checkout's current HEAD.</Text>:null}
      {button("Create worktree",()=>void submit({requestId:newRequestId(),action:"create",folderName,branch,createBranch},true),
        !canMutate||!validWorktreeInput(folderName,branch),true)}
      {button("Cancel",()=>setCreating(false),false,false,true)}
    </View>:<>
      <View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between"}}>
        <Text style={{fontSize:13,fontWeight:"600",color:colors.fg.secondary}}>Available checkouts</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Refresh worktrees" onPress={()=>void targets.refetch()} style={styles.icon}>
          {targets.isFetching?<ActivityIndicator color={colors.fg.secondary}/>:<RefreshCw size={19} color={colors.fg.secondary}/>}
        </Pressable>
      </View>
      {targets.isPending?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {targets.isError?<Text accessibilityRole="alert" style={{color:colors.status.attention}}>Could not load worktrees. Refresh to retry.</Text>:null}
      {targets.data?<WorkTargetRows data={targets.data} rootId={rootId} disabled={targets.isError||submitting}
        onSelect={onSelect} renderAction={(_root,tree)=>tree&&!tree.isPrimary?(
          <View style={{alignItems:"flex-end",maxWidth:120,paddingLeft:6}}>
            {tree.removalBlocker?<Text style={{fontSize:11,textAlign:"right",color:colors.fg.muted}}>{tree.removalBlocker==="worktree_referenced"?"In use":tree.removalBlocker==="worktree_dirty"?"Local changes":tree.locked?"Locked":"Not removable"}</Text>:
              <Pressable accessibilityRole="button" accessibilityLabel={"Remove "+tree.label} disabled={!canMutate||!tree.revision}
                onPress={()=>confirmRemove(tree)} style={[styles.icon,{opacity:canMutate?1:0.45}]}>
                <Trash2 size={18} color={colors.status.danger}/>
              </Pressable>}
          </View>
        ):null}/>:null}
      {!pending&&targets.isSuccess&&targets.data?.canCreate?<Pressable accessibilityRole="button" disabled={!canMutate}
        onPress={()=>setCreating(true)} style={[styles.button,{flexDirection:"row",gap:8,borderRadius:radius.pill,backgroundColor:colors.bg.subtle}]}>
        <Plus size={18} color={colors.accent.text}/><Text style={{color:colors.accent.text,fontWeight:"600"}}>Create worktree</Text>
      </Pressable>:null}
    </>}
  </BottomSheetModal>;
}
const styles=StyleSheet.create({
  button:{minHeight:48,paddingHorizontal:12,paddingVertical:10,alignItems:"center",justifyContent:"center"},
  input:{minHeight:48,paddingHorizontal:12,borderWidth:1,fontSize:15},
  icon:{width:44,height:44,alignItems:"center",justifyContent:"center"}
});
