import type { NavigationConversation } from "@nexus/client/types";

type Activity = {status:string|null;approvals:number;questions:number;seq:number};
export type ActivityNotice = {threadId:string;kind:"attention"|"completed"};
export type ActivityBaseline = {rows:Map<string,Activity>;cursor?:number};

/** Initial load, reconnect and cursor rollback establish a baseline. Terminal
 * event sequences also detect turns that start and finish between polls. */
export function activityTransitions(previous:ActivityBaseline|undefined,rows:NavigationConversation[],cursor?:number){
  const next:ActivityBaseline={rows:new Map(),cursor};
  const notices:ActivityNotice[]=[];
  const before=previous?.cursor;
  const sequenced=cursor!==undefined&&before!==undefined;
  const baseline=!previous||(sequenced&&cursor<before);
  for(const row of rows){
    if(row.archivedAt||row.conversationId.startsWith("system:"))continue;
    const value={status:row.activeTurn?.status??null,approvals:row.pendingApprovalCount??0,questions:row.pendingQuestionCount??0,seq:row.latestSeq??0};
    const old=baseline?undefined:previous?.rows.get(row.conversationId);
    // Poll responses can race writes; never roll a seen sequence backward.
    if(old&&value.seq<old.seq){next.rows.set(row.conversationId,old);continue;}
    next.rows.set(row.conversationId,value);
    if(baseline)continue;
    const terminal=sequenced&&typeof row.terminalTurnSeq==="number"&&row.terminalTurnSeq>before&&row.terminalTurnSeq<=cursor;
    const failed=value.status==="failed"&&(sequenced?terminal:old?.status!=="failed");
    const attention=value.approvals>(old?.approvals??0)||value.questions>(old?.questions??0)||failed;
    if(attention){
      notices.push({threadId:row.conversationId,kind:"attention"});
    }else if(value.status==="completed"&&(sequenced?terminal:old?.status==="running")){
      notices.push({threadId:row.conversationId,kind:"completed"});
    }
  }
  return {next,notices};
}
