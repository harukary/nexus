import type {GitHubItemKind,GitHubWorkResult,WorktreeOperation} from "@nexus/client/types";

export type PendingGitHubWork={requestId:string;kind:GitHubItemKind;number:number;title:string};
export const githubWorkStorageKey=(serverId:string,deviceId:string,projectId:string)=>
  "nexus.github-work:"+JSON.stringify([serverId,deviceId,projectId]);

export function parsePendingGitHubWork(raw:string|null):PendingGitHubWork|null {
  if(!raw)return null;
  try {
    const p=JSON.parse(raw);
    if(!p||typeof p.requestId!=="string"||!/^[A-Za-z0-9_-]{20,100}$/.test(p.requestId)||
      (p.kind!=="issues"&&p.kind!=="pulls")||!Number.isSafeInteger(p.number)||p.number<1||typeof p.title!=="string")return null;
    return {requestId:p.requestId,kind:p.kind,number:p.number,title:p.title};
  }catch{return null;}
}

export function githubWorkResult(value:unknown):GitHubWorkResult|null {
  if(!value||typeof value!=="object"||!("conversationId" in value)||typeof value.conversationId!=="string"||
    !value.conversationId||!("draft" in value)||typeof value.draft!=="string")return null;
  return {conversationId:value.conversationId,draft:value.draft};
}

export function resolvedGitHubWork(receipt:WorktreeOperation|undefined,requestId:string):GitHubWorkResult|null {
  return receipt?.requestId===requestId&&receipt.status==="succeeded"?githubWorkResult(receipt.result):null;
}
