import {Alert} from "react-native";
import {useQueryClient} from "@tanstack/react-query";
import {NexusApiError,type NexusApiClient} from "@nexus/client/client";
import type {ConversationSnapshot} from "@nexus/client/types";
import {currentRunningTurn} from "@nexus/client/queueUi";
import {canResolveInteraction,type InteractionDecision} from "@nexus/client/threadActions";
import {useAuth} from "../../state/authStore";
import {useI18n} from "../../i18n/I18nProvider";
import type {useThreadOperation} from "./useThreadOperation";

/** All immediate Thread mutations use the displayed identity and revision.
 * Never substitute a newer turn or question revision for a stale
 * confirmed action. Invalidate even when a transport result is uncertain. */
export function useThreadActions({conversationId,readSnapshot,operation,invalidateConversation}:{
  conversationId:string;readSnapshot:()=>ConversationSnapshot|undefined;
  operation:ReturnType<typeof useThreadOperation>;invalidateConversation:()=>void;
}){
  const {apiClient,activeProfile}=useAuth();
  const {locale}=useI18n();
  const qc=useQueryClient();
  async function run(title:string,work:(api:NexusApiClient,current:ConversationSnapshot)=>Promise<unknown>,navigation=false,control=false){
    if(!apiClient||!(control?operation.beginControl():operation.begin("action")))return false;
    try{
      const current=readSnapshot();
      if(!current)throw new Error("Thread state is unavailable. Refresh and try again.");
      await work(apiClient,current);
      return true;
    }catch(error){
      if(operation.isActive()){
        const message=error instanceof NexusApiError&&error.code==="approval_expired"
          ?locale==="ja"?"この承認リクエストの期限が切れました。":"This approval request has expired."
          :error instanceof Error?error.message:String(error);
        Alert.alert(title,message);
      }
      return false;
    }finally{
      invalidateConversation();
      if(navigation)void qc.invalidateQueries({queryKey:["conversations",activeProfile?.serverId]});
      if(control)operation.endControl();else operation.end();
    }
  }
  const resolve=(id:string,decision:InteractionDecision,title:string)=>run(title,async(api,current)=>{
    if(!canResolveInteraction(current,id,decision))throw new Error("The request changed. Review its current state.");
    await api.resolveInteraction(conversationId,id,decision);
  },false,true);
  const stop=(turnId:string,title:string)=>run(title,async(api,current)=>{
    const turn=currentRunningTurn(current);
    if(turn?.turnId!==turnId)throw new Error("The running turn changed.");
    await api.abortTurn(conversationId,turnId);
  },false,true);
  const settings=(input:Parameters<NexusApiClient["patchSettings"]>[1])=>run("AI settings",async(api,current)=>{
    if(input.expectedRevision!==current.aiSettings.revision)throw new Error("AI settings changed.");
    await api.patchSettings(conversationId,input);
  });
  const attributes=(input:Parameters<NexusApiClient["patchConversation"]>[1],title:string)=>run(title,async(api,current)=>{
    if(input.expectedRevision!==current.conversation.attrRevision)throw new Error("Thread attributes changed.");
    await api.patchConversation(conversationId,input);
  },true);
  const goal=(action:"start"|"pause"|"resume"|"cancel",objective:string|undefined)=>run("Goal",async(api,current)=>{
    if(current.conversation.archivedAt)throw new Error("The session changed.");
    await api.goalAction({action,conversationId,...(objective!==undefined?{objective}:{})});
  });
  return {resolve,stop,settings,attributes,goal};
}
