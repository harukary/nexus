import type {CloudBillingStatus} from "@nexus/client/cloudNotifications";

type SubscriptionPresentation = {
  data: CloudBillingStatus | undefined;
  accountActive: boolean;
  awaitingVerification: boolean;
  statusError: boolean;
  storeReady: boolean;
};

/** Identify only server-verified access. A missing store alone is not a grant. */
export function activeAccessKind(data:CloudBillingStatus|undefined,accountActive:boolean,now=Date.now()){
  if(!accountActive||!data?.active||data.checkedAt===null)return "unknown";
  if(data.store==="app_store"||data.store==="play_store")return "subscription";
  if(data.store===null&&data.autoRenews===false&&data.expiresAt!==null&&data.expiresAt>now)return "promotional";
  return "unknown";
}

/** Never show a purchase action while the store operation or the two
 * server-owned entitlement views disagree. An error is not an inactive plan. */
export function subscriptionMode({data,accountActive,awaitingVerification,statusError,storeReady}:SubscriptionPresentation){
  if(data&&data.active!==accountActive)return "checking";
  if(accountActive)return "active";
  if(awaitingVerification||data?.pending)return "checking";
  if(statusError)return "unavailable";
  if(!data)return "loading";
  return data.configured&&storeReady?"offer":"unavailable";
}
