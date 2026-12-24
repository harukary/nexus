import { BACKEND_DISPLAY_ORDER, BACKEND_LABELS, type BackendKind, type ContextHook, type HookBackendState, type ContextLocation, type HookCatalog, type HookPublishResult } from "./types";

export function hookSummaryLabel(item: Pick<ContextHook,"problem"|"approval"|"backends">, locale: "en"|"ja" = "en"): string {
  const ja=locale==="ja";
  if(item.problem)return ja?"定義エラー":"Invalid package";

  // The desired state may already be disabled or unapproved even while a
  // previously published registration still needs to be removed.
  const removalPending=item.backends.some(row=>!row.enabled&&row.state==="out_of_sync");
  const removal=removalPending?(ja?"・登録の削除待ち":" · registration removal pending"):"";
  if(item.approval==="source_changed")return (ja?"ソース変更あり":"Source changed")+removal;
  if(item.approval==="unapproved")return (ja?"未承認":"Not approved")+removal;

  const enabled=item.backends.filter(row=>row.enabled);
  if(!enabled.length)return (ja?"無効":"Disabled")+removal;
  if(enabled.some(row=>row.state==="conflict"))return (ja?"設定の競合":"Configuration conflict")+removal;
  if(enabled.some(row=>row.state!=="published"))return (ja?"Publishが必要":"Publish required")+removal;
  return hookRegistrationLabel(locale)+removal;
}

export function hookRegistrationLabel(locale:"en"|"ja"="en"):string {
  return locale==="ja"?"登録済み・実行未確認":"Registered · execution unverified";
}

export function hookRegistrationGuidance(row:Pick<HookBackendState,"backend"|"state"|"trust">,locale:"en"|"ja"="en"):string|null {
  if(row.state!=="published")return null;
  const ja=locale==="ja";
  // native_required describes a backend prerequisite, not its current trust.
  if(row.trust==="native_required")return ja?"ネイティブの信頼状態は未確認です。Codexの /hooks で確認できます。":"Native trust is unverified. Check Codex /hooks.";
  if(row.backend==="claude")return ja?"変更後は、新しいClaude Codeセッションで適用を確認してください。":"Check the change in a new Claude Code session.";
  return null;
}

// Retry state is local to a host/device/scope-keyed pane. Never widen a
// missing or stale selection into a default (all backends) publication.
export type HookRetry={revision:string;grant:string|null;backends:BackendKind[]};
const grantId=(catalog:HookCatalog)=>catalog.access?.status==="granted"?catalog.access.requestId:null;

export function hookRetryTargets(retry:HookRetry|null,current:HookCatalog|undefined):BackendKind[]|null {
  return retry?.backends.length&&current?.canManage&&retry.revision===current.revision&&retry.grant===grantId(current)
    ?retry.backends:null;
}

export function hookPublishLabel(scope:ContextLocation["kind"],targets:BackendKind[]|null,locale:"en"|"ja"="en"):string {
  const ja=locale==="ja";
  const group=scope==="shared"?(ja?"Homeの全Hook":"all Home hooks"):(ja?"この作業ツリーの全Hook":"all hooks in this checkout");
  if(!targets)return ja?group+"を反映":"Publish "+group;
  const names=targets.map(b=>BACKEND_LABELS[b].short).join(ja?"・":", ");
  return ja?names+"だけ再試行（"+group+"）":"Retry "+names+" only · "+group;
}

export function hookPublishFeedback(before:HookCatalog,result:HookPublishResult,targets?:BackendKind[],locale:"en"|"ja"="en"){
  const ja=locale==="ja";
  const {outcomes,current}=result;
  const keys=Object.keys(outcomes);
  if(!before.revision||!current.canManage||current.revision!==before.revision||grantId(current)!==grantId(before))
    return {retry:null,error:ja?"管理権限または承認が変わりました。状態を確認してください。":"Access or authorization changed. Review the current status."};
  if(targets&&(keys.length!==targets.length||targets.some(b=>!Object.hasOwn(outcomes,b))))
    return {retry:null,error:ja?"再試行の対象を確認できません。":"Retry targets could not be confirmed."};
  if(!keys.length)return {retry:null,error:ja?"反映対象のBackendがありません。":"No eligible backend to publish."};
  const failed=keys.filter(key=>outcomes[key]?.ok!==true);
  if(failed.length){
    const backends=BACKEND_DISPLAY_ORDER.filter(key=>failed.includes(key));
    const retry=result.supportsTargetedPublish===true&&backends.length===failed.length
      ?{revision:before.revision,grant:grantId(before),backends}:null;
    const names=failed.map(key=>BACKEND_DISPLAY_ORDER.includes(key as BackendKind)?BACKEND_LABELS[key as BackendKind].short:key);
    return {retry,error:(ja?"Publish未確認: ":"Publication not confirmed: ")+names.join(", ")};
  }
  const changed=current.items.filter(item=>item.approval==="source_changed").length;
  if(changed)return {retry:null,notice:ja?"ソース変更が"+changed+"件あります。再承認前に内容を確認してください。":"Changed Hook sources: "+changed+". Review before reapproving."};
  if(current.items.some(item=>item.problem||item.backends.some(row=>row.state==="out_of_sync"||row.state==="conflict"||row.enabled&&row.state==="unsupported")))
    return {retry:null,notice:ja?"未反映または確認が必要なHookが残っています。":"Some hooks still need attention. Review the list."};
  return {retry:null,notice:ja?"Backend設定を確認しました。実行は未確認です。必要に応じて新しいセッションで確認してください。":"Backend configuration checked. Execution unverified; check in a new session if needed."};
}
