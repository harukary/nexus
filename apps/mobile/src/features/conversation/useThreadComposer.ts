import {useEffect,useRef,useState} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import {File} from "expo-file-system";
import {Alert} from "react-native";
import {MAX_BINARY_BYTES,NexusApiError,isDefiniteSubmissionRejection,sendReceiptDisposition} from "@nexus/client/client";
import type {ConversationSnapshot,ConversationQueue,QueueEnqueueReceipt,QueueMutation,ForkResponse} from "@nexus/client/types";
import {inputActions,type ComposerAction} from "@nexus/client/queueUi";
import type {PendingMessageBubble} from "@nexus/client/pendingMessage";
import {useAuth} from "../../state/authStore";
import {useI18n} from "../../i18n/I18nProvider";
import {previewExists,previewGeneration,previewScopeFromProfile,writePreview} from "../../state/previewCache";
import {createPendingSend,pendingQueueRequest,transitionPendingSend,type PendingForkRequest,type PendingSendRecord,type useConversationLocalStore} from "../../state/localStore";

import {MAX_INLINE_IMAGE_BYTES,isPreviewableImageMime,seedThumbnailCacheFromBase64} from "../../components/AttachmentThumbnail";
import {executeForkRequest} from "./threadForkRequest";
import type {useThreadOperation} from "./useThreadOperation";

type DraftArtifactMeta={name:string;mimeType?:string;previewUri?:string};
const DRAFT_ARTIFACT_META_PREFIX="nexus.draftArtifacts.v1:";
const draftArtifactMetaKey=(serverId:string,conversationId:string)=>`${DRAFT_ARTIFACT_META_PREFIX}${serverId}::${conversationId}`;
function parseDraftArtifactMeta(raw:string|null):Record<string,DraftArtifactMeta>{
  if(!raw)return {};
  try{
    const parsed=JSON.parse(raw) as unknown;
    if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))return {};
    const out:Record<string,DraftArtifactMeta>={};
    for(const [id,val] of Object.entries(parsed)){
      if(!val||typeof val!=="object"||Array.isArray(val))continue;
      const entry=val as Record<string,unknown>;
      if(typeof entry.name!=="string")continue;
      out[id]={
        name:entry.name,
        ...(typeof entry.mimeType==="string"?{mimeType:entry.mimeType}:{}),
        ...(typeof entry.previewUri==="string"?{previewUri:entry.previewUri}:{})
      };
    }
    return out;
  }catch{return {};}
}

export function makeClientRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `mob_${uuid}`;
  return `mob_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Mobile draft admission, exact request identity and durable delivery recovery.
 * The server owns execution; reconciliation is read-only except for an explicit
 * retry of the same Queue registration.
 */
export function useThreadComposer({conversationId,snapshot,local,updateQueue,invalidateConversation,followAfterSend,getTimelineTail,operation,onFreshThread}:{
  conversationId:string;snapshot:ConversationSnapshot|undefined;
  local:ReturnType<typeof useConversationLocalStore>;
  updateQueue:(incoming:ConversationQueue)=>void;invalidateConversation:()=>void;followAfterSend:()=>void;
  getTimelineTail?:()=>{lastMessageId:number;latestSeq:number}|null;
  operation:ReturnType<typeof useThreadOperation>;
  onFreshThread:(id:string,sourceArchived:boolean)=>void;
}){
  const {apiClient,activeProfile}=useAuth();
  const {t,locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const serverId=activeProfile?.serverId??"default";
  const {isHydrated,getDraft,setDraft,clearDraftIfUnchanged,flushDraft,getPendingSend,setPendingSendPersisted}=local;
  const {busy,begin,end,isMounted,isBusy}=operation;
  const checkingPending=busy==="check";
  const pending=getPendingSend(serverId,conversationId);
  const botHome=snapshot?.conversation.botRole==="home";
  const editable=Boolean(isHydrated&&snapshot&&!snapshot.conversation.archivedAt&&busy!=="action"&&
    !pending?.fork&&pending?.freshThreadRevision===undefined);
  const canSubmit=editable&&!busy&&!operation.uploading&&!pending;
  const canAttach=editable&&!operation.uploading&&!!apiClient&&!!activeProfile&&getDraft(serverId,conversationId).artifactIds.length<20;
  const [pendingBubble,setPendingBubble]=useState<PendingMessageBubble|null>(null);
  const [artifactNameMap,setArtifactNameMap]=useState<Record<string,string>>({});
  const [artifactPreviewMap,setArtifactPreviewMap]=useState<Record<string,string>>({});
  const artifactMetaRef=useRef<Record<string,DraftArtifactMeta>>({});
  const hydratedArtifactsRef=useRef<Set<string>>(new Set());
  useEffect(()=>{setPendingBubble(null);},[serverId,conversationId]);
  const clearPendingBubble=(clientRequestId?:string)=>{
    setPendingBubble(prev=>!prev||clientRequestId!==undefined&&prev.clientRequestId!==clientRequestId?prev:null);
  };
  const activeArtifactIds=isHydrated?getDraft(serverId,conversationId).artifactIds:[];
  const activeArtifactKey=activeArtifactIds.join(",");
  const metaStorageKey=draftArtifactMetaKey(serverId,conversationId);
  const saveArtifactMeta=(nextIds:string[],patch?:{id:string;meta:DraftArtifactMeta})=>{
    const next:Record<string,DraftArtifactMeta>={};
    for(const id of nextIds){
      const existing=patch?.id===id?patch.meta:artifactMetaRef.current[id];
      if(existing)next[id]=existing;
    }
    artifactMetaRef.current=next;
    if(nextIds.length===0||Object.keys(next).length===0){
      void AsyncStorage.removeItem(metaStorageKey).catch(()=>undefined);
    }else{
      void AsyncStorage.setItem(metaStorageKey,JSON.stringify(next)).catch(()=>undefined);
    }
  };
  useEffect(()=>{
    hydratedArtifactsRef.current=new Set();
    artifactMetaRef.current={};
  },[metaStorageKey]);
  useEffect(()=>{
    if(!isHydrated)return;
    const ids=activeArtifactKey?activeArtifactKey.split(","):[];
    if(ids.length===0){
      if(Object.keys(artifactMetaRef.current).length>0)saveArtifactMeta([]);
      return;
    }
    let alive=true;
    void AsyncStorage.getItem(metaStorageKey).then(raw=>{
      if(!alive)return;
      const stored=parseDraftArtifactMeta(raw);
      const merged={...stored,...artifactMetaRef.current};
      artifactMetaRef.current=merged;
      const names:Record<string,string>={};
      const previews:Record<string,string>={};
      for(const id of ids){
        const entry=merged[id];
        if(entry?.name)names[id]=entry.name;
        if(entry?.previewUri&&previewExists(entry.previewUri))previews[id]=entry.previewUri;
      }
      if(Object.keys(names).length)setArtifactNameMap(prev=>({...names,...prev}));
      if(Object.keys(previews).length)setArtifactPreviewMap(prev=>({...previews,...prev}));
      if(!apiClient||!activeProfile)return;
      const scope=previewScopeFromProfile(activeProfile);
      const generation=previewGeneration(scope.serverId);
      for(const id of ids){
        if(previews[id]||hydratedArtifactsRef.current.has(id))continue;
        const entry=merged[id];
        if(entry?.mimeType&&!isPreviewableImageMime(entry.mimeType))continue;
        hydratedArtifactsRef.current.add(id);
        void apiClient.fetchAuthenticatedBinary(apiClient.getArtifactContentUrl(id),{
          maxBytes:MAX_INLINE_IMAGE_BYTES,
          ...(entry?.mimeType?{fallbackMimeType:entry.mimeType}:{})
        }).then(binary=>{
          if(!alive||generation!==previewGeneration(scope.serverId)||!isPreviewableImageMime(binary.mimeType))return;
          const fileName=entry?.name??`artifact-${id.slice(0,8)}.png`;
          const file=writePreview(binary,fileName,scope,generation);
          setArtifactPreviewMap(prev=>({...prev,[id]:file.uri}));
          saveArtifactMeta(getDraft(serverId,conversationId).artifactIds,{
            id,
            meta:{name:fileName,mimeType:binary.mimeType,previewUri:file.uri}
          });
        }).catch(()=>undefined);
      }
    }).catch(()=>undefined);
    return()=>{alive=false;};
  },[isHydrated,activeArtifactKey,metaStorageKey,apiClient,activeProfile?.serverId,activeProfile?.deviceId,activeProfile?.pairedAt]);
  const showError=(title:string,error:unknown)=>{
    if(operation.isActive())Alert.alert(title,error instanceof Error?error.message:String(error));
  };
  const currentPending=()=>getPendingSend(serverId,conversationId);
  const owns=(record:PendingSendRecord)=>currentPending()?.clientRequestId===record.clientRequestId;
  const originalDevice=(record:PendingSendRecord)=>record.deviceId??record.queue?.deviceId;
  const draftRevision=(record:PendingSendRecord)=>record.draftUpdatedAt??record.queue?.draftUpdatedAt;
  const write=(record:PendingSendRecord|null,expectedId:string|null)=>
    setPendingSendPersisted(serverId,conversationId,record,expectedId);
  const persistPending=async(record:PendingSendRecord|null,expectedId:string|null)=>{
    try{await write(record,expectedId);return true;}
    catch(error){showError(L("送信状態を保存できませんでした","Could not save send state"),error);return false;}
  };
  async function consumeOriginalDraft(record:PendingSendRecord){
    if(!owns(record))throw new Error("Pending request changed");
    const revision=draftRevision(record);
    if(revision!==undefined)await clearDraftIfUnchanged(serverId,conversationId,revision);
  }
  async function accepted(record:PendingSendRecord,queueReceipt?:QueueEnqueueReceipt){
    if(queueReceipt)updateQueue(queueReceipt.queue);
    if(!record.queue&&!record.fork&&record.freshThreadRevision===undefined){
      setPendingBubble(prev=>prev&&prev.clientRequestId===record.clientRequestId
        ?{...prev,phase:"accepted",submitting:false}:prev);
    }else{
      clearPendingBubble(record.clientRequestId);
    }
    if(owns(record)){
      // Covers a crash after reserving the request but before removing its draft.
      await consumeOriginalDraft(record);
      await write(null,record.clientRequestId);
    }
    invalidateConversation();
  }
  async function reconcilePendingSend(record:PendingSendRecord,manual:boolean){
    if(record.fork||record.freshThreadRevision!==undefined||!apiClient||!owns(record)||!begin("check"))return;
    try{
      const device=originalDevice(record);
      if(device!==undefined&&device!==activeProfile?.deviceId)
        throw new Error(L("登録時の端末接続が必要です","The original device connection is required"));
      if(record.queue){
        await accepted(record,await apiClient.getQueueRequest(conversationId,record.clientRequestId));
        return;
      }
      const receipt=await apiClient.getSendRequest(conversationId,record.clientRequestId);
      const disposition=sendReceiptDisposition(receipt);
      if(disposition==="accepted"){await accepted(record);return;}
      if(!owns(record))return;
      if(disposition==="abandoned"){
        // Keep the original input available for explicit recovery. Abandonment is
        // not evidence that the previous native execution never happened.
        setPendingBubble(prev=>prev&&prev.clientRequestId===record.clientRequestId
          ?{...prev,phase:"uncertain",submitting:false}:prev);
        await write(transitionPendingSend(record,"uncertain",L(
          "以前のセッションの入力です。実行された可能性があります。必要な場合だけ下書きへ戻してください。",
          "This input belongs to an abandoned execution and may have executed. Restore it only if you intend to submit it again."
        )),record.clientRequestId);
      }else if(disposition!==record.status||manual){
        if(disposition==="rejected")clearPendingBubble(record.clientRequestId);
        else if(disposition==="uncertain")setPendingBubble(prev=>prev&&prev.clientRequestId===record.clientRequestId
          ?{...prev,phase:"uncertain",submitting:false}:prev);
        await write(transitionPendingSend(record,disposition),record.clientRequestId);
      }
      invalidateConversation();
    }catch(error){
      if(owns(record)){
        // GET 404 is not proof an earlier POST will never arrive. Preserve
        // the same identity for read-back (and exact Queue retry).
        const missing=error instanceof NexusApiError&&error.kind==="not_found";
        const message=missing?record.queue?L(
          "Queue受付を確認できません。同じIDで登録を再試行できます。",
          "No queue receipt yet. You can retry registration with the same ID."
        ):L("受付を確認できません。以前の入力が実行された可能性があります。",
          "No send receipt yet. The original input may have executed."):
          error instanceof Error?error.message:String(error);
        await persistPending(transitionPendingSend(record,"uncertain",message),record.clientRequestId);
        setPendingBubble(prev=>prev&&prev.clientRequestId===record.clientRequestId
          ?{...prev,phase:"uncertain",submitting:false}:prev);
      }
      if(manual&&!(error instanceof NexusApiError&&error.kind==="not_found"))
        showError(L("状態を確認できませんでした","Could not check status"),error);
    }finally{end();}
  }

  const reconcileRef=useRef(reconcilePendingSend);
  reconcileRef.current=reconcilePendingSend;
  // A visible Thread reconciles on open/foreground return. Hidden routes
  // never start an operation and a fork is never replayed automatically.
  useEffect(()=>{
    if(!isHydrated||!apiClient||!operation.active)return;
    const record=currentPending();
    if(record&&!record.fork&&record.freshThreadRevision===undefined&&(record.status==="reserved"||record.status==="uncertain"))void reconcileRef.current(record,false);
  },[apiClient,isHydrated,operation.active]);

  async function submit(record:PendingSendRecord,action:ComposerAction,retry:boolean){
    if(!apiClient||!owns(record))return;
    let dispatched=false;
    try{
      if(originalDevice(record)!==activeProfile?.deviceId)throw new Error("The original device connection is required");
      await consumeOriginalDraft(record);
      if(!owns(record))return;
      // Re-check scope after the durable reservation/draft operation.
      if(!operation.isActive()){
        // The reservation survives navigation; do not dispatch from a hidden composer.
        if(retry)setPendingBubble(prev=>prev&&prev.clientRequestId===record.clientRequestId?{...prev,phase:"uncertain",submitting:false}:prev);
        else clearPendingBubble(record.clientRequestId);
        await write(transitionPendingSend(record,retry?"uncertain":"rejected","Submission stopped before dispatch"),record.clientRequestId);
        return;
      }
      if(action==="queue"){
        dispatched=true;
        await accepted(record,await apiClient.enqueueInput(conversationId,pendingQueueRequest(record)));
        return;
      }
      followAfterSend();
      dispatched=true;
      const receipt=await apiClient.sendMessage(conversationId,{
        clientRequestId:record.clientRequestId,text:record.text,
        ...(record.fileRefs.length?{fileRefs:record.fileRefs}:{}),
        ...(record.artifactIds.length?{artifactIds:record.artifactIds}:{}),
        ...(record.invocations?.length?{invocations:record.invocations}:{}),
        intent:action==="steer"?"steer":"send"
      });
      if(receipt.status==="accepted"){await accepted(record);return;}
      if(receipt.status==="rejected")clearPendingBubble(record.clientRequestId);
      else setPendingBubble(prev=>prev&&prev.clientRequestId===record.clientRequestId?{...prev,phase:"uncertain",submitting:false}:prev);
      await write(transitionPendingSend(record,receipt.status),record.clientRequestId);
    }catch(error){
      if(owns(record)){
        // Failure of a retry cannot decide the original attempt's outcome.
        const rejected=!retry&&(!dispatched||isDefiniteSubmissionRejection(error));
        if(rejected)clearPendingBubble(record.clientRequestId);
        else setPendingBubble(prev=>prev&&prev.clientRequestId===record.clientRequestId?{...prev,phase:"uncertain",submitting:false}:prev);
        await persistPending(transitionPendingSend(record,rejected?"rejected":"uncertain",
          error instanceof Error?error.message:String(error)),record.clientRequestId);
      }
    }finally{invalidateConversation();}
  }
  async function submitFresh(record:PendingSendRecord,retry:boolean){
    if(!apiClient||!snapshot||record.freshThreadRevision===undefined||!owns(record)||record.deviceId!==activeProfile?.deviceId)return;
    if(!operation.isActive())return;
    try{
      if(botHome){
        const botHomeId=snapshot.conversation.botId;
        if(!botHomeId)throw new Error("Bot Home is unavailable");
        // The pending record is scoped to this original Home, including legacy /new records.
        const reset=await apiClient.resetBotHome(botHomeId,conversationId);
        if(!owns(record))return;
        await consumeOriginalDraft(record);
        await write(null,record.clientRequestId);
        if(operation.isActive()&&reset.homeConversationId)onFreshThread(reset.homeConversationId,true);
        return;
      }
      const result=await apiClient.createFreshThread(conversationId,record.freshThreadRevision,record.clientRequestId);
      if(!owns(record))return;
      await consumeOriginalDraft(record);
      await write(null,record.clientRequestId);
      if(operation.isActive())onFreshThread(result.conversation.conversationId,result.sourceArchived);
    }catch(error){
      if(owns(record)){
        if(!retry&&isDefiniteSubmissionRejection(error))await persistPending(null,record.clientRequestId);
        else await persistPending(transitionPendingSend(record,"uncertain",error instanceof Error?error.message:String(error)),record.clientRequestId);
      }
      showError(botHome?L("Home を更新できませんでした","Could not refresh Home"):L("新しいスレッドを作成できませんでした","Could not create new thread"),error);
    }finally{invalidateConversation();}
  }
  async function retryFreshThread(){
    const record=currentPending();
    if(!record||record.freshThreadRevision===undefined||record.deviceId!==activeProfile?.deviceId||!begin("action"))return;
    try{await submitFresh(record,true);}finally{end();}
  }
  async function handleSend(action:ComposerAction){
    if(!apiClient||!snapshot||!isHydrated||!activeProfile||isBusy()||!isMounted())return;
    const draft=getDraft(serverId,conversationId),text=draft.text.trim();
    if(action==="fork"||action==="compact"||action==="btw"||!inputActions(snapshot,draft).includes(action))return;
    if(!text&&!draft.fileRefs.length&&!draft.artifactIds.length&&!draft.invocations?.length)return;
    if((draft.invocations?.length??0)>20){
      Alert.alert(L("呼び出し数の上限","Invocation limit"),L("一度に送信できるSkill・Prompt・Subagentは合計20件までです。選択を減らしてください。","Select at most 20 Skills, Prompts or Subagents per message."));
      return;
    }
    if(currentPending()){
      Alert.alert(t("deliveryUncertain"),L("前の入力を確認または下書きに戻してから送信してください。","Check or restore the previous input before sending another."));
      return;
    }
    const fresh=action==="new"||action==="refresh";
    if(!begin(fresh?"action":"send"))return;
    try{
      const tail=action==="send"||action==="steer"?getTimelineTail?.()??null:null;
      const record:PendingSendRecord={...createPendingSend({
        clientRequestId:makeClientRequestId(),deviceId:activeProfile.deviceId,draftUpdatedAt:draft.updatedAt,
        text:text||(draft.invocations?.length?"":"See attached files."),fileRefs:draft.fileRefs,artifactIds:draft.artifactIds,
        ...(draft.invocations?.length?{invocations:draft.invocations}:{}),
        ...(action==="queue"?{queue:{deviceId:activeProfile.deviceId,
          expectedSettings:{...snapshot.aiSettings.effective,revision:snapshot.aiSettings.revision},draftUpdatedAt:draft.updatedAt}}:{})
      }),...(fresh?{freshThreadRevision:snapshot.conversation.attrRevision}:{})};
      if(action==="send"||action==="steer"){
        setPendingBubble({
          clientRequestId:record.clientRequestId,
          phase:"sending",
          submitting:true,
          text:record.text,
          fileRefs:record.fileRefs,
          artifactIds:record.artifactIds,
          ...(record.invocations?.length?{invocations:record.invocations}:{}),
          baselineLastMessageId:tail?.lastMessageId??null,
          baselineLatestSeq:tail?.latestSeq??null
        });
      }
      // Compare-and-set and persist before any network mutation.
      await write(record,null);
      if(fresh)await submitFresh(record,false);
      else await submit(record,action,false);
    }catch(error){clearPendingBubble();showError(L("送信を開始できませんでした","Could not start sending"),error);}
    finally{end();}
  }
  async function handleCheckPendingDelivery(){
    const record=currentPending();if(record)await reconcilePendingSend(record,true);
  }
  async function retryPendingQueue(){
    const record=currentPending();
    if(!record?.queue||record.replayBlocked||record.status==="rejected"||originalDevice(record)!==activeProfile?.deviceId||!apiClient||!begin("send"))return;
    try{await submit(record,"queue",true);}finally{end();}
  }
  async function handleQueueMutation(mutation:QueueMutation){
    if(!apiClient)throw new Error(L("ホストに接続できません","Host unavailable"));
    if(!begin("action"))throw new Error("Another Thread operation is in progress");
    try{
      const current=await apiClient.mutateQueue(conversationId,mutation);
      if(!Number.isSafeInteger(current?.revision)||!Array.isArray(current?.items))
        throw new Error(L("Queue更新を確認できません","Queue update unconfirmed"));
      updateQueue(current);
    }finally{end();invalidateConversation();}
  }
  function restorePendingToDraft(record:PendingSendRecord){
    if(record.fork||record.freshThreadRevision!==undefined)return;
    const apply=async()=>{
      if(!owns(record)||!begin("check"))return;
      try{
        const draft=getDraft(serverId,conversationId);
        if(draftRevision(record)!==draft.updatedAt){
          setDraft(serverId,conversationId,{
            text:draft.text?`${record.text}\n\n${draft.text}`:record.text,
            fileRefs:[...record.fileRefs,...draft.fileRefs],
            artifactIds:[...record.artifactIds,...draft.artifactIds.filter(id=>!record.artifactIds.includes(id))],
            invocations:[...(record.invocations??[]),...(draft.invocations??[])]
          });
        }
        // Never discard a receipt before its original input is durable.
        await flushDraft(serverId,conversationId);
        await write(null,record.clientRequestId);
        clearPendingBubble(record.clientRequestId);
      }catch(error){showError(t("restoreToDraft"),error);}
      finally{end();}
    };
    if(record.status==="rejected"&&currentPending()?.status==="rejected"){void apply();return;}
    Alert.alert(t("restoreToDraft"),L(
      "この送信はすでに受け付けられている可能性があります。下書きへ戻して再送すると重複する場合があります。",
      "This message may already have been accepted. Restoring and resending could create a duplicate."
    ),[{text:t("cancel"),style:"cancel"},{text:t("restoreToDraft"),style:"destructive",onPress:()=>void apply()}]);
  }
  async function submitFork(request:PendingForkRequest,retry=false):Promise<ForkResponse|undefined>{
    if(!apiClient||!activeProfile||!isHydrated||!operation.isActive())return;
    const existing=currentPending();
    if(retry&&existing?.replayBlocked)throw new Error("Check the existing branches before creating a new fork.");
    if(!retry&&(existing||!snapshot))return;
    if(!begin("action"))return;
    try{
      return await executeForkRequest({client:apiClient,serverId,conversationId,deviceId:activeProfile.deviceId,
        request,retry,local,canDispatch:operation.isActive});
    }finally{end();invalidateConversation();}
  }
  function forgetPendingFork(record:PendingSendRecord){
    if(!record.fork)return;
    Alert.alert(L("分岐要求を解除","Clear fork receipt"),L(
      "分岐が作成済みの可能性があります。先に分岐一覧を確認してください。要求の解除は分岐や実行を取り消しません。",
      "The branch may already exist. Check the branches first. Clearing this receipt does not undo a fork or its execution."
    ),[{text:t("cancel"),style:"cancel"},{text:L("要求を解除","Clear receipt"),style:"destructive",onPress:()=>void (async()=>{
      if(!owns(record)||!begin("check"))return;
      try{await write(null,record.clientRequestId);}catch(error){showError("Could not clear fork receipt",error);}
      finally{end();}
    })()}]);
  }
  function forgetPendingFreshThread(record:PendingSendRecord){
    if(record.freshThreadRevision===undefined)return;
    Alert.alert(botHome?L("Home の更新要求を解除","Clear Home refresh receipt"):L("新規スレッド要求を解除","Clear new-thread receipt"),botHome?L(
      "Home がすでに更新されている可能性があります。要求を解除しても更新は取り消されません。",
      "Home may already have been refreshed. Clearing this receipt does not undo the refresh."
    ):L(
      "新規スレッドが作成済みの可能性があります。先にスレッド一覧を確認してください。要求の解除は作成済みのスレッドや実行を取り消しません。",
      "The new thread may already exist. Check the thread list first. Clearing this receipt does not undo creation or execution."
    ),[{text:t("cancel"),style:"cancel"},{text:L("要求を解除","Clear receipt"),style:"destructive",onPress:()=>void (async()=>{
      if(!owns(record)||!begin("check"))return;
      try{await write(null,record.clientRequestId);}catch(error){showError("Could not clear new-thread receipt",error);}
      finally{end();}
    })()}]);
  }
  async function uploadArtifactPayload(payload:{fileName:string;mimeType?:string;contentBase64:string}){
    if(!apiClient||!isMounted())return;
    const uploaded=await apiClient.uploadArtifact(conversationId,{
      fileName:payload.fileName,
      ...(payload.mimeType?{mimeType:payload.mimeType}:{}),
      contentBase64:payload.contentBase64
    });
    // Read the draft after the upload: removals and newer typing are not
    // overwritten by a closure over the original array.
    if(!isMounted())return;
    const latest=getDraft(serverId,conversationId);
    if(latest.artifactIds.length>=20)return;
    if(!latest.artifactIds.includes(uploaded.artifactId)){
      setDraft(serverId,conversationId,{artifactIds:[...latest.artifactIds,uploaded.artifactId]});
      await flushDraft(serverId,conversationId);
    }
    if(isMounted()){
      setArtifactNameMap(prev=>({...prev,[uploaded.artifactId]:uploaded.fileName}));
      let previewUri:string|null=null;
      if(activeProfile){
        previewUri=seedThumbnailCacheFromBase64(
          previewScopeFromProfile(activeProfile),
          uploaded.artifactId,
          uploaded.fileName,
          payload.mimeType,
          payload.contentBase64,
          uploaded.sha256 ? { etag: `"${uploaded.sha256}"` } : undefined
        );
        if(previewUri)setArtifactPreviewMap(prev=>({...prev,[uploaded.artifactId]:previewUri!}));
      }
      hydratedArtifactsRef.current.add(uploaded.artifactId);
      saveArtifactMeta(getDraft(serverId,conversationId).artifactIds,{
        id:uploaded.artifactId,
        meta:{
          name:uploaded.fileName,
          ...(payload.mimeType?{mimeType:payload.mimeType}:{}),
          ...(previewUri?{previewUri}:{})
        }
      });
    }
  }
  function beginUpload(){
    return canAttach&&getDraft(serverId,conversationId).artifactIds.length<20&&operation.beginUpload();
  }
  async function uploadPickedAssets<T extends {uri:string}>(
    assets:readonly T[],
    resolve:(asset:T)=>{size?:number;fileName:string;mimeType?:string}
  ){
    const remaining=Math.max(1,20-getDraft(serverId,conversationId).artifactIds.length);
    for(const asset of assets.slice(0,remaining)){
      if(!isMounted()||getDraft(serverId,conversationId).artifactIds.length>=20)break;
      const meta=resolve(asset),file=new File(asset.uri);
      if((file.size||meta.size||0)>MAX_BINARY_BYTES){
        Alert.alert(L("ファイルが大きすぎます","File too large"),L("添付できるのは 1 ファイル 25 MB までです。","Attachments are limited to 25 MB per file."));
        continue;
      }
      const contentBase64=await file.base64();
      await uploadArtifactPayload({fileName:meta.fileName,mimeType:meta.mimeType,contentBase64});
    }
    if(isMounted()&&assets.length>remaining){
      Alert.alert(L("添付数の上限です","Attachment limit reached"),L("1 回の送信で添付できるのは 20 件までです。","You can attach up to 20 items per message."));
    }
  }
  async function attachFile(){
    if(!beginUpload())return;
    try{
      const picked=await DocumentPicker.getDocumentAsync({copyToCacheDirectory:true,multiple:true});
      if(picked.canceled||!picked.assets.length||!isMounted())return;
      await uploadPickedAssets(picked.assets,asset=>({size:asset.size,fileName:asset.name,mimeType:asset.mimeType}));
    }catch(error){showError("Upload failed",error);}
    finally{operation.endUpload();}
  }
  async function attachImage(){
    if(!beginUpload())return;
    try{
      const remaining=Math.max(1,20-getDraft(serverId,conversationId).artifactIds.length);
      const picked=await ImagePicker.launchImageLibraryAsync({
        mediaTypes:["images"],
        allowsMultipleSelection:true,
        selectionLimit:remaining,
        quality:1
      });
      if(picked.canceled||!picked.assets.length||!isMounted())return;
      await uploadPickedAssets(picked.assets,asset=>{
        const fallbackExt=asset.mimeType==="image/png"?"png":asset.mimeType==="image/webp"?"webp":asset.mimeType==="image/gif"?"gif":asset.mimeType==="image/heic"?"heic":"jpg";
        return {
          size:asset.fileSize,
          fileName:asset.fileName||`image-${Date.now()}.${fallbackExt}`,
          mimeType:asset.mimeType??`image/${fallbackExt==="jpg"?"jpeg":fallbackExt}`
        };
      });
    }catch(error){showError("Upload failed",error);}
    finally{operation.endUpload();}
  }
  async function attachPastedImage(payload:{fileName?:string;mimeType?:string;contentBase64?:string;error?:string}){
    if(payload.error){
      if(operation.isActive()){
        const message=payload.error==="too_large"
          ?L("添付できるのは 1 ファイル 25 MB までです。","Attachments are limited to 25 MB per file.")
          :payload.error==="unsupported_type"
            ?L("この画像形式は貼り付けできません。","This image format is not supported.")
            :L("画像を読み取れませんでした。","Could not read the pasted image.");
        Alert.alert(L("画像を貼り付けできませんでした","Could not paste image"),message);
      }
      return;
    }
    if(!payload.contentBase64||!payload.mimeType)return;
    if(!beginUpload())return;
    try{
      await uploadArtifactPayload({
        fileName:payload.fileName||`pasted-${Date.now()}.png`,
        mimeType:payload.mimeType,
        contentBase64:payload.contentBase64
      });
    }catch(error){showError(L("画像を貼り付けできませんでした","Could not paste image"),error);}
    finally{operation.endUpload();}
  }
  return {editable,canSubmit,canAttach,checkingPending,pendingBubble,clearPendingBubble,handleSend,handleCheckPendingDelivery,reconcilePendingSend,retryPendingQueue,retryFreshThread,
    handleQueueMutation,restorePendingToDraft,submitFork,forgetPendingFork,forgetPendingFreshThread,attachFile,attachImage,attachPastedImage,artifactNameMap,artifactPreviewMap};
}
