import {Platform} from "react-native";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import {CloudNotificationsError,type CloudNotificationsClient} from "@nexus/client/cloudNotifications";

const projectId=Constants.expoConfig?.extra?.nexusConnect?.pushProjectId;
export const nativePushConfigured=(Platform.OS==="ios"||Platform.OS==="android")&&
  typeof projectId==="string"&&/^[a-f0-9-]{36}$/i.test(projectId);
const queues=new WeakMap<CloudNotificationsClient,Promise<unknown>>();
function serial<T>(client:CloudNotificationsClient,operation:()=>Promise<T>):Promise<T>{
  const next=(queues.get(client)??Promise.resolve()).then(operation);
  queues.set(client,next.catch(()=>undefined));
  return next;
}
// The list the cloud already holds for this session, to skip repeat requests.
const reported=new WeakMap<CloudNotificationsClient,string>();
async function sendHosts(client:CloudNotificationsClient,serverIds:string[]){
  const list=[...serverIds].sort(),key=list.join("\n");
  if(reported.get(client)===key)return;
  try{await client.setPushHosts(list);}
  catch(error){
    // Push is not enabled on this device, or the service predates the filter.
    if(error instanceof CloudNotificationsError&&error.status===404)return;
    throw error;
  }
  reported.set(client,key);
}
export function reportPairedHosts(client:CloudNotificationsClient,serverIds:string[]){
  return serial(client,async()=>{if(nativePushConfigured)await sendHosts(client,serverIds);});
}
function granted(value:Notifications.NotificationPermissionsStatus){
  return value.granted||value.ios?.status===Notifications.IosAuthorizationStatus.PROVISIONAL;
}
async function token(locale:"ja"|"en",prompt:boolean,devicePushToken?:Notifications.DevicePushToken){
  if(!nativePushConfigured)throw new Error("push_not_configured");
  if(Platform.OS==="android")await Notifications.setNotificationChannelAsync("nexus-notifications",{
    name:locale==="ja"?"Nexusの通知":"Nexus notifications",importance:Notifications.AndroidImportance.DEFAULT
  });
  let permission=await Notifications.getPermissionsAsync();
  if(prompt&&!granted(permission))permission=await Notifications.requestPermissionsAsync();
  if(!granted(permission))return null;
  const result=await Notifications.getExpoPushTokenAsync({projectId,...(devicePushToken?{devicePushToken}:{})});
  return {token:result.data,platform:Platform.OS==="ios"?"ios" as const:"android" as const,locale};
}
export function enableManagedPush(client:CloudNotificationsClient,locale:"ja"|"en",serverIds:string[]){
  return serial(client,async()=>{
    const registration=await token(locale,true);
    if(!registration)return false;
    await client.registerPushDevice(registration);
    // A new registration has no list yet. A failure here is retried on the next foreground.
    reported.delete(client);
    await sendHosts(client,serverIds).catch(()=>undefined);
    return true;
  });
}
export function disableManagedPush(client:CloudNotificationsClient){
  return serial(client,async()=>{await client.removePushDevice();reported.delete(client);});
}
export function reconcileManagedPush(client:CloudNotificationsClient,locale:"ja"|"en",devicePushToken?:Notifications.DevicePushToken){
  return serial(client,async()=>{
    if(!nativePushConfigured)return;
    const settings=await client.getPushSettings();
    if(!settings.registered)return;
    if(!granted(await Notifications.getPermissionsAsync())){await client.removePushDevice();return;}
    const current=settings.devices.find(d=>d.installationId===client.installationId);
    if(!settings.configured||!current||(!devicePushToken&&current.renewedAt>Date.now()-86_400_000))return;
    const registration=await token(locale,false,devicePushToken);
    if(registration)await client.registerPushDevice(registration);
  });
}
