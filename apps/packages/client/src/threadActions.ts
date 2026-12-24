import type {ConversationInteraction,ConversationMessage,ConversationSnapshot,ConversationInput,ForkResponse} from "./types";
import {NexusApiError} from "./client";

/** Display admission mirrors the committed boundary contract; the host still
 * checks the exact identity and revision at the point of mutation. */
export function canForkMessage(snapshot:ConversationSnapshot|undefined,message:ConversationMessage):boolean{
  return !!snapshot&&message.conversationId===snapshot.conversation.conversationId&&
    message.inContext&&message.phase!=="unconfirmed"&&
    (message.committedSeq!==null||!["delta","streaming","partial"].includes(message.phase));
}

export type InteractionDecision=
  | {kind:"approval";decision:"accept"|"decline";action?:"accept"|"accept_always"|"decline"|"interrupt";message?:string}
  | {kind:"question";decision:"answer"|"cancel";expectedRevision:number;answers?:string[][]};

export function canResolveInteraction(snapshot:ConversationSnapshot|undefined,id:string,body:InteractionDecision):boolean{
  const interaction=snapshot?.interactions.find(item=>item.id===id&&item.kind===body.kind);
  if(!snapshot||!interaction||interaction.actionable===false||
    !interaction.current)return false;
  return body.kind==="approval"?interaction.kind==="approval"&&interaction.status==="pending":
    interaction.kind==="question"&&interaction.status==="open"&&interaction.revision===body.expectedRevision;
}

export function interactionViewKey(item:ConversationInteraction):string{
  return JSON.stringify([item.kind,item.id,item.current,item.kind==="question"?item.revision:item.status]);
}

/** A fork's child is distinct from its source. Never clear a parent's local
 * reservation on a malformed receipt or lose an unresolved child's input. */
export function confirmForkReceipt(sourceId:string,result:ForkResponse):ForkResponse{
  const child=result?.conversation;
  const status=result?.sendStatus;
  const input:ConversationInput|undefined=result?.sendInput;
  if(!child||typeof child.conversationId!=="string"||!child.conversationId||child.conversationId===sourceId||
    child.parentConversationId!==sourceId||!["not_requested","accepted","reserved","uncertain","rejected","failed"].includes(status)||
    !Number.isSafeInteger(result.copiedMessageCount)||result.copiedMessageCount<0||typeof result.replayed!=="boolean"||
    (status==="accepted"&&!result.sendResult)||
    (result.sendResult&&(result.sendResult.conversationId!==child.conversationId||result.sendResult.status!==status))||
    (["reserved","uncertain","rejected","failed"].includes(status)&&
      (!input||typeof input.text!=="string"||!Array.isArray(input.fileRefs)||!Array.isArray(input.artifactIds)||
        input.invocations!==undefined&&!Array.isArray(input.invocations)))){
    throw new NexusApiError("uncertain","Invalid fork receipt");
  }
  return result;
}
