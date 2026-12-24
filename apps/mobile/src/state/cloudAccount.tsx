import React,{createContext,useCallback,useContext,useEffect,useMemo,useRef,useState} from "react";
import {AppState,Platform} from "react-native";
import Constants from "expo-constants";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {CloudNotificationsClient,CloudNotificationsError,validateCloudOrigin,validInstallationId,type CloudAccount} from "@nexus/client/cloudNotifications";
import type {AccountProvider,CloudIdentity,CloudIdentityConfig,IdentityUser,SignInProvider} from "./cloudIdentity";
import {disableManagedPush} from "../features/notifications/managedPush";

const connect=Constants.expoConfig?.extra?.nexusConnect;
const origin=validateCloudOrigin(connect?.origin);
const authConfig=connect?.auth as CloudIdentityConfig|undefined;
const INSTALLATION_KEY="nexus.cloud.installation.v1";
type Session={uid:string;epoch:string;client:CloudNotificationsClient;accountId:string|null};
type CloudContext={
  configured:boolean;ready:boolean;identityReady:boolean;
  signedIn:boolean;providers:AccountProvider[];appleEnabled:boolean;deletionUrl:string|null;
  client:CloudNotificationsClient|null;accountId:string|null;plusActive:boolean;queryScope:readonly unknown[];
  signIn:(provider:SignInProvider)=>Promise<void>;
  linkProvider:(provider:SignInProvider)=>Promise<void>;
  unverifiedEmail:string|null;
  signInWithEmail:(email:string,password:string)=>Promise<void>;
  signUpWithEmail:(email:string,password:string,language:string)=>Promise<void>;
  resetPassword:(email:string,language:string)=>Promise<void>;
  confirmEmail:()=>Promise<void>;
  resendVerification:(language:string)=>Promise<void>;
  leaveUnverified:(deleteWithPassword?:string)=>Promise<void>;
  retryAccount:()=>Promise<void>;
  refreshProviders:()=>Promise<void>;
  endSession:(deleteAccount:boolean,password?:string)=>Promise<"signed_out"|"deleted"|"web_required"|"password_required">;
};
const Context=createContext<CloudContext|null>(null);
const scope=(s:Session|null)=>["nexus-cloud",s?.epoch??"none"] as const;
function verifyAccount(session:Session,me:CloudAccount):CloudAccount{
  if(session.accountId!==null&&session.accountId!==me.accountId)throw new CloudNotificationsError(401,"account_changed");
  session.accountId=me.accountId;return me;
}
let installation:Promise<string>|null=null;
function installationId(){
  if(!installation)installation=(async()=>{
    const saved=await AsyncStorage.getItem(INSTALLATION_KEY);
    if(validInstallationId(saved))return saved;
    const id=Crypto.randomUUID();
    await AsyncStorage.setItem(INSTALLATION_KEY,id);return id;
  })().catch(error=>{installation=null;throw error;});
  return installation;
}
export function CloudAccountProvider({children}:{children:React.ReactNode}){
  const queryClient=useQueryClient();
  const [session,setSession]=useState<Session|null>(null);
  const [providers,setProviders]=useState<AccountProvider[]>([]);
  const [unverified,setUnverified]=useState<{uid:string;email:string}|null>(null);
  const [ready,setReady]=useState(false),[identityReady,setIdentityReady]=useState(false);
  const current=useRef<Session|null>(null),identity=useRef<CloudIdentity|null>(null),install=useRef<string|null>(null);
  const serial=useRef<Promise<unknown>>(Promise.resolve());
  const configured=Boolean(origin&&authConfig?.projectId&&authConfig.googleClientId&&(Platform.OS==="ios"||Platform.OS==="android"));
  const bind=useCallback((signedIn:IdentityUser|null)=>{
    // No cloud session until a password account has proved its address.
    const pending=signedIn?.unverifiedEmail!==undefined;
    setUnverified(pending?{uid:signedIn!.uid,email:signedIn!.unverifiedEmail!}:null);
    const user=pending?null:signedIn;
    const previous=current.current;
    if(previous?.uid===user?.uid){setSession(previous);setProviders(user?.providers??[]);return previous;}
    previous?.client.dispose();
    if(previous){
      void queryClient.cancelQueries({queryKey:scope(previous)});
      queryClient.removeQueries({queryKey:scope(previous)});
    }
    const api=identity.current,id=install.current;
    const next=user&&api&&id&&origin?{uid:user.uid,epoch:Crypto.randomUUID(),accountId:null,
      client:new CloudNotificationsClient(origin,force=>api.token(user.uid,force),id)}:null;
    current.current=next;setSession(next);setProviders(user?.providers??[]);return next;
  },[queryClient]);
  const sequence=useCallback(<T,>(operation:()=>Promise<T>):Promise<T>=>{
    const next=serial.current.then(operation);serial.current=next.catch(()=>undefined);return next;
  },[]);
  useEffect(()=>{
    if(!configured||!authConfig){setReady(true);return;}
    let active=true,unsubscribe:(()=>void)|undefined;
    void (async()=>{
      try{
        const id=await installationId();
        const {openCloudIdentity}=await import("./cloudIdentity");
        if(!active)return;
        const api=openCloudIdentity(authConfig);
        install.current=id;identity.current=api;setIdentityReady(true);
        unsubscribe=api.subscribe(user=>{
          if(!active)return;
          // The native current user is authoritative; ignore stale callbacks.
          const actual=api.current();
          if((actual?.uid??null)!==(user?.uid??null))return;
          bind(actual);setReady(true);
        });
      }catch{if(active){setIdentityReady(false);setReady(true);}}
    })();
    return()=>{active=false;unsubscribe?.();current.current?.client.dispose();current.current=null;identity.current=null;};
  },[configured,bind]);
  const resolve=useCallback(async(active:Session,create:boolean)=>{
    const me=create?await active.client.createAccount():await active.client.getMe();
    if(current.current!==active)throw new CloudNotificationsError(401,"account_changed");
    const key=[...scope(active),"me"];
    await queryClient.cancelQueries({queryKey:key});
    if(current.current!==active)throw new CloudNotificationsError(401,"account_changed");
    queryClient.setQueryData<CloudAccount>(key,verifyAccount(active,me));
  },[queryClient]);
  const open=useCallback(async(authenticate:(api:CloudIdentity)=>Promise<IdentityUser>)=>{
    const api=identity.current;if(!api||!configured)throw new CloudNotificationsError(503,"auth_unavailable");
    const user=await authenticate(api);
    if(api.current()?.uid!==user.uid)throw new CloudNotificationsError(401,"account_changed");
    const active=bind(user);
    if(user.unverifiedEmail!==undefined)return;
    if(!active)throw new CloudNotificationsError(503,"auth_unavailable");
    await resolve(active,true);
  },[configured,bind,resolve]);
  const signInWithEmail=useCallback((email:string,password:string)=>
    sequence(()=>open(api=>api.signInWithEmail(email,password))),[sequence,open]);
  const signUpWithEmail=useCallback((email:string,password:string,language:string)=>
    sequence(()=>open(api=>api.signUpWithEmail(email,password,language))),[sequence,open]);
  const resetPassword=useCallback((email:string,language:string)=>sequence(async()=>{
    const api=identity.current;if(!api||!configured)throw new CloudNotificationsError(503,"auth_unavailable");
    await api.resetPassword(email,language);
  }),[configured,sequence]);
  const requirePending=useCallback(()=>{
    const api=identity.current;
    if(!api||!unverified||api.current()?.uid!==unverified.uid)throw new CloudNotificationsError(401,"account_changed");
    return {api,uid:unverified.uid};
  },[unverified]);
  const confirmEmail=useCallback(()=>sequence(async()=>{
    const {uid}=requirePending();
    await open(api=>api.confirmEmail(uid));
  }),[sequence,requirePending,open]);
  const resendVerification=useCallback((language:string)=>sequence(async()=>{
    const {api,uid}=requirePending();
    await api.resendVerification(uid,language);
  }),[sequence,requirePending]);
  const leaveUnverified=useCallback((deleteWithPassword?:string)=>sequence(async()=>{
    const {api,uid}=requirePending();
    if(deleteWithPassword===undefined)await api.signOut(uid);
    else await api.deleteUnverified(uid,deleteWithPassword);
    bind(api.current());
  }),[sequence,requirePending,bind]);
  const signIn=useCallback((provider:SignInProvider)=>sequence(()=>open(api=>api.signIn(provider))),[sequence,open]);
  const retryAccount=useCallback(()=>sequence(async()=>{
    if(!current.current)throw new CloudNotificationsError(401,"invalid_auth");
    await resolve(current.current,true);
  }),[sequence,resolve]);
  // The rendered session is captured before enqueueing; an old confirmation
  // must never act on a replacement session, even with the same Firebase UID.
  const requireSession=useCallback((active:Session|null)=>{
    const api=identity.current;
    if(!active||!api||current.current!==active||api.current()?.uid!==active.uid)
      throw new CloudNotificationsError(401,"account_changed");
    return api;
  },[]);
  const refreshProviders=useCallback(()=>sequence(async()=>{
    if(!session)return;
    const api=requireSession(session);
    const user=await api.refresh(session.uid);
    requireSession(session);setProviders(user.providers);
  }),[session,sequence,requireSession]);
  const linkProvider=useCallback((provider:SignInProvider)=>sequence(async()=>{
    const active=session,api=requireSession(active);
    if(!active)throw new CloudNotificationsError(401,"account_changed");
    const user=await api.link(active.uid,provider);
    requireSession(active);setProviders(user.providers);await resolve(active,false);
  }),[session,sequence,resolve,requireSession]);
  const endSession=useCallback((remove:boolean,password?:string)=>sequence(async()=>{
    const active=session,api=requireSession(active);
    if(!active)throw new CloudNotificationsError(401,"account_changed");
    if(remove){
      let result:Awaited<ReturnType<CloudIdentity["reauthenticateForDeletion"]>>;
      try{result=await api.reauthenticateForDeletion(active.uid,password);}
      finally{
        const user=api.current();
        if(current.current===active&&user?.uid===active.uid)setProviders(user.providers);
      }
      requireSession(active);
      if(result==="web_required"||result==="password_required")return result;
      await active.client.deleteAccount();
    }else{
      try{await disableManagedPush(active.client);}
      catch(error){
        if(!(error instanceof CloudNotificationsError&&error.status===404&&error.code==="account_not_found"))throw error;
      }
    }
    if(current.current===active){
      if(api.current()?.uid===active.uid)await api.signOut(active.uid);
      if(current.current===active)bind(api.current());
    }
    return remove?"deleted" as const:"signed_out" as const;
  }),[session,sequence,bind,requireSession]);
  const queryScope=useMemo(()=>scope(session),[session]);
  const me=useQuery({queryKey:[...queryScope,"me"],enabled:Boolean(session),queryFn:async({signal})=>verifyAccount(session!,await session!.client.getMe(signal)),staleTime:60_000,retry:false});
  useEffect(()=>{
    if(!session)return;
    const subscription=AppState.addEventListener("change",state=>{
      if(state==="active")void queryClient.invalidateQueries({queryKey:[...scope(session),"me"]});
    });
    return()=>subscription.remove();
  },[session,queryClient]);
  // A disabled Nexus account can be an interrupted deletion or an identity
  // deleted on the web. Keep the former recoverable; clear the latter only
  // when the SDK confirms the credential is no longer valid.
  useEffect(()=>{
    if(!session||!(me.error instanceof CloudNotificationsError)||
      !["invalid_auth","account_changed","account_disabled"].includes(me.error.code))return;
    const disabled=me.error.code==="account_disabled";
    void sequence(async()=>{
      if(current.current!==session)return;
      const api=identity.current;
      if(api?.current()?.uid===session.uid){
        if(disabled){
          try{await api.token(session.uid,true);return;}
          catch(error){if(!(error instanceof CloudNotificationsError&&error.code==="invalid_auth"))return;}
        }
        await api.signOut(session.uid);
      }
      if(current.current===session)bind(api?.current()??null);
    }).catch(()=>undefined);
  },[session,me.error,sequence,bind]);
  const denied=me.error instanceof CloudNotificationsError&&[401,403,404].includes(me.error.status);
  const accountId=session&&me.data&&!denied?me.data.accountId:null;
  const client=accountId?session!.client:null;
  const plusActive=Boolean(client&&me.data?.plusActive&&me.data.plusExpiresAt!==null&&me.data.plusExpiresAt>Date.now());
  return <Context.Provider value={{configured,ready,identityReady,signedIn:Boolean(session),providers,
    appleEnabled:Boolean(authConfig?.appleEnabled),deletionUrl:authConfig?.deletionUrl??null,
    client,accountId,plusActive,queryScope,signIn,retryAccount,refreshProviders,linkProvider,endSession,
    unverifiedEmail:unverified?.email??null,signInWithEmail,signUpWithEmail,resetPassword,confirmEmail,resendVerification,leaveUnverified}}>
    {children}
  </Context.Provider>;
}
export function useCloudAccount():CloudContext{
  const context=useContext(Context);if(!context)throw new Error("CloudAccountProvider is missing");return context;
}
