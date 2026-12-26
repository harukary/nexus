import React,{useEffect,useState} from "react";
import {Alert,Linking,Pressable,StyleSheet,Text,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {CloudNotificationsError,type CloudNotificationsClient,type CloudBillingStatus} from "@nexus/client/cloudNotifications";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {CheckCircle2} from "lucide-react-native";
import {ConnectIntro} from "./ConnectIntro";
import {activeAccessKind,subscriptionMode} from "./subscriptionPresentation";
import {nativeBillingConfigured,billingTermsUrl,billingPrivacyUrl,loadAnnualOffer,purchaseAnnual,restoreAnnual,BillingStoreError} from "./storeBilling";

type Props={client:CloudNotificationsClient;accountId:string;scope:readonly unknown[];plusActive:boolean;busy:boolean;
  perform:(key:string,operation:()=>Promise<void>)=>Promise<void>;onLoadingChange?:(loading:boolean)=>void};
export function SubscriptionSection({client,accountId,scope,plusActive,busy,perform,onLoadingChange}:Props){
  const {theme:{colors,radius}}=useTheme(),{locale}=useI18n(),qc=useQueryClient();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [message,setMessage]=useState<string|null>(null);
  const [awaitingVerification,setAwaitingVerification]=useState(false);
  const status=useQuery({queryKey:[...scope,"billing"],queryFn:({signal})=>client.getBillingStatus(signal),retry:false,staleTime:15_000});
  const data=status.data;
  const storeReady=Boolean(nativeBillingConfigured&&billingTermsUrl&&billingPrivacyUrl);
  const mode=subscriptionMode({data,accountActive:plusActive,awaitingVerification,statusError:status.isError,storeReady});
  const offer=useQuery({queryKey:[...scope,"annual-offer"],enabled:mode==="offer",
    queryFn:()=>loadAnnualOffer(client,accountId),retry:false,staleTime:60_000});
  useEffect(()=>{if(data&&data.active!==plusActive)void qc.invalidateQueries({queryKey:[...scope,"me"]});},
    [data?.active,plusActive,status.dataUpdatedAt,qc,scope]);

  const loading=status.isLoading||offer.isLoading;
  useEffect(()=>{onLoadingChange?.(loading);return()=>onLoadingChange?.(false);},[loading,onLoadingChange]);

  const verify=async(afterStore:boolean)=>{
    let result:CloudBillingStatus;
    try{
      result=await client.refreshBilling();
      qc.setQueryData([...scope,"billing"],result);
      if(result.active||(!afterStore&&!result.pending&&result.checkedAt!==null))setAwaitingVerification(false);
      setMessage(result.active?L("Nexus Connectを利用できます。","Nexus Connect is available."):
        afterStore?L("ストアでの処理を確認しました。利用資格の反映を待っています。購入し直さず、しばらくして契約状態を確認してください。","The store operation finished. Access is still awaiting verification. Check subscription status again instead of buying again."):
          result.pending?L("契約情報を確認中です。","Subscription verification is pending."):
          L("有効な契約は確認されませんでした。","No active subscription was found."));
    }catch(e){
      setMessage(e instanceof CloudNotificationsError&&e.status===429?
        L("確認回数の上限に達しました。しばらくして契約状態を確認してください。","Verification is temporarily rate limited. Check subscription status later."):
        afterStore?L("ストアでの処理後、クラウドの確認に失敗しました。購入を繰り返さず契約状態を確認してください。","Could not verify cloud access after the store operation. Check subscription status; do not buy again."):
          L("契約状態を確認できませんでした。接続を確認してください。","Could not verify subscription status. Check your connection."));
    }finally{await qc.invalidateQueries({queryKey:scope});}
  };
  const refresh=()=>void perform("billing",()=>verify(false));
  const purchase=()=>void perform("billing",async()=>{
    if(!offer.data)return;
    setMessage(null);setAwaitingVerification(true);
    try{await purchaseAnnual(client,accountId,offer.data);}
    catch(e){
      if(e instanceof BillingStoreError&&e.code==="cancelled"){setAwaitingVerification(false);return;}
      if(e instanceof BillingStoreError&&e.code==="offer_changed"){
        setAwaitingVerification(false);
        setMessage(L("価格が変更されました。表示を更新しました。","The price changed. Review the updated offer."));
        await offer.refetch();return;
      }
      setMessage(L("購入の完了を確認できません。再購入せず、購入復元または契約状態を確認してください。","Purchase completion is unconfirmed. Restore purchases or check your subscription status instead of purchasing again."));
      await qc.invalidateQueries({queryKey:scope});return;
    }
    await verify(true);
  });
  const restore=()=>Alert.alert(L("購入を復元","Restore purchases"),
    L("このストアの購入を現在のNexusアカウントに復元します。別のアカウントから契約が移る場合があります。","Restore store purchases to this Nexus account. A subscription may be transferred from another account."),[
    {text:L("キャンセル","Cancel"),style:"cancel"},
    {text:L("復元する","Restore"),onPress:()=>void perform("billing",async()=>{
      setMessage(null);setAwaitingVerification(true);
      try{await restoreAnnual(client,accountId);}
      catch{
        setMessage(L("購入復元の完了を確認できませんでした。契約状態を確認してください。","Could not confirm restore completion. Check subscription status."));
        await qc.invalidateQueries({queryKey:scope});return;
      }
      await verify(true);
    })}
  ]);
  const link=(url:string|null)=>{if(url)void Linking.openURL(url).catch(()=>setMessage(L("ページを開けませんでした。","Could not open the page.")));};
  const manage=data?.store==="app_store"?"https://apps.apple.com/account/subscriptions":
    data?.store==="play_store"?"https://play.google.com/store/account/subscriptions":null;
  const active=mode==="active";
  const accessKind=activeAccessKind(status.isError?undefined:data,plusActive);
  const priceReady=mode==="offer"&&!offer.isError&&Boolean(offer.data);
  return <View style={{gap:12,paddingBottom:16,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle}}>
    {active?<View style={{flexDirection:"row",alignItems:"center",gap:12,paddingVertical:8}}>
      <CheckCircle2 size={25} color={colors.status.success}/>
      <View style={{flex:1,gap:4}}>
        <Text accessibilityRole="header" style={{fontSize:19,fontWeight:"700",color:colors.fg.primary}}>{L("Nexus Connect 利用中","Nexus Connect active")}</Text>
        <Text style={{fontSize:13,color:colors.fg.secondary}}>{accessKind==="promotional"?L("無料利用・自動更新なし","Complimentary access · No auto-renewal"):accessKind==="subscription"?L("年間契約","Annual subscription"):L("利用資格","Access")}</Text>
      </View>
    </View>:mode==="checking"?<Text accessibilityRole="header" style={{fontSize:19,fontWeight:"700",color:colors.fg.primary}}>{L("契約の確認中","Checking subscription")}</Text>:<ConnectIntro/>}
    {data?.active&&data.expiresAt!==null&&data.expiresAt>Date.now()?<Text style={{fontSize:13,color:colors.fg.primary}}>{
      (accessKind!=="subscription"||data.autoRenews===false?L("利用期限","Access until"):L("現在の契約期間","Current paid period"))+" · "+
      new Date(data.expiresAt).toLocaleDateString(locale==="ja"?"ja-JP":undefined)
    }</Text>:null}
    {data?.active&&data.expiresAt!==null&&data.expiresAt<=Date.now()?<Text style={{fontSize:13,color:colors.fg.secondary}}>{accessKind==="subscription"?L("契約の状態をストアで確認してください。現在の利用資格は確認済みです。","Check your subscription status in the store. Current access has been verified."):L("利用期限の更新状況を確認してください。","Check the updated access status.")}</Text>:null}
    {mode==="checking"?<Text accessibilityRole="alert" style={{fontSize:13,color:colors.fg.secondary}}>{L("契約情報を確認しています。購入し直さず、契約状態を確認してください。","Subscription verification is pending. Check your subscription instead of buying again.")}</Text>:null}
    {status.isError?<Text style={{fontSize:13,color:colors.status.danger}}>{L("契約情報を取得できません。","Could not load subscription information.")}</Text>:null}
    {mode==="offer"&&offer.isError?<Pressable accessibilityRole="button" disabled={busy} style={styles.action} onPress={()=>void offer.refetch()}>
      <Text style={{color:colors.accent.text}}>{L("年額商品を再取得","Reload annual offer")}</Text>
    </Pressable>:null}
    {priceReady&&offer.data?<View style={{gap:10,paddingTop:6}}>
      <Text style={{fontSize:29,fontWeight:"700",color:colors.fg.primary,textAlign:"center",fontVariant:["tabular-nums"]}}>{offer.data.price}<Text style={{fontSize:14,fontWeight:"500"}}>{L(" / 年"," / year")}</Text></Text>
      <Text style={{fontSize:12,lineHeight:18,color:colors.fg.secondary,textAlign:"center"}}>{L("1年ごとの自動更新。購入元のストアで解約できます。","Renews annually. Cancel in the store where you subscribe.")}</Text>
      <Pressable accessibilityRole="button" disabled={busy} onPress={purchase} style={[styles.primary,{backgroundColor:colors.accent.solid,borderRadius:radius.md,opacity:busy?0.5:1,paddingHorizontal:16,paddingVertical:12}]}>
        <Text style={{fontSize:15,fontWeight:"600",color:colors.fg.onAccent,textAlign:"center"}}>{L("Nexus Connectを利用する","Subscribe to Nexus Connect")}</Text>
      </Pressable>
    </View>:null}
    {mode==="unavailable"&&!status.isError?<Text style={{fontSize:12,color:colors.fg.secondary}}>{L("購入の準備が完了していません。","Purchases are not yet available.")}</Text>:null}
    <View style={{flexDirection:"row",justifyContent:active?"flex-start":"center",flexWrap:"wrap",gap:16}}>
      {data?.configured&&nativeBillingConfigured?<Pressable accessibilityRole="button" disabled={busy} style={styles.action} onPress={restore}><Text style={{color:colors.accent.text}}>{L("購入を復元","Restore purchases")}</Text></Pressable>:null}
      {data?.configured&&(mode==="checking"||data.pending||active&&accessKind==="unknown")?<Pressable accessibilityRole="button" disabled={busy} style={styles.action} onPress={refresh}><Text style={{color:colors.accent.text}}>{accessKind==="subscription"?L("契約状態を確認","Check subscription"):L("利用資格を確認","Check access")}</Text></Pressable>:null}
      {status.isError?<Pressable accessibilityRole="button" disabled={busy} style={styles.action} onPress={()=>void status.refetch()}><Text style={{color:colors.accent.text}}>{L("再取得","Retry")}</Text></Pressable>:null}
      {manage&&!status.isError?<Pressable accessibilityRole="button" disabled={busy} style={styles.action} onPress={()=>link(manage)}><Text style={{color:colors.accent.text}}>{L("契約を管理","Manage subscription")}</Text></Pressable>:null}
    </View>
    {message?<Text accessibilityRole="alert" style={{fontSize:13,lineHeight:20,color:colors.fg.secondary}}>{message}</Text>:null}
    {billingTermsUrl&&billingPrivacyUrl?<View style={{flexDirection:"row",justifyContent:"center",flexWrap:"wrap",gap:16}}>
      <Pressable accessibilityRole="link" style={styles.action} onPress={()=>link(billingTermsUrl)}><Text style={{fontSize:12,color:colors.accent.text}}>{L("利用規約","Terms of use")}</Text></Pressable>
      <Pressable accessibilityRole="link" style={styles.action} onPress={()=>link(billingPrivacyUrl)}><Text style={{fontSize:12,color:colors.accent.text}}>{L("プライバシーポリシー","Privacy policy")}</Text></Pressable>
    </View>:null}
  </View>;
}
const styles=StyleSheet.create({action:{minHeight:44,justifyContent:"center"},primary:{minHeight:48,alignItems:"center",justifyContent:"center"}});
