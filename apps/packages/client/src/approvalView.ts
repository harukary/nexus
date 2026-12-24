import type {ApprovalAction,ApprovalCapabilities,ApprovalInteraction} from "./types";

export type ApprovalAnswer={kind:"approval";decision:"accept"|"decline";action?:ApprovalAction;message?:string};
type Text=(ja:string,en:string)=>string;

export const approvalCapabilities=(item:ApprovalInteraction):ApprovalCapabilities=>
  item.capabilities??{actions:["accept","decline"],declineEffect:"unknown",message:false};

export function approvalAnswer(action:ApprovalAction,message?:string):ApprovalAnswer{
  return {kind:"approval",decision:action==="accept"||action==="accept_always"?"accept":"decline",
    ...(action==="accept_always"||action==="interrupt"?{action}:{}),...(message?{message}:{})};
}

/** Requests the provider declines together are shown as one card. */
export function groupApprovals(items:readonly ApprovalInteraction[]):ApprovalInteraction[][]{
  const groups=new Map<string,ApprovalInteraction[]>();
  for(const item of items){
    const shared=item.status==="pending"?item.capabilities?.group:undefined;
    const key=shared?`group:${shared}`:`id:${item.id}`;
    const members=groups.get(key);
    if(members)members.push(item);else groups.set(key,[item]);
  }
  return [...groups.values()];
}

export function approvalTitle(item:ApprovalInteraction,count:number,text:Text):string{
  const title=item.method==="command"?text("コマンドの実行","Run a command")
    :item.method==="file_change"?text("ファイルの変更","Change files")
    :item.reason==="external_directory"?text("外部フォルダへのアクセス","Access outside the project")
    :text("権限の確認","Permission needed");
  return count>1?`${title}${text(`（${count}件）`,` (${count})`)}`:title;
}

/** Button labels state what happens to the turn. */
export function declineLabel(capabilities:ApprovalCapabilities,count:number,text:Text):string{
  const label=capabilities.declineEffect==="interrupt"?text("拒否して中断","Deny and stop")
    :capabilities.declineEffect==="continue"?text("拒否して続行","Deny and continue")
    :text("拒否","Deny");
  return count>1?`${label}${text(`（${count}件）`,` (${count})`)}`:label;
}

export function rememberNotice(capabilities:ApprovalCapabilities,text:Text):string{
  const scope=capabilities.remember?.scope==="project"?text("このプロジェクトで今後も（保存されます）","From now on in this project (saved)")
    :capabilities.remember?.scope==="local"?text("このプロジェクトのローカル設定に保存","Saved to this project's local settings")
    :text("このセッション中","For this session");
  return [scope,...(capabilities.remember?.targets??[])].join("\n");
}
