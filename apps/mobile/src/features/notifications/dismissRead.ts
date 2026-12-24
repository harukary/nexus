import * as Notifications from "expo-notifications";
import {parsePresentedPush,type CloudNotificationsClient} from "@nexus/client/cloudNotifications";
import {nativePushConfigured} from "./managedPush";
import {pickNotificationIdsToDismiss} from "./pushNavigation";

/** Clears OS notifications that no longer need attention. Failures are ignored:
 * the next foreground, push or read tries again. */
export async function dismissReadNotifications(client:CloudNotificationsClient,accountId:string,openedNotificationId?:number):Promise<void>{
  if(!nativePushConfigured)return;
  try{
    const entries=(await Notifications.getPresentedNotificationsAsync()).flatMap(n=>{
      const notificationId=parsePresentedPush(n.request,accountId);
      return notificationId===null?[]:[{identifier:n.request.identifier,notificationId}];
    });
    if(!entries.length)return;
    const ids=[...new Set(entries.map(entry=>entry.notificationId))].sort((a,b)=>b-a).slice(0,100);
    // The opened notification is dismissed even when states cannot be read.
    const states=await client.getNotificationStates(ids).catch(()=>[]);
    await Promise.all(pickNotificationIdsToDismiss(entries,states,openedNotificationId)
      .map(identifier=>Notifications.dismissNotificationAsync(identifier).catch(()=>undefined)));
  }catch{/* Notification centre access is best effort. */}
}
