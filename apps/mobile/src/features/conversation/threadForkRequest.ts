import {isDefiniteSubmissionRejection,type NexusApiClient} from "@nexus/client/client";
import {confirmForkReceipt} from "@nexus/client/threadActions";
import type {ForkResponse} from "@nexus/client/types";
import {createPendingFork,createPendingSend,transitionPendingSend,type PendingForkRequest,type useConversationLocalStore} from "../../state/localStore";

/** Reserve before mutation; transfer the child's original input before
 * removing its parent's receipt. A replay may only use the stored body and
 * device identity, never a newly generated request ID or modified boundary. */
export async function executeForkRequest({client,serverId,conversationId,deviceId,request,retry,local,canDispatch}:{
  client:Pick<NexusApiClient,"createFork">;serverId:string;conversationId:string;deviceId:string;
  request:PendingForkRequest;retry:boolean;canDispatch:()=>boolean;
  local:Pick<ReturnType<typeof useConversationLocalStore>,"getPendingSend"|"setPendingSendPersisted"|"preserveForkChild">;
}):Promise<ForkResponse|undefined>{
  const pending=()=>local.getPendingSend(serverId,conversationId);
  const existing=pending();
  if(retry?(!existing?.fork||existing.deviceId!==deviceId||existing.clientRequestId!==request.clientRequestId):!!existing)
    throw new Error("Resolve the original Thread request first.");
  const record=retry?existing!:createPendingFork(request,deviceId);
  const write=(next:typeof record|null,expectedId:string|null)=>local.setPendingSendPersisted(serverId,conversationId,next,expectedId);
  let reserved=retry,received=false;
  try{
    if(!retry){await write(record,null);reserved=true;}
    if(!canDispatch()){
      if(!retry)await write(null,record.clientRequestId);
      return;
    }
    const result=confirmForkReceipt(conversationId,await client.createFork(conversationId,record.fork!));
    received=true;
    const child=result.conversation.conversationId;
    if(["failed","rejected","reserved","uncertain"].includes(result.sendStatus)){
      const status=result.sendStatus==="failed"||result.sendStatus==="rejected"?"rejected":
        result.sendStatus==="reserved"?"reserved":"uncertain";
      await local.preserveForkChild(serverId,child,transitionPendingSend(
        createPendingSend({...result.sendInput!,clientRequestId:record.clientRequestId+":send",deviceId}),status,result.sendError
      ));
    }
    await write(null,record.clientRequestId);
    return result;
  }catch(error){
    if(reserved&&pending()?.clientRequestId===record.clientRequestId){
      if(!retry&&!received&&isDefiniteSubmissionRejection(error))await write(null,record.clientRequestId);
      else await write(transitionPendingSend(record,"uncertain",error instanceof Error?error.message:String(error)),record.clientRequestId);
    }
    throw error;
  }
}
