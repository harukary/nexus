import {useEffect,useRef} from "react";
import {AppState} from "react-native";
import {useGlobalSearchParams,usePathname,useRouter} from "expo-router";
import {useQueryClient} from "@tanstack/react-query";
import * as Notifications from "expo-notifications";
import {useCloudAccount} from "../../state/cloudAccount";
import {useAuth} from "../../state/authStore";
import {useI18n} from "../../i18n/I18nProvider";
import {nativePushConfigured,reconcileManagedPush,reportPairedHosts} from "./managedPush";
import {isCloudAccessDenied,parseManagedPush} from "@nexus/client/cloudNotifications";
import {conversationRouteParams} from "../../utils/conversationNavigation";
import {resolvePushRouteDecision} from "./pushNavigation";
import {dismissReadNotifications} from "./dismissRead";

/** Push is a wake-up signal. Only an authenticated inbox read resolves the
 * local Host and target, never a URL or command carried by a notification. */
export function ManagedPushBridge(){
  const {client,accountId,plusActive,queryScope}=useCloudAccount(),{status,hosts}=useAuth(),{locale}=useI18n();
  const qc=useQueryClient(),router=useRouter(),pathname=usePathname(),params=useGlobalSearchParams<{id?:string;serverId?:string}>();
  const handled=useRef<string|null>(null);
  const hostsRef=useRef(hosts);
  const routeRef=useRef({pathname,id:typeof params.id==="string"?params.id:undefined,serverId:typeof params.serverId==="string"?params.serverId:undefined});
  useEffect(()=>{hostsRef.current=hosts;},[hosts]);
  useEffect(()=>{
    routeRef.current={
      pathname,
      id:typeof params.id==="string"?params.id:undefined,
      serverId:typeof params.serverId==="string"?params.serverId:undefined
    };
  },[pathname,params.id,params.serverId]);
  // Runs with no paired Host too, so removing the last one stops its pushes.
  const pairedHosts=status==="loading"?null:hosts.map(h=>h.profile.serverId).sort().join("\n");
  useEffect(()=>{
    if(!nativePushConfigured||!client||!plusActive||pairedHosts===null)return;
    const report=()=>void reportPairedHosts(client,pairedHosts?pairedHosts.split("\n"):[]).catch(()=>undefined);
    const appState=AppState.addEventListener("change",state=>{if(state==="active")report();});
    report();
    return()=>appState.remove();
  },[client,plusActive,pairedHosts]);
  useEffect(()=>{
    if(!nativePushConfigured||!client||!accountId||!plusActive||status!=="paired")return;
    let live=true;
    const dismissStale=(openedNotificationId?:number)=>{
      if(live)void dismissReadNotifications(client,accountId,openedNotificationId);
    };
    const invalidate=()=>{if(live){void qc.invalidateQueries({queryKey:[...queryScope,"unread"]});void qc.invalidateQueries({queryKey:[...queryScope,"inbox"]});}};
    const openFromPush=async(id:number)=>{
      dismissStale(id);
      try{
        const item=await client.getNotification(id);
        if(!live)return;
        if(item.readAt===null){
          try{
            const count=await client.markRead(item.id);
            if(live)qc.setQueryData([...queryScope,"unread"],count);
          }catch(error){
            if(isCloudAccessDenied(error)&&live){
              void qc.invalidateQueries({queryKey:[...queryScope,"me"]});
              invalidate();
              return;
            }
          }
          invalidate();
          dismissStale(id);
        }
        if(!live)return;
        const hostAvailable=hostsRef.current.some(h=>h.profile.serverId===item.serverId&&Boolean(h.client));
        const decision=resolvePushRouteDecision({
          notification:item,
          hostAvailable,
          currentPath:routeRef.current.pathname,
          currentConversationId:routeRef.current.id,
          currentServerId:routeRef.current.serverId
        });
        if(decision.kind==="thread"){
          router.push({pathname:"/conversation/[id]",params:conversationRouteParams({serverId:decision.serverId,conversationId:decision.conversationId})});
        }else if(decision.kind==="notifications"){
          router.push({pathname:"/notifications",params:{notificationId:String(decision.notificationId)}});
        }
      }catch(error){
        if(!live)return;
        if(isCloudAccessDenied(error)){
          void qc.invalidateQueries({queryKey:[...queryScope,"me"]});
          invalidate();
          return;
        }
        // Fallback to the notifications screen when direct resolution fails.
        router.push({pathname:"/notifications",params:{notificationId:String(id)}});
      }
    };
    const response=(value:Notifications.NotificationResponse)=>{
      if(!live)return;
      const key=value.notification.request.identifier;
      if(handled.current===key)return;
      handled.current=key;
      const id=parseManagedPush(value.notification.request.content.data,accountId);
      void Notifications.clearLastNotificationResponseAsync().catch(()=>undefined);
      if(id===null)return;
      invalidate();
      void openFromPush(id);
    };
    Notifications.setNotificationHandler({handleNotification:async notification=>{
      const show=parseManagedPush(notification.request.content.data,accountId)!==null;
      return {shouldShowBanner:show,shouldShowList:show,shouldPlaySound:false,shouldSetBadge:false};
    }});
    const received=Notifications.addNotificationReceivedListener(()=>{invalidate();dismissStale();});
    const tapped=Notifications.addNotificationResponseReceivedListener(response);
    void Notifications.getLastNotificationResponseAsync().then(value=>{if(value)response(value);}).catch(()=>undefined);
    const reconcile=(native?:Notifications.DevicePushToken)=>void reconcileManagedPush(client,locale==="ja"?"ja":"en",native)
      .then(()=>{if(live)void qc.invalidateQueries({queryKey:[...queryScope,"push-settings"]});}).catch(()=>undefined);
    const changed=Notifications.addPushTokenListener(reconcile);
    const appState=AppState.addEventListener("change",state=>{if(state==="active"){reconcile();dismissStale();}});
    reconcile();
    dismissStale();
    return()=>{live=false;Notifications.setNotificationHandler(null);received.remove();tapped.remove();changed.remove();appState.remove();};
  },[client,accountId,plusActive,status,queryScope,qc,router,locale]);
  return null;
}
