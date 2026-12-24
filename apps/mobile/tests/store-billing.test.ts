import {beforeEach,describe,it,expect,vi} from "vitest";
import {CloudNotificationsClient} from "@nexus/client/cloudNotifications";

const sdk=vi.hoisted(()=>{
  const state={accountId:"",configured:false};
  return {state,
    isConfigured:vi.fn(async()=>state.configured),
    configure:vi.fn((input:{appUserID:string;apiKey:string})=>{state.configured=true;state.accountId=input.appUserID;}),
    setLogLevel:vi.fn(async()=>undefined),
    getAppUserID:vi.fn(async()=>state.accountId),
    logIn:vi.fn(async(id:string)=>{state.accountId=id;}),
    getOfferings:vi.fn(),
    invalidateCustomerInfoCache:vi.fn(async()=>undefined),
    getCustomerInfo:vi.fn(),
    purchasePackage:vi.fn(),
    restorePurchases:vi.fn(),
    PURCHASES_ERROR_CODE:{PURCHASE_CANCELLED_ERROR:"1"}
  };
});
const embedded=vi.hoisted(()=>({ios:{key:"",productId:""},termsUrl:"",privacyUrl:""}));
vi.mock("expo-constants",()=>({default:{expoConfig:{extra:{nexusConnect:{billing:embedded}}}}}));
vi.mock("react-native",()=>({Platform:{OS:"ios"}}));
vi.mock("react-native-purchases",()=>({default:sdk,LOG_LEVEL:{ERROR:"ERROR"}}));
const origin="https://cloud.example.test",token="header.payload.signature",account="account-a";
const installation="10000000-0000-4000-8000-000000000001";
const offer={productId:"nexus_annual_fixture",price:"$9.99"};
const annual={product:{identifier:offer.productId,subscriptionPeriod:"P1Y",priceString:offer.price}};
const inactive={configured:true,active:false,checkedAt:null,expiresAt:null,store:null,autoRenews:null,pending:false};
function client(accountId=account,plusActive=false,configured=true){
  const fetcher=vi.fn(async(url:string)=>{
    if(url===origin+"/v1/me")return Response.json({accountId,plusActive,plusExpiresAt:plusActive?Date.now()+60_000:null});
    if(url===origin+"/v1/billing/status")return Response.json({...inactive,configured});
    throw new Error("Unexpected request");
  });
  return {api:new CloudNotificationsClient(origin,async()=>token,installation,fetcher),fetcher};
}
beforeEach(()=>{
  vi.resetModules();vi.clearAllMocks();
  embedded.ios={key:"appl_fixture",productId:offer.productId};
  embedded.termsUrl="https://example.test/terms";
  embedded.privacyUrl="https://example.test/privacy";
  sdk.state.accountId="";sdk.state.configured=false;
  sdk.getOfferings.mockReset().mockResolvedValue({current:{annual}});
  sdk.getCustomerInfo.mockReset().mockResolvedValue({entitlements:{active:{}}});
  sdk.purchasePackage.mockReset().mockResolvedValue({customerInfo:{entitlements:{active:{nexus_plus:{}}}}});
  sdk.restorePurchases.mockReset().mockResolvedValue({});
});

describe("optional native store billing",()=>{
  it("requires a verified account and enabled billing before touching the native SDK",async()=>{
    const billing=await import("../src/features/notifications/storeBilling");
    await expect(billing.loadAnnualOffer(client("other").api,account)).rejects.toMatchObject({code:"account_changed"});
    await expect(billing.loadAnnualOffer(client(account,false,false).api,account)).rejects.toMatchObject({code:"not_configured"});
    expect(sdk.configure).not.toHaveBeenCalled();
    expect(sdk.getOfferings).not.toHaveBeenCalled();
  });
  it("displays exactly the configured annual store product and rejects an unexpected period or SKU",async()=>{
    const billing=await import("../src/features/notifications/storeBilling");
    const {api}=client();
    expect(await billing.loadAnnualOffer(api,account)).toEqual(offer);
    expect(sdk.configure).toHaveBeenCalledExactlyOnceWith({apiKey:"appl_fixture",appUserID:account});
    sdk.getOfferings.mockResolvedValueOnce({current:{annual:{product:{...annual.product,subscriptionPeriod:"P1M"}}}});
    await expect(billing.loadAnnualOffer(api,account)).rejects.toMatchObject({code:"offer_unavailable"});
    sdk.getOfferings.mockResolvedValueOnce({current:{annual:{product:{...annual.product,identifier:"wrong-product"}}}});
    await expect(billing.loadAnnualOffer(api,account)).rejects.toMatchObject({code:"offer_unavailable"});
  });
  it("does not duplicate an active cloud or store subscription and rejects a changed price",async()=>{
    const billing=await import("../src/features/notifications/storeBilling");
    expect(await billing.purchaseAnnual(client(account,true).api,account,offer)).toBe("existing");
    sdk.getCustomerInfo.mockResolvedValueOnce({entitlements:{active:{nexus_plus:{}}}});
    expect(await billing.purchaseAnnual(client().api,account,offer)).toBe("existing");
    sdk.getOfferings.mockResolvedValueOnce({current:{annual:{product:{...annual.product,priceString:"$10.99"}}}});
    await expect(billing.purchaseAnnual(client().api,account,offer)).rejects.toMatchObject({code:"offer_changed"});
    expect(sdk.purchasePackage).not.toHaveBeenCalled();
  });
  it("runs explicit native purchase once, distinguishes cancellation and never retries an uncertain purchase",async()=>{
    const billing=await import("../src/features/notifications/storeBilling");
    const {api,fetcher}=client();
    expect(await billing.purchaseAnnual(api,account,offer)).toBe("purchased");
    expect(sdk.purchasePackage).toHaveBeenCalledExactlyOnceWith(annual);
    expect(fetcher.mock.calls.some(([url])=>url.endsWith("/v1/billing/refresh"))).toBe(false);
    sdk.purchasePackage.mockRejectedValueOnce({userCancelled:true});
    await expect(billing.purchaseAnnual(api,account,offer)).rejects.toMatchObject({code:"cancelled"});
    sdk.purchasePackage.mockRejectedValueOnce(new Error("connection interrupted"));
    await expect(billing.purchaseAnnual(api,account,offer)).rejects.toMatchObject({code:"purchase_unconfirmed"});
    expect(sdk.purchasePackage).toHaveBeenCalledTimes(3);
  });
  it("serializes identity switches and restores to the exact verified account",async()=>{
    const billing=await import("../src/features/notifications/storeBilling");
    await Promise.all([billing.loadAnnualOffer(client().api,account),billing.restoreAnnual(client("account-b").api,"account-b")]);
    expect(sdk.configure).toHaveBeenCalledTimes(1);
    expect(sdk.logIn).toHaveBeenCalledExactlyOnceWith("account-b");
    expect(sdk.state.accountId).toBe("account-b");
    expect(sdk.restorePurchases).toHaveBeenCalledTimes(1);
  });
  it("does not start a restore if the final cloud check returns a different account",async()=>{
    const billing=await import("../src/features/notifications/storeBilling");
    const {api,fetcher}=client();
    const identities=[account,"account-b"];
    fetcher.mockImplementation(async url=>{
      if(url===origin+"/v1/me"){
        const accountId=identities.shift();
        if(!accountId)throw new Error("Unexpected identity request");
        return Response.json({accountId,plusActive:false,plusExpiresAt:null});
      }
      if(url===origin+"/v1/billing/status")return Response.json(inactive);
      throw new Error("Unexpected request");
    });

    await expect(billing.restoreAnnual(api,account)).rejects.toMatchObject({code:"account_changed"});
    expect(fetcher.mock.calls.map(([url])=>url)).toEqual([
      origin+"/v1/me",origin+"/v1/billing/status",origin+"/v1/me"
    ]);
    expect(sdk.configure).toHaveBeenCalledExactlyOnceWith({apiKey:"appl_fixture",appUserID:account});
    expect(sdk.restorePurchases).not.toHaveBeenCalled();
    expect(sdk.purchasePackage).not.toHaveBeenCalled();
  });
  it("never initiates a purchase until legal URLs are configured",async()=>{
    embedded.termsUrl="";
    const billing=await import("../src/features/notifications/storeBilling");
    await expect(billing.purchaseAnnual(client().api,account,offer)).rejects.toMatchObject({code:"not_configured"});
    expect(sdk.purchasePackage).not.toHaveBeenCalled();
  });
});
