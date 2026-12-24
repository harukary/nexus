import { BackendIcon } from "../../components/BackendIcon";
import React,{useEffect,useRef,useState} from "react";
import {Linking,Pressable,Text,TextInput} from "react-native";
import type {NexusApiClient} from "@nexus/client/client";
import {BACKEND_LABELS,type NativeMcpLoginView} from "@nexus/client/types";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {useI18n} from "../../i18n/I18nProvider";
import {useTheme} from "../../theme";
import {isRelayCallback} from "../../utils/integrationStatus";

type Props={
  client:NexusApiClient;
  initial:NativeMcpLoginView;
  account:string;
  close:()=>void;
};

export function NativeLoginSheet({client,initial,account,close}:Props){
  const {locale}=useI18n();
  const t=(ja:string,en:string)=>locale==="ja"?ja:en;
  const {theme:{colors,radius}}=useTheme();
  const [job,setJob]=useState(initial);
  const [value,setValue]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const finished=job.state==="completed"||job.state==="failed";
  const awaiting=job.state==="awaiting_callback";
  const generation=useRef(0);
  const update=(next:NativeMcpLoginView)=>{
    if(next.id!==initial.id||next.connectionId!==initial.connectionId||next.backend!==initial.backend||next.mode!=="relay")return;
    setJob(next);
    setError("");
    if(next.state!=="awaiting_callback")setValue("");
  };
  const unavailable=t("確認できません。通信を確認して再取得してください。","Could not confirm. Check your connection and refresh.");
  useEffect(()=>{
    if(finished||busy||error)return;
    const token=++generation.current;
    const timer=setTimeout(()=>{
      void client.getNativeMcpLogin(initial.id).then(next=>{
        if(token===generation.current)update(next);
      }).catch(()=>{if(token===generation.current)setError(unavailable);});
    },awaiting?6000:1500);
    return ()=>{generation.current++;clearTimeout(timer);};
  },[client,job,busy,error,finished,awaiting,initial.id,unavailable]);

  const run=async(action:"submit"|"cancel"|"refresh")=>{
    if(lock.current)return;
    if(action==="submit"&&!isRelayCallback(value)){
      setError(t("認証後の localhost または 127.0.0.1 のURL全体を貼り付けてください。","Paste the complete localhost or 127.0.0.1 return URL."));
      return;
    }
    lock.current=true;
    generation.current++;
    setBusy(true);
    const pasted=value.trim();
    setValue("");
    try{
      if(action==="cancel"){await client.cancelNativeMcpLogin(job.id);close();return;}
      update(action==="submit"?await client.submitNativeMcpCallback(job.id,pasted):await client.getNativeMcpLogin(job.id));
    }catch{
      // Never resubmit a code on a lost response.
      try{update(await client.getNativeMcpLogin(job.id));setError(t("最新の状態を確認してください。","Check the latest status."));}
      catch{setError(unavailable);}
    }finally{lock.current=false;setBusy(false);}
  };
  const button=(label:string,press:()=>void,disabled=false)=><Pressable accessibilityRole="button" disabled={busy||disabled}
    onPress={press} style={{minHeight:46,alignItems:"center",justifyContent:"center",borderRadius:radius.md,backgroundColor:colors.bg.subtle,opacity:busy||disabled?0.5:1}}>
    <Text style={{color:colors.accent.text,fontWeight:"600"}}>{label}</Text>
  </Pressable>;
  const url=job.authorizationUrl;
  return <BottomSheetModal visible title={BACKEND_LABELS[job.backend].full+" · "+account} titleIcon={<BackendIcon backend={job.backend} size={18} decorative/>} onClose={()=>{if(!busy){if(finished)close();else if(error)void client.cancelNativeMcpLogin(job.id).catch(()=>{}).finally(close);else void run("cancel");}}}>
    <Text accessibilityLiveRegion="polite" style={{color:colors.fg.primary}}>
      {job.state==="completed"?t("認証処理が完了しました。閉じると接続状態を更新します。","Authorization finished. Close to refresh connection status."):
       job.state==="failed"?t("認証が完了しませんでした。閉じて再試行してください。","Authorization failed or expired. Close and try again."):
       awaiting?t("① ブラウザで対象のアカウントを選び、アクセスを許可します。","1. Choose the account in your browser and approve access."):
       job.state==="completing"?t("認証結果を確認中…","Confirming sign-in…"):t("認証ページを準備中…","Preparing sign-in…")}
    </Text>
    {awaiting&&<>
      {url?.startsWith("https://")?button(t("認証ページを開く","Open sign-in page"),()=>void Linking.openURL(url).catch(()=>setError(t("ページを開けません","Unable to open page")))):
        <Text style={{color:colors.status.attention}}>{t("スマホで開けません。PCで認証してください。","Use the host browser for this link.")}</Text>}
      <Text style={{color:colors.fg.secondary}}>{t("② ページが開けなくても、アドレスバーの戻り先URL全体をコピーし、ここに貼り付けます。認証情報を含むため共有しないでください。","2. Even if the page fails to load, copy its entire return URL from the address bar and paste it here. Keep it private.")}</Text>
      <TextInput accessibilityLabel={t("戻り先URL","Return URL")} autoCapitalize="none" autoComplete="off" autoCorrect={false} secureTextEntry
        value={value} editable={!busy} maxLength={4096} onChangeText={setValue} placeholder="http://localhost:…"
        style={{minHeight:46,borderWidth:1,borderColor:colors.border.default,borderRadius:radius.sm,color:colors.fg.primary,paddingHorizontal:10}}/>
      {button(t("認証を完了","Complete sign-in"),()=>void run("submit"),!value.trim())}
    </>}
    {error&&!finished&&<><Text accessibilityRole="alert" style={{color:colors.status.attention}}>{error}</Text>{button(t("状態を再取得","Refresh status"),()=>void run("refresh"))}</>}
    {finished?button(t("閉じる","Close"),close):button(t("認証をキャンセル","Cancel sign-in"),()=>void run("cancel"))}
  </BottomSheetModal>;
}
