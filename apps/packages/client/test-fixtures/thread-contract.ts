import type {ApiErrorKind,ConversationSnapshot,ConversationSyncResponse,TimelinePage,ConversationMessage,QuestionInteraction,ForkResponse} from "../src/types";

export const submissionRejections: Array<{kind:ApiErrorKind;status?:number;code?:string;definite:boolean}> = [
  {kind:"conflict",status:409,code:"conversation_busy",definite:true},
  {kind:"validation",status:400,code:"invalid_input",definite:true},
  {kind:"unavailable",status:503,code:"backend_default_model_unverified",definite:true},
  {kind:"conflict",status:409,code:"client_request_id_conflict",definite:false},
  {kind:"conflict",status:409,code:"send_reservation_conflict",definite:false},
  {kind:"unavailable",status:503,code:"backend_unavailable_or_state_uncertain",definite:false},
  {kind:"validation",status:400,definite:false},
  {kind:"network",definite:false},
  {kind:"uncertain",definite:false},
  {kind:"tls",definite:false}
];

export const acceptedReceipt={conversationId:"thread",clientRequestId:"request",abandoned:false,status:"accepted",backend:"codex",threadId:"native",turnId:"turn",mode:"start"} as const;
export const malformedReceipts=[{}, {...acceptedReceipt,conversationId:"another-thread"},
  {...acceptedReceipt,clientRequestId:"another-request"},{...acceptedReceipt,status:"unknown"},
  {...acceptedReceipt,abandoned:undefined},{...acceptedReceipt,abandoned:"invalid"}];

function snapshot(latestSeq:number,revision:number,conversationId="thread"):ConversationSnapshot{
  return {conversation:{conversationId,executionClosedAt:null},latestSeq,
    queue:{revision,paused:false,pauseReason:null,items:[]},messages:[],turns:[],interactions:[],project:null} as unknown as ConversationSnapshot;
}
const current=snapshot(20,4);
export const snapshotMerges=[
  {name:"older cursor",current,incoming:snapshot(19,3),expected:[20,4]},
  {name:"independent queue advance",current,incoming:snapshot(19,5),expected:[20,5]},
  {name:"foreign thread",current,incoming:snapshot(21,5,"other"),expected:[20,4]},
  {name:"new snapshot with stale queue",current,incoming:snapshot(21,3),expected:[21,4]},
  {name:"new cursor",current,incoming:snapshot(21,5),expected:[21,5]}
];
export const staleDelta:Extract<ConversationSyncResponse,{resetRequired:false}> = {
  ...snapshot(21,5,"other"),cursor:21,latestSeq:21,resetRequired:false,hasMore:false
};
export const forkMessage={conversationId:"thread",inContext:true,committedSeq:12,phase:"final",messageId:1,revision:3} as ConversationMessage;
export const question={kind:"question",id:"question",status:"open",current:true,actionable:true,revision:4,
  prompts:[],answers:[],backend:"codex"} satisfies QuestionInteraction;
export const interactionSnapshot={...current,interactions:[question]};
export const forkReceipt={
  conversation:{...current.conversation,conversationId:"child",parentConversationId:"thread"},copiedMessageCount:1,replayed:false,
  sendStatus:"uncertain",sendInput:{text:"original edit",fileRefs:[],artifactIds:["attachment"]}
} as ForkResponse;
export function timelinePage(start:number,count:number):TimelinePage{
  return {blocks:Array.from({length:count},(_,i)=>({id:start+i,lastId:start+i,backend:null,running:false,parts:[]})),
    latestSeq:100,hasMoreOlder:false,hasMoreNewer:false};
}
