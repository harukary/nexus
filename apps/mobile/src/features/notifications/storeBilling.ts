import {Platform} from "react-native";
import Constants from "expo-constants";
import type {PurchasesPackage} from "react-native-purchases";
import type {CloudNotificationsClient} from "@nexus/client/cloudNotifications";

const billing=Constants.expoConfig?.extra?.nexusConnect?.billing;
const product=Platform.OS==="ios"?billing?.ios:Platform.OS==="android"?billing?.android:undefined;
const apiKey=product?.key as string|undefined;
const productId=product?.productId as string|undefined;
const entitlement="nexus_plus";
export const nativeBillingConfigured=Boolean(productId&&apiKey&&
  (Platform.OS==="ios"&&apiKey.startsWith("appl_")||Platform.OS==="android"&&apiKey.startsWith("goog_")));
function legalUrl(value:string|undefined):string|null{
  try{const url=new URL(value??"");return url.protocol==="https:"&&!url.username&&!url.password?url.href:null;}catch{return null;}
}
export const billingTermsUrl=legalUrl(billing?.termsUrl);
export const billingPrivacyUrl=legalUrl(billing?.privacyUrl);

export type AnnualOffer={productId:string;price:string};
export class BillingStoreError extends Error {
  constructor(readonly code:"not_configured"|"account_changed"|"offer_unavailable"|"offer_changed"|"cancelled"|"purchase_unconfirmed"){super(code);}
}
type SDK=typeof import("react-native-purchases").default;
let operations:Promise<unknown>=Promise.resolve();

/** All native store operations run against the same verified cloud identity.
 * Do not create anonymous RevenueCat customers; after logout no UI calls the
 * SDK, and a different verified account is explicitly selected before use. */
function withAccount<T>(client:CloudNotificationsClient,accountId:string,run:(sdk:SDK,active:boolean)=>Promise<T>):Promise<T>{
  const operation=operations.then(async()=>{
    if(!nativeBillingConfigured||!apiKey)throw new BillingStoreError("not_configured");
    const me=await client.getMe();
    if(me.accountId!==accountId)throw new BillingStoreError("account_changed");
    if(!(await client.getBillingStatus()).configured)throw new BillingStoreError("not_configured");
    const {default:Purchases,LOG_LEVEL}=await import("react-native-purchases");
    const configured=await Purchases.isConfigured();
    client.assertActive();
    if(!configured){
      Purchases.configure({apiKey,appUserID:accountId});
      await Purchases.setLogLevel(LOG_LEVEL.ERROR);
    }else if(await Purchases.getAppUserID()!==accountId){
      client.assertActive();
      await Purchases.logIn(accountId);
    }
    if(await Purchases.getAppUserID()!==accountId)throw new BillingStoreError("account_changed");
    client.assertActive();
    return run(Purchases,me.plusActive);
  });
  operations=operation.catch(()=>undefined);
  return operation;
}
async function annualPackage(sdk:SDK):Promise<PurchasesPackage>{
  const annual=(await sdk.getOfferings()).current?.annual;
  if(!annual||annual.product.identifier!==productId||annual.product.subscriptionPeriod!=="P1Y"||
    !annual.product.priceString)throw new BillingStoreError("offer_unavailable");
  return annual;
}
export function loadAnnualOffer(client:CloudNotificationsClient,accountId:string):Promise<AnnualOffer>{
  return withAccount(client,accountId,async sdk=>{
    const annual=await annualPackage(sdk);
    return {productId:annual.product.identifier,price:annual.product.priceString};
  });
}
export function purchaseAnnual(client:CloudNotificationsClient,accountId:string,displayed:AnnualOffer):Promise<"purchased"|"existing">{
  return withAccount(client,accountId,async(sdk,active)=>{
    if(!billingTermsUrl||!billingPrivacyUrl)throw new BillingStoreError("not_configured");
    // Avoid charging twice when a subscription exists on another platform or
    // its previous purchase has not yet been reconciled by our service.
    if(active)return "existing";
    await sdk.invalidateCustomerInfoCache();
    if((await sdk.getCustomerInfo()).entitlements.active[entitlement])return "existing";
    const annual=await annualPackage(sdk);
    if(annual.product.identifier!==displayed.productId||annual.product.priceString!==displayed.price)
      throw new BillingStoreError("offer_changed");
    const confirmed=await client.getMe();
    if(confirmed.accountId!==accountId)throw new BillingStoreError("account_changed");
    if(confirmed.plusActive)return "existing";
    client.assertActive();
    try{await sdk.purchasePackage(annual);}
    catch(error){
      if(error&&typeof error==="object"&&(("userCancelled" in error&&error.userCancelled===true)||
        ("code" in error&&error.code===sdk.PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR)))
        throw new BillingStoreError("cancelled");
      // The native operation may have been accepted; do not auto-repurchase.
      throw new BillingStoreError("purchase_unconfirmed");
    }
    return "purchased";
  });
}
export function restoreAnnual(client:CloudNotificationsClient,accountId:string):Promise<void>{
  return withAccount(client,accountId,async sdk=>{
    if((await client.getMe()).accountId!==accountId)throw new BillingStoreError("account_changed");
    client.assertActive();
    await sdk.restorePurchases();
  });
}
