import {Platform} from "react-native";
import {getApp} from "@react-native-firebase/app";
import {getAuth,getIdToken,onAuthStateChanged,signInWithCredential,signInWithPopup,linkWithCredential,linkWithPopup,
  reauthenticateWithCredential,reload,revokeToken,signOut,signInWithEmailAndPassword,createUserWithEmailAndPassword,
  sendEmailVerification,sendPasswordResetEmail,setLanguageCode,deleteUser,EmailAuthProvider,GoogleAuthProvider,OAuthProvider,type User,type AuthProvider} from "@react-native-firebase/auth";
import {GoogleSignin,isSuccessResponse} from "@react-native-google-signin/google-signin";
import * as AppleAuthentication from "expo-apple-authentication";
import * as Crypto from "expo-crypto";
import {CloudNotificationsError} from "@nexus/client/cloudNotifications";

export type SignInProvider="google"|"apple";
export type CloudIdentityConfig={projectId:string;googleClientId:string;appleEnabled:boolean;deletionUrl:string|null};
export type AccountProvider=SignInProvider|"password";
/** unverifiedEmail is set while a password-only account has not proved its address. */
export type IdentityUser={uid:string;providers:AccountProvider[];unverifiedEmail?:string};
const providerId=(provider:SignInProvider)=>provider==="google"?"google.com":"apple.com";
const snapshot=(user:User|null):IdentityUser|null=>{
  if(!user)return null;
  const providers:AccountProvider[]=(["google","apple"] as const).filter(p=>user.providerData.some(d=>d.providerId===providerId(p)));
  if(user.providerData.some(d=>d.providerId==="password"))providers.push("password");
  const unverified=providers.length===1&&providers[0]==="password"&&!user.emailVerified;
  return {uid:user.uid,providers,...(unverified?{unverifiedEmail:user.email??""}:{})};
};
function code(error:unknown):string|undefined{
  return error&&typeof error==="object"&&"code" in error&&typeof error.code==="string"?error.code:undefined;
}
function authError(error:unknown):never{
  if(["auth/user-disabled","auth/user-token-expired","auth/invalid-user-token","auth/user-not-found","auth/id-token-revoked"].includes(code(error)??""))
    throw new CloudNotificationsError(401,"invalid_auth");
  if(["auth/credential-already-in-use","auth/account-exists-with-different-credential","auth/email-already-in-use"].includes(code(error)??""))
    throw new CloudNotificationsError(409,"provider_conflict");
  if(["ERR_REQUEST_CANCELED","auth/web-context-cancelled","auth/popup-closed-by-user","SIGN_IN_CANCELLED","12501"].includes(code(error)??""))
    throw new CloudNotificationsError(400,"sign_in_cancelled");
  throw error;
}
function emailError(error:unknown):never{
  const value=code(error)??"";
  if(["auth/invalid-credential","auth/wrong-password","auth/user-not-found","auth/invalid-login-credentials"].includes(value))
    throw new CloudNotificationsError(401,"invalid_credentials");
  if(value==="auth/email-already-in-use")throw new CloudNotificationsError(409,"email_in_use");
  if(["auth/weak-password","auth/password-does-not-meet-requirements"].includes(value))throw new CloudNotificationsError(400,"weak_password");
  if(["auth/invalid-email","auth/missing-email","auth/missing-password"].includes(value))throw new CloudNotificationsError(400,"invalid_email");
  if(value==="auth/too-many-requests")throw new CloudNotificationsError(429,"rate_limited");
  if(value==="auth/operation-not-allowed")throw new CloudNotificationsError(503,"auth_unavailable");
  authError(error);
}
function appleProvider(){
  const provider=new OAuthProvider("apple.com");
  provider.addScope("email");provider.addScope("name");
  // Native bridge accepts the provider via toObject; the v26 public type
  // exposes providerId as private on OAuthProvider.
  return provider;
}
async function appleCredential(){
  if(Platform.OS!=="ios"||!await AppleAuthentication.isAvailableAsync())throw new CloudNotificationsError(503,"apple_unavailable");
  const rawNonce=Crypto.randomUUID()+Crypto.randomUUID();
  const nonce=await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256,rawNonce);
  const response=await AppleAuthentication.signInAsync({nonce,requestedScopes:[
    AppleAuthentication.AppleAuthenticationScope.FULL_NAME,AppleAuthentication.AppleAuthenticationScope.EMAIL
  ]});
  if(!response.identityToken)throw new CloudNotificationsError(401,"invalid_auth");
  return {credential:appleProvider().credential({idToken:response.identityToken,rawNonce}),authorizationCode:response.authorizationCode};
}
async function googleCredential(){
  await GoogleSignin.hasPlayServices({showPlayServicesUpdateDialog:true});
  const response=await GoogleSignin.signIn();
  if(!isSuccessResponse(response))throw new CloudNotificationsError(400,"sign_in_cancelled");
  if(!response.data.idToken)throw new CloudNotificationsError(401,"invalid_auth");
  return GoogleAuthProvider.credential(response.data.idToken);
}
export function openCloudIdentity(config:CloudIdentityConfig){
  const app=getApp();
  if(app.options.projectId!==config.projectId)throw new Error("firebase_project_mismatch");
  const auth=getAuth(app);
  GoogleSignin.configure({webClientId:config.googleClientId});
  const current=()=>snapshot(auth.currentUser);
  const requireUser=(uid:string)=>{
    const user=auth.currentUser;
    if(!user||user.uid!==uid)throw new CloudNotificationsError(401,"account_changed");
    return user;
  };
  // Native providerData is cached, including links made on another device.
  // reload() replaces the SDK user, so read the current user again afterwards.
  const refresh=async(uid:string):Promise<IdentityUser>=>{
    try{
      await reload(requireUser(uid));
      return snapshot(requireUser(uid))!;
    }catch(error){authError(error);}
  };
  const requireProvider=(provider:SignInProvider)=>{
    if(provider==="apple"&&!config.appleEnabled)throw new CloudNotificationsError(503,"apple_unavailable");
  };
  const sendVerification=async(user:User,language:string)=>{
    await setLanguageCode(auth,language);
    await sendEmailVerification(user);
  };
  const reauthenticatePassword=async(uid:string,password:string)=>{
    const email=requireUser(uid).email;
    if(!email)throw new CloudNotificationsError(401,"invalid_auth");
    const result=await reauthenticateWithCredential(requireUser(uid),EmailAuthProvider.credential(email,password));
    if(result.user.uid!==uid)throw new CloudNotificationsError(401,"account_changed");
  };
  return {
    current,refresh,
    async signInWithEmail(email:string,password:string){
      if(auth.currentUser)throw new CloudNotificationsError(409,"account_changed");
      try{
        const result=await signInWithEmailAndPassword(auth,email,password);
        return snapshot(requireUser(result.user.uid))!;
      }catch(error){emailError(error);}
    },
    async signUpWithEmail(email:string,password:string,language:string){
      if(auth.currentUser)throw new CloudNotificationsError(409,"account_changed");
      try{
        const result=await createUserWithEmailAndPassword(auth,email,password);
        // The account now exists; the verification screen offers a resend.
        await sendVerification(result.user,language).catch(()=>undefined);
        return snapshot(requireUser(result.user.uid))!;
      }catch(error){emailError(error);}
    },
    async resetPassword(email:string,language:string){
      try{await setLanguageCode(auth,language);await sendPasswordResetEmail(auth,email);}
      catch(error){
        // Do not reveal whether an address is registered.
        if(code(error)!=="auth/user-not-found")emailError(error);
      }
    },
    async resendVerification(uid:string,language:string){
      try{await sendVerification(requireUser(uid),language);}catch(error){emailError(error);}
    },
    async confirmEmail(uid:string){
      const user=await refresh(uid);
      if(user.unverifiedEmail!==undefined)throw new CloudNotificationsError(401,"email_unverified");
      // The cached token still says the address is unverified.
      try{await getIdToken(requireUser(uid),true);}catch(error){authError(error);}
      return user;
    },
    // An unverified account was never accepted by the service, so it holds no cloud data.
    async deleteUnverified(uid:string,password:string){
      const user=await refresh(uid);
      if(user.unverifiedEmail===undefined)throw new CloudNotificationsError(409,"account_changed");
      try{await reauthenticatePassword(uid,password);await deleteUser(requireUser(uid));}
      catch(error){emailError(error);}
    },
    subscribe:(listener:(user:IdentityUser|null)=>void)=>onAuthStateChanged(auth,user=>listener(snapshot(user))),
    async token(uid:string,force:boolean){
      try{
        const token=await getIdToken(requireUser(uid),force);
        requireUser(uid);return token;
      }catch(error){authError(error);}
    },
    async signIn(provider:SignInProvider){
      if(auth.currentUser)throw new CloudNotificationsError(409,"account_changed");
      requireProvider(provider);
      try{
        const result=provider==="google"?await signInWithCredential(auth,await googleCredential()):
          Platform.OS==="ios"?await signInWithCredential(auth,(await appleCredential()).credential):
            await signInWithPopup(auth,appleProvider() as unknown as AuthProvider);
        return snapshot(requireUser(result.user.uid))!;
      }catch(error){authError(error);}
    },
    async link(uid:string,provider:SignInProvider){
      requireProvider(provider);
      try{
        const fresh=await refresh(uid);
        if(fresh.providers.includes(provider))return fresh;
        const result=provider==="google"?await googleCredential().then(credential=>linkWithCredential(requireUser(uid),credential)):
          Platform.OS==="ios"?await appleCredential().then(({credential})=>linkWithCredential(requireUser(uid),credential)):
            await linkWithPopup(requireUser(uid),appleProvider() as unknown as AuthProvider);
        if(result.user.uid!==uid)throw new CloudNotificationsError(401,"account_changed");
        return snapshot(requireUser(uid))!;
      }catch(error){authError(error);}
    },
    async reauthenticateForDeletion(uid:string,password?:string){
      try{
        const fresh=await refresh(uid);
        if(fresh.providers.includes("apple")){
          if(Platform.OS!=="ios"||!config.appleEnabled){
            if(!config.deletionUrl)throw new CloudNotificationsError(400,"web_deletion_required");
            return "web_required" as const;
          }
          const {credential,authorizationCode}=await appleCredential();
          const result=await reauthenticateWithCredential(requireUser(uid),credential);
          if(result.user.uid!==uid||!authorizationCode)throw new CloudNotificationsError(401,"reauthentication_required");
          requireUser(uid);
          // Android revokeToken is a no-op, so never call it there.
          await revokeToken(auth,authorizationCode);
        }else if(fresh.providers.includes("google")){
          const credential=await googleCredential();
          const result=await reauthenticateWithCredential(requireUser(uid),credential);
          if(result.user.uid!==uid)throw new CloudNotificationsError(401,"account_changed");
        }else{
          if(!password)return "password_required" as const;
          await reauthenticatePassword(uid,password);
        }
        await getIdToken(requireUser(uid),true);
        requireUser(uid);
        return "ready" as const;
      }catch(error){emailError(error);}
    },
    async signOut(uid:string){
      requireUser(uid);
      await signOut(auth);
      // Clear the Google account selector cache, not the user's Google account.
      await GoogleSignin.signOut().catch(()=>undefined);
    }
  };
}
export type CloudIdentity=ReturnType<typeof openCloudIdentity>;
