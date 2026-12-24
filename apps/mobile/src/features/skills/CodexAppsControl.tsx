import React,{useState} from "react";
import {ActivityIndicator,Alert,Pressable,Text,View} from "react-native";
import type {NativeMcpBackendStatus} from "@nexus/client/types";
import type {NexusApiClient} from "@nexus/client/client";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";

export function CodexAppsControl({client,row,busy,disabled,refresh}:{
  client:NexusApiClient;row:NativeMcpBackendStatus;busy:boolean;disabled:boolean;refresh:()=>Promise<unknown>;
}){
  const {locale}=useI18n();
  const t=(ja:string,en:string)=>locale==="ja"?ja:en;
  const {theme:{colors,radius}}=useTheme();
  const [sending,setSending]=useState(false);
  const [receipt,setReceipt]=useState("");
  const waiting=row.appsSetup==="waiting";
  const applying=row.appsSetup==="applying";
  const working=sending||applying;
  const locked=disabled||working;
  const change=async()=>{
    setSending(true);
    try{
      const result=row.appsSetup===undefined?await client.setupWorkspace("codex"):
        await client.changeCodexApps(waiting?"cancel":"when_idle");
      setReceipt("cancelled" in result?t("予約を取り消しました","Request cancelled"):
        result.verified?t("設定を有効にしました。連携を確認中…","Enabled. Checking integrations…"):
        t("予約済み・処理終了待ち","Queued · waiting for idle"));
    }catch{
      Alert.alert(t("変更を確認できません。状態を再取得します","Change not confirmed. Refreshing status."));
    }finally{await refresh();setSending(false);setReceipt("");}
  };
  const confirm=()=>Alert.alert(
    waiting?t("有効化の予約を取り消しますか？","Cancel pending activation?"):t("ChatGPT Apps を有効にしますか？","Enable ChatGPT Apps?"),
    waiting?t("既存の接続は変更されません。","Existing connections stay unchanged."):
    t("このホストのCodexで、接続済みのすべてのアプリが利用可能になります。既存のMCP接続は残ります。処理中は最大30分待機します。ホスト再起動で予約は解除されます。","All connected apps may become available to Codex on this host. Existing MCP connections stay enabled. The request waits up to 30 minutes and expires on host restart."),
    [{text:t("戻る","Back"),style:"cancel"},{text:t("続ける","Continue"),onPress:()=>void change()}]);
  const message=waiting?t("処理終了待ち（最大30分）","Waiting for Codex · up to 30 min"):
    working?t("確認中…","Checking…"):
    row.appsEnabled?t("有効","Enabled"):
    row.appsSetup==="expired"?t("予約期限切れ","Request expired"):
    row.appsSetup==="failed"?t("反映未確認","Change unconfirmed"):
    row.appsEnabled===false?t("無効","Disabled"):t("状態未確認","Unknown");
  const showButton=waiting||row.appsEnabled===false||working;
  const buttonLabel=waiting?t("予約を取り消す","Cancel request"):busy&&row.appsSetup!==undefined?t("処理後に有効化","Enable when idle"):t("有効にする","Enable");
  return <View style={{flexDirection:"row",alignItems:"center",gap:8,minHeight:44}}>
    <Text numberOfLines={1} accessibilityLiveRegion="polite" style={{flex:1,minWidth:0,color:colors.fg.secondary,fontSize:12}}>ChatGPT Apps · {receipt||message}</Text>
    {showButton?<Pressable accessibilityRole="button" accessibilityLabel={buttonLabel} accessibilityState={{disabled:locked,busy:working}} disabled={locked}
      onPress={confirm} style={{minHeight:40,minWidth:88,justifyContent:"center",alignItems:"center",borderRadius:radius.sm,backgroundColor:colors.accent.soft,paddingHorizontal:12}}>
      {working?<ActivityIndicator size="small" color={colors.accent.text}/>:<Text style={{fontSize:12,fontWeight:"600",color:locked?colors.fg.muted:colors.accent.text}}>
        {buttonLabel}
      </Text>}
    </Pressable>:null}
  </View>;
}
