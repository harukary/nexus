import type {ConversationTurn} from "@nexus/client/types";
import type {BotSummary} from "@nexus/client/bots";

// Timeline snapshots omit messages. Ignore streaming and conversation metadata.
export function replyBoundary(turns:readonly Pick<ConversationTurn,"status"|"updatedAt">[]){
  let boundary=0;
  for(const turn of turns){
    if(turn.status==="running"||turn.status==="unknown")continue;
    const at=Date.parse(turn.updatedAt.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, "$1T$2Z"));
    if(Number.isFinite(at))boundary=Math.max(boundary,at);
  }
  return boundary;
}

export function clearBotUnread(list:{bots:BotSummary[]}|undefined,target:BotSummary){
  if(!list?.bots.includes(target)||(!target.unreadCount&&!target.unreadFrom))return undefined;
  return {...list,bots:list.bots.map(bot=>bot===target?{...bot,unreadCount:0,unreadFrom:null}:bot)};
}

// One queue per visit. Presence on return takes priority over passive updates.
export function seenQueue(send:(passive:boolean)=>Promise<void>){
  let sent=-1,latest=0,busy=false,active=false;
  return async (boundary:number,returned=false)=>{
    latest=Math.max(latest,boundary);
    active ||= returned;
    if(busy)return;
    busy=true;
    while(active||latest>sent){
      const passive=sent>=0&&!active;
      active=false;
      sent=latest;
      try{await send(passive);}
      catch{
        // Older Hosts can reject /seen. Retry only on a new event.
        if(!active&&latest===sent)break;
      }
    }
    busy=false;
  };
}
