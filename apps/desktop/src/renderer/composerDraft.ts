import type {ConversationInput,ConversationSnapshot} from "@nexus/client/types";
import type {PendingOperation} from "../shared/bridge";

export const emptyInput=():ConversationInput=>({text:"",fileRefs:[],artifactIds:[],invocations:[]});

// The same text may have been typed again. Only the submitted object belongs
// to this receipt, in both the main pane and embedded thread views.
export function clearSubmittedDraft(drafts:Record<string,ConversationInput>,key:string,original:ConversationInput){
  return drafts[key]===original?{...drafts,[key]:emptyInput()}:drafts;
}

export function appendArtifact(current:ConversationInput,id:string){
  return current.artifactIds.includes(id)||current.artifactIds.length>=20
    ?current:{...current,artifactIds:[...current.artifactIds,id]};
}

// Text, completions and chip removals can race the render of an upload.
// Apply only removals from the rendered list, preserving newly uploaded IDs.
export function editDraft(current:ConversationInput,rendered:ConversationInput,next:ConversationInput){
  if(current===rendered)return next;
  return {...current,
    ...(next.text!==rendered.text?{text:next.text}:{}),
    ...(next.fileRefs!==rendered.fileRefs?{fileRefs:next.fileRefs}:{}),
    ...(next.invocations!==rendered.invocations?{invocations:next.invocations}:{}),
    ...(next.artifactIds!==rendered.artifactIds?{
      artifactIds:current.artifactIds.filter(id=>!rendered.artifactIds.includes(id)||next.artifactIds.includes(id))
    }:{})
  };
}

export function composerAccess({data,receiptReady,writeReady,operationBusy,uploading,pending}:{
  data:ConversationSnapshot|undefined;receiptReady:boolean;writeReady:boolean;
  operationBusy:boolean;uploading:boolean;pending:PendingOperation|null;
}){
  const messagePending=pending?.kind==="send"||pending?.kind==="queue";
  const editable=!!data&&receiptReady&&!data.conversation.archivedAt&&(!pending||messagePending);
  return {
    editable,
    canSubmit:editable&&writeReady&&!operationBusy&&!uploading&&!pending,
    canAttach:editable&&writeReady&&!uploading&&(!operationBusy||messagePending)
  };
}
