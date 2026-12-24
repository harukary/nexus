import { describe, expect, it } from "vitest";
import { hookPublishFeedback, hookPublishLabel, hookRetryTargets, hookSummaryLabel, hookRegistrationLabel, hookRegistrationGuidance } from "@nexus/client/hookPresentation";
import type { ContextHook, HookBackendState, HookCatalog } from "@nexus/client/types";

type Summary = Parameters<typeof hookSummaryLabel>[0];
const hook=(approval: ContextHook["approval"],...backends: HookBackendState[]): Summary=>({problem:null,approval,backends});
const backend=(backend:HookBackendState["backend"],state:HookBackendState["state"],enabled:boolean):HookBackendState=>({
  backend,state,enabled,detail:"",runtime:"unverified",trust:"unverified",
});

describe("Context Hook summary",()=>{
  it("distinguishes a disabled registration awaiting removal from a fully reconciled one",()=>{
    const pending=hook("approved",backend("codex","out_of_sync",false));
    expect(hookSummaryLabel(pending)).toBe("Disabled · registration removal pending");
    expect(hookSummaryLabel(pending,"ja")).toBe("無効・登録の削除待ち");
    expect(hookSummaryLabel(hook("approved",backend("codex","disabled",false)))).toBe("Disabled");
  });

  it("retains revocation or source-change status even with old registrations",()=>{
    const old=backend("codex","out_of_sync",false);
    expect(hookSummaryLabel(hook("unapproved",old))).toBe("Not approved · registration removal pending");
    expect(hookSummaryLabel(hook("source_changed",old),"ja")).toBe("ソース変更あり・登録の削除待ち");
    expect(hookSummaryLabel(hook("unapproved"))).toBe("Not approved");
  });

  it("does not hide removal on another backend or infer execution from a publication",()=>{
    const published=backend("codex","published",true);
    expect(hookSummaryLabel(hook("approved",published,backend("claude","out_of_sync",false)))).toBe(
      "Registered · execution unverified · registration removal pending",
    );
    expect(hookSummaryLabel(hook("approved",published))).toBe("Registered · execution unverified");
  });

  it("separates registration, native trust and session application",()=>{
    const codex={...backend("codex","published",true),trust:"native_required" as const};
    const claude=backend("claude","published",true);
    expect(hookRegistrationLabel()).toBe("Registered · execution unverified");
    expect(hookRegistrationLabel("ja")).toBe("登録済み・実行未確認");
    expect(hookRegistrationGuidance(codex)).toBe("Native trust is unverified. Check Codex /hooks.");
    expect(hookRegistrationGuidance(codex,"ja")).toBe("ネイティブの信頼状態は未確認です。Codexの /hooks で確認できます。");
    expect(hookRegistrationGuidance(claude)).toBe("Check the change in a new Claude Code session.");
    expect(hookRegistrationGuidance(claude,"ja")).toContain("新しいClaude Codeセッション");
    expect(hookRegistrationGuidance(backend("opencode","published",true))).toBeNull();
    expect(hookRegistrationGuidance({...codex,state:"out_of_sync"})).toBeNull();
    expect(hookRegistrationGuidance({...claude,state:"conflict"})).toBeNull();
  });

  it("does not report removal for an enabled unpublished backend or a conflict",()=>{
    expect(hookSummaryLabel(hook("approved",backend("codex","out_of_sync",true)))).toBe("Publish required");
    expect(hookSummaryLabel(hook("approved",backend("codex","conflict",true)))).toBe("Configuration conflict");
    expect(hookSummaryLabel({...hook("approved"),problem:"invalid_package"})).toBe("Invalid package");
  });
});

describe("Hook publication feedback",()=>{
  const before:HookCatalog={canManage:true,revision:"r1",items:[],access:{status:"granted",requestId:"lease1",expiresAt:"later"}};
  const ok={ok:true,detail:""},failed={ok:false,detail:""};
  const result={current:before,outcomes:{codex:ok,claude:failed},supportsTargetedPublish:true};

  it("offers only the failed projection on a capable host within the same authorization and lease",()=>{
    const {retry,error}=hookPublishFeedback(before,result);
    expect(error).toContain("Claude");
    expect(hookRetryTargets(retry??null,before)).toEqual(["claude"]);
    expect(hookRetryTargets(retry??null,{...before,canManage:false})).toBeNull();
    expect(hookRetryTargets(retry??null,{...before,revision:"r2"})).toBeNull();
    const next={...before,access:{status:"granted" as const,requestId:"lease2",expiresAt:"later"}};
    expect(hookRetryTargets(retry??null,next)).toBeNull();
    expect(hookPublishFeedback(before,{...result,current:next}).retry).toBeNull();
    expect(hookPublishFeedback(before,{...result,supportsTargetedPublish:undefined}).retry).toBeNull();
    expect(hookPublishFeedback(before,{...result,outcomes:{future:failed}}).retry).toBeNull();
  });

  it("shrinks the retry set as backends recover, without adding other backends",()=>{
    const first=hookPublishFeedback(before,{...result,outcomes:{codex:ok,claude:failed,opencode:failed}});
    expect(first.retry?.backends).toEqual(["claude","opencode"]);
    const second=hookPublishFeedback(before,{...result,outcomes:{claude:ok,opencode:failed}},first.retry?.backends);
    expect(second.retry?.backends).toEqual(["opencode"]);
    expect(hookPublishFeedback(before,{...result,outcomes:{codex:failed}},second.retry?.backends).retry).toBeNull();
  });

  it("rejects missing or broader retry receipts and never implies execution",()=>{
    const invalid:Array<Record<string,typeof ok>>=[{},{codex:ok},{claude:ok,codex:ok}];
    for(const outcomes of invalid)
      expect(hookPublishFeedback(before,{...result,outcomes},["claude"]).error).toBeTruthy();
    const response={...result,outcomes:{claude:ok}};
    expect(hookPublishFeedback(before,response,["claude"]).notice).toContain("Execution unverified");
    expect(hookPublishFeedback(before,{...result,outcomes:{}}).error).toContain("No eligible backend");
    const item:ContextHook={id:"sibling",origin:"user",name:"other",digest:"d",problem:null,definition:null,approval:"source_changed",
      approvedBackends:["codex"],backends:[backend("codex","out_of_sync",true)],publication:"unverified",activationAvailable:true};
    const changed={...response,current:{...before,items:[item]}};
    expect(hookPublishFeedback(before,changed,["claude"]).notice).toContain("Review before reapproving");
    expect(hookPublishFeedback(before,changed,["claude"],"ja").notice).toContain("ソース変更が1件");
    expect(hookPublishFeedback(before,{...response,current:{...before,items:[{...item,approval:"approved"}]}}).notice).toContain("still need attention");
  });

  it("names the whole scope, not just the open package",()=>{
    expect(hookPublishLabel("shared",null)).toBe("Publish all Home hooks");
    expect(hookPublishLabel("repository",["claude"])).toBe("Retry Claude only · all hooks in this checkout");
    expect(hookPublishLabel("shared",["claude"],"ja")).toBe("Claudeだけ再試行（Homeの全Hook）");
  });
});
