import {describe,expect,it} from "vitest";
import type {CloudBillingStatus} from "@nexus/client/cloudNotifications";
import {activeAccessKind,subscriptionMode} from "../src/features/notifications/subscriptionPresentation";

const data:CloudBillingStatus={configured:true,active:false,checkedAt:null,expiresAt:null,store:null,autoRenews:null,pending:false};
const base={data,accountActive:false,awaitingVerification:false,statusError:false,storeReady:true};

describe("Connect purchase presentation",()=>{
  it("offers a purchase only after a configured inactive status and store/legal readiness",()=>{
    expect(subscriptionMode(base)).toBe("offer");
    expect(subscriptionMode({...base,data:undefined})).toBe("loading");
    expect(subscriptionMode({...base,storeReady:false})).toBe("unavailable");
    expect(subscriptionMode({...base,data:{...data,configured:false}})).toBe("unavailable");
    expect(subscriptionMode({...base,statusError:true})).toBe("unavailable");
  });
  it("does not advertise to an active account",()=>{
    expect(subscriptionMode({...base,data:{...data,active:true},accountActive:true})).toBe("active");
  });
  it("distinguishes verified promotional access from native subscriptions",()=>{
    const grant={...data,active:true,checkedAt:1000,expiresAt:3000,store:null,autoRenews:false};
    expect(activeAccessKind(grant,true,2000)).toBe("promotional");
    expect(activeAccessKind({...grant,store:"app_store"},true,2000)).toBe("subscription");
    expect(activeAccessKind({...grant,store:"play_store",autoRenews:true},true,2000)).toBe("subscription");
    expect(subscriptionMode({...base,data:grant,accountActive:true})).toBe("active");
  });
  it("does not infer a promotional grant from missing or inconsistent status",()=>{
    const grant={...data,active:true,checkedAt:1000,expiresAt:3000,store:null,autoRenews:false};
    expect(activeAccessKind(undefined,true,2000)).toBe("unknown");
    expect(activeAccessKind(grant,false,2000)).toBe("unknown");
    expect(activeAccessKind({...grant,active:false},true,2000)).toBe("unknown");
    expect(activeAccessKind({...grant,checkedAt:null},true,2000)).toBe("unknown");
    expect(activeAccessKind({...grant,autoRenews:null},true,2000)).toBe("unknown");
    expect(activeAccessKind({...grant,expiresAt:null},true,2000)).toBe("unknown");
    expect(activeAccessKind(grant,true,3000)).toBe("unknown");
  });
  it("requires reconciliation after uncertain purchases or inconsistent entitlement results",()=>{
    expect(subscriptionMode({...base,awaitingVerification:true})).toBe("checking");
    expect(subscriptionMode({...base,data:{...data,pending:true}})).toBe("checking");
    expect(subscriptionMode({...base,data:{...data,active:true}})).toBe("checking");
    expect(subscriptionMode({...base,accountActive:true})).toBe("checking");
  });
});
