import React,{useState} from "react";
import {ActivityIndicator,Alert,Pressable,ScrollView,StyleSheet,Text,View} from "react-native";
import {ArrowUp,Pause,Play,Trash2,X} from "lucide-react-native";
import type {ConversationQueue,ConversationQueueItem,ConversationSnapshot,QueueMutation} from "@nexus/client/types";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {canRemoveQueueItem,queueControls,queueItemSteerState} from "@nexus/client/queueUi";

function useQueueReasons(){
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const reasons:Record<string,string>={
    user:L("手動で停止中","Paused manually"),
    turn_failed:L("前のターンが失敗しました","Previous turn failed"),
    turn_interrupted:L("前のターンを中断しました","Previous turn interrupted"),
    conversation_recovery_required:L("セッションの復旧が必要です","Session recovery required"),
    conversation_execution_closed:L("実行終了","Execution closed"),
    queue_dispatch_unconfirmed:L("送信結果が未確定です","Delivery unconfirmed"),
    file_ref_revision_mismatch:L("参照ファイルが変更されました","Referenced file changed"),
    queue_actor_revoked:L("登録した端末の権限が失効しました","Enqueueing device was revoked"),
    backend_state_unavailable:L("実行状態を確認できません","Backend state unavailable")
  };
  const reason=(code:string|null)=>reasons[code??""]??code??L("停止中","Paused");
  return {L,reason};
}

function confirmSteerIfNeeded(
  item:ConversationQueueItem,
  settingsDiffer:boolean,
  L:(ja:string,en:string)=>string,
  cancelLabel:string,
  onConfirm:()=>void
){
  if(!settingsDiffer){onConfirm();return;}
  const modelLabel=item.settings.model??L("既定モデル","Default model");
  const effortSuffix=item.settings.reasoningEffort?` (${item.settings.reasoningEffort})`:"";
  Alert.alert(
    L("実行中の設定に追記","Steer into running turn"),
    L(
      `この入力は ${modelLabel}${effortSuffix} で登録されていますが、実行中のターンのモデル・設定で追記されます。`,
      `This item was queued with ${modelLabel}${effortSuffix}, but will steer into the active turn using its running model and settings.`
    ),
    [{text:cancelLabel,style:"cancel"},{text:L("送信","Send"),onPress:onConfirm}]
  );
}

export function QueueSummary({queue,snapshot,busy=false,recoveryRequired=false,archived=false,onMutate}:{
  queue:ConversationQueue;
  snapshot?:ConversationSnapshot;
  busy?:boolean;
  recoveryRequired?:boolean;
  archived?:boolean;
  onMutate:(mutation:QueueMutation)=>Promise<void>;
}){
  const {theme:{colors,radius}}=useTheme();
  const {t}=useI18n();
  const {L,reason}=useQueueReasons();
  const [expandedId,setExpandedId]=useState<string|null>(null);
  const controls=queueControls(queue,recoveryRequired,archived);
  const enabled=!busy&&!controls.busy;
  const run=(mutation:QueueMutation)=>{
    void onMutate(mutation).catch(error=>{
      Alert.alert(L("Queueを更新できませんでした","Could not update queue"),error instanceof Error?error.message:String(error));
    });
  };

  const steerBlockLabel=(code:string|null)=>({
    busy:L("送信中のため追記不可","Dispatching"),
    interaction:L("承認・質問の応答待ち","Waiting on approval/question"),
    attachments:L("添付ありは追記不可","Attachments cannot steer"),
    backend_mismatch:L("別Backendのため追記不可","Different backend"),
    unsupported:L("追記非対応","Steer unsupported"),
    recovery_required:L("復旧が必要","Recovery required")
  }[code??""]??null);
  return (
    <View style={[styles.tray,{backgroundColor:colors.bg.chrome,borderTopColor:colors.border.subtle}]}>
      {(queue.paused||controls.canPause||controls.canClear)?(
        <View style={styles.pauseRow}>
          {queue.paused?<View style={[styles.dot,{backgroundColor:colors.status.attention}]}/>:null}
          <Text numberOfLines={1} style={{flex:1,fontSize:12,fontWeight:"500",color:colors.status.attention}}>
            {queue.paused?reason(queue.pauseReason):""}
          </Text>
          {controls.canPause?(
            <Pressable
              disabled={!enabled}
              accessibilityRole="button"
              accessibilityLabel={L("Queueを一時停止","Pause queue")}
              accessibilityState={{disabled:!enabled}}
              hitSlop={6}
              onPress={()=>run({action:"pause",expectedRevision:queue.revision})}
              style={({pressed})=>[styles.actionCircle,{opacity:!enabled?0.4:pressed?0.78:1}]}
            >
              <Pause size={15} color={colors.fg.secondary}/>
            </Pressable>
          ):controls.canResume?(
            <Pressable
              disabled={!enabled}
              accessibilityRole="button"
              accessibilityLabel={L("Queueを再開","Resume queue")}
              accessibilityState={{disabled:!enabled}}
              hitSlop={6}
              onPress={()=>run({action:"resume",expectedRevision:queue.revision})}
              style={({pressed})=>[styles.actionCircle,{backgroundColor:colors.accent.soft,borderRadius:radius.pill,opacity:!enabled?0.4:pressed?0.78:1}]}
            >
              <Play size={14} color={colors.accent.text} fill={colors.accent.text}/>
            </Pressable>
          ):null}
          {controls.canClear?(
            <Pressable
              disabled={!enabled}
              accessibilityRole="button"
              accessibilityLabel={L("Queueをすべて削除","Clear queue")}
              accessibilityState={{disabled:!enabled}}
              hitSlop={6}
              onPress={()=>Alert.alert(
                L("Queueをクリア","Clear queue"),
                L("待機中の入力を削除します。実行済みのメッセージは残ります。","Remove pending inputs. Messages already accepted will remain."),
                [{text:t("cancel"),style:"cancel"},{text:L("削除","Clear"),style:"destructive",onPress:()=>run({action:"clear",expectedRevision:queue.revision})}]
              )}
              style={({pressed})=>[styles.actionCircle,{opacity:!enabled?0.4:pressed?0.7:1}]}
            >
              <Trash2 size={15} color={colors.status.danger}/>
            </Pressable>
          ):null}
        </View>
      ):null}

      <ScrollView
        style={styles.list}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {queue.items.map((item,index)=>{
          const expanded=expandedId===item.id;
          const steerState=queueItemSteerState(snapshot,item);
          const removable=canRemoveQueueItem(item);
          const isFailed=item.status==="failed";
          const isUncertain=item.status==="uncertain";
          const isDispatching=item.status==="dispatching";
          const previewText=item.input?.text||L("添付入力","Attachment input");
          const attachmentCount=(item.input?.fileRefs.length??0)+(item.input?.artifactIds.length??0)+(item.input?.invocations?.length??0);
          return (
            <View
              key={item.id}
              style={[
                styles.itemRow,
                index>0&&{borderTopWidth:StyleSheet.hairlineWidth,borderTopColor:colors.border.subtle}
              ]}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{expanded}}
                accessibilityLabel={previewText}
                onPress={()=>setExpandedId(current=>current===item.id?null:item.id)}
                style={styles.itemBody}
              >
                <Text
                  selectable={expanded}
                  numberOfLines={expanded?undefined:1}
                  style={{fontSize:13,color:isFailed||isUncertain?colors.status.attention:colors.fg.primary}}
                >
                  {previewText}
                </Text>
                {(isFailed||isUncertain||attachmentCount>0||(!steerState.canSteer&&steerBlockLabel(steerState.reason)))?(
                  <Text numberOfLines={1} style={{fontSize:11,color:isFailed||isUncertain?colors.status.attention:colors.fg.secondary}}>
                    {[
                      isUncertain?L("送信結果未確定（再実行されません）","Unconfirmed (will not retry)"):null,
                      isFailed&&item.errorCode?reason(item.errorCode):null,
                      attachmentCount>0?L(`添付 ${attachmentCount}`,`${attachmentCount} attached`):null,
                      item.status==="queued"&&!steerState.canSteer?steerBlockLabel(steerState.reason):null
                    ].filter(Boolean).join(" · ")}
                  </Text>
                ):null}
              </Pressable>

              <View style={styles.itemActions}>
                {isDispatching?(
                  <ActivityIndicator size="small" color={colors.fg.secondary} style={styles.actionCircle}/>
                ):null}
                {item.status==="queued"&&steerState.canSteer?(
                  <Pressable
                    disabled={!enabled}
                    accessibilityRole="button"
                    accessibilityLabel={L("今の実行に追記","Steer into current run")}
                    accessibilityState={{disabled:!enabled}}
                    hitSlop={6}
                    onPress={()=>confirmSteerIfNeeded(item,steerState.settingsDiffer,L,t("cancel"),
                      ()=>run({action:"steer",expectedRevision:queue.revision,itemId:item.id}))}
                    style={({pressed})=>[styles.actionCircle,{backgroundColor:colors.accent.soft,borderRadius:radius.pill,opacity:!enabled?0.4:pressed?0.78:1}]}
                  >
                    <ArrowUp size={16} color={colors.accent.text} strokeWidth={2.2}/>
                  </Pressable>
                ):null}
                {removable?(
                  <Pressable
                    disabled={!enabled}
                    accessibilityRole="button"
                    accessibilityLabel={L("待機入力を削除","Remove queued input")}
                    accessibilityState={{disabled:!enabled}}
                    hitSlop={6}
                    onPress={()=>Alert.alert(
                      L("待機入力を削除","Remove queued input"),
                      L("この入力をQueueから削除します。","Remove this input from the queue."),
                      [{text:t("cancel"),style:"cancel"},{text:L("削除","Remove"),style:"destructive",onPress:()=>run({action:"remove",expectedRevision:queue.revision,itemId:item.id})}]
                    )}
                    style={({pressed})=>[styles.actionCircle,{opacity:!enabled?0.35:pressed?0.7:1}]}
                  >
                    <X size={16} color={colors.fg.secondary}/>
                  </Pressable>
                ):null}
              </View>
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles=StyleSheet.create({
  tray:{
    borderTopWidth:StyleSheet.hairlineWidth,
    paddingHorizontal:12,
    paddingTop:4
  },
  pauseRow:{
    flexDirection:"row",
    alignItems:"center",
    gap:8,
    minHeight:36,
    paddingHorizontal:4
  },
  dot:{
    width:6,
    height:6,
    borderRadius:3
  },
  list:{
    maxHeight:168
  },
  listContent:{
    gap:0
  },
  itemRow:{
    flexDirection:"row",
    alignItems:"center",
    gap:8,
    minHeight:40,
    paddingVertical:4,
    paddingHorizontal:4
  },
  itemBody:{
    flex:1,
    minWidth:0,
    gap:2,
    justifyContent:"center"
  },
  itemActions:{
    flexDirection:"row",
    alignItems:"center",
    gap:4
  },
  actionCircle:{
    width:32,
    height:32,
    alignItems:"center",
    justifyContent:"center"
  }
});
