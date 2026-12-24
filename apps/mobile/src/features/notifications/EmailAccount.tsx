import React,{useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,ScrollView,StyleSheet,Text,TextInput,View} from "react-native";
import {useCloudAccount} from "../../state/cloudAccount";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {messageFor} from "./connectMessages";

const MIN_PASSWORD_LENGTH=8;

function useAction(){
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const lock=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const run=async(action:()=>Promise<void>,done="")=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{await action();if(alive.current)setNotice(done);}
    catch(e){if(alive.current)setError(messageFor(e,L));}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  };
  return {L,language:locale==="ja"?"ja":"en",busy,error,notice,run,setError};
}

function Field(props:React.ComponentProps<typeof TextInput>&{label:string}){
  const {theme:{colors,radius}}=useTheme(),{label,...input}=props;
  return <TextInput accessibilityLabel={label} placeholder={label} placeholderTextColor={colors.fg.muted}
    autoCapitalize="none" autoCorrect={false}
    style={[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.md}]} {...input}/>;
}

function Button({label,onPress,disabled,tone="link"}:{label:string;onPress:()=>void;disabled:boolean;tone?:"primary"|"link"|"danger"}){
  const {theme:{colors,radius}}=useTheme();
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
    style={[styles.button,tone==="primary"?{borderWidth:1,borderColor:colors.border.default,borderRadius:radius.md}:null,{opacity:disabled?0.5:1}]}>
    <Text style={{fontWeight:"600",color:tone==="primary"?colors.fg.primary:tone==="danger"?colors.status.danger:colors.accent.text}}>{label}</Text>
  </Pressable>;
}

function Status({busy,error,notice}:{busy:boolean;error:string;notice:string}){
  const {theme:{colors}}=useTheme();
  return <>
    {busy?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {error?<Text accessibilityRole="alert" style={{color:colors.status.danger,fontSize:13}}>{error}</Text>:null}
    {notice?<Text accessibilityRole="alert" style={{color:colors.fg.secondary,fontSize:13}}>{notice}</Text>:null}
  </>;
}

/** Re-entry of the password before a password-only account is deleted. */
export function PasswordConfirm({busy,onConfirm}:{busy:boolean;onConfirm:(password:string)=>void}){
  const {theme:{colors}}=useTheme(),{locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [password,setPassword]=useState("");
  return <View style={{gap:8}}>
    <Text style={{color:colors.fg.secondary,fontSize:13}}>{L("削除するにはパスワードを入力してください。","Enter your password to delete the account.")}</Text>
    <Field label={L("パスワード","Password")} secureTextEntry textContentType="password" autoComplete="current-password" value={password} onChangeText={setPassword}/>
    <Button tone="danger" disabled={busy||!password} label={L("削除する","Delete account")} onPress={()=>onConfirm(password)}/>
  </View>;
}

export function EmailSignIn(){
  const {signInWithEmail,signUpWithEmail,resetPassword}=useCloudAccount();
  const {L,language,busy,error,notice,run,setError}=useAction();
  const [open,setOpen]=useState(false),[creating,setCreating]=useState(false);
  const [email,setEmail]=useState(""),[password,setPassword]=useState("");
  if(!open)return <Button tone="primary" disabled={false} label={L("メールアドレスで続ける","Continue with email")} onPress={()=>setOpen(true)}/>;
  const address=email.trim();
  const submit=()=>{
    if(creating&&password.length<MIN_PASSWORD_LENGTH){setError(L("パスワードは8文字以上にしてください。","Use a password of at least 8 characters."));return;}
    void run(()=>creating?signUpWithEmail(address,password,language):signInWithEmail(address,password));
  };
  return <View style={{gap:8}}>
    <Field label={L("メールアドレス","Email")} keyboardType="email-address" textContentType="emailAddress" autoComplete="email" value={email} onChangeText={setEmail}/>
    <Field label={L("パスワード","Password")} secureTextEntry textContentType={creating?"newPassword":"password"} autoComplete={creating?"new-password":"current-password"} value={password} onChangeText={setPassword}/>
    <Button tone="primary" disabled={busy||!address||!password} label={creating?L("登録する","Create account"):L("ログイン","Sign in")} onPress={submit}/>
    <Button disabled={busy} label={creating?L("登録済みの方はログイン","Already registered? Sign in"):L("新しく登録する","Create a new account")} onPress={()=>{setCreating(!creating);setError("");}}/>
    {!creating?<Button disabled={busy||!address} label={L("パスワードを再設定","Reset password")}
      onPress={()=>void run(()=>resetPassword(address,language),L("登録があれば、再設定のメールが届きます。","If the address is registered, a reset email is on its way."))}/>:null}
    <Status busy={busy} error={error} notice={notice}/>
  </View>;
}

export function VerifyEmail(){
  const {unverifiedEmail,confirmEmail,resendVerification,leaveUnverified}=useCloudAccount();
  const {L,language,busy,error,notice,run}=useAction();
  const {theme:{colors}}=useTheme();
  const [askPassword,setAskPassword]=useState(false);
  const remove=()=>Alert.alert(L("アカウントを削除","Delete account"),L("未確認のアカウントを削除します。","Delete this unverified account."),[
    {text:L("キャンセル","Cancel"),style:"cancel"},{text:L("削除","Delete"),style:"destructive",onPress:()=>setAskPassword(true)}
  ]);
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
    <Text accessibilityRole="header" style={{fontSize:18,fontWeight:"700",color:colors.fg.primary}}>{L("メールアドレスを確認してください","Verify your email")}</Text>
    <Text style={{color:colors.fg.secondary,lineHeight:21}}>{L(unverifiedEmail+" に送ったメールのリンクを開いてから、下のボタンを押してください。","Open the link sent to "+unverifiedEmail+", then tap the button below.")}</Text>
    <Button tone="primary" disabled={busy} label={L("確認しました","I have verified")} onPress={()=>void run(confirmEmail)}/>
    <Button disabled={busy} label={L("確認メールを再送","Resend email")} onPress={()=>void run(()=>resendVerification(language),L("確認メールを送りました。","Verification email sent."))}/>
    <Button disabled={busy} label={L("ログアウト","Sign out")} onPress={()=>void run(()=>leaveUnverified())}/>
    <Button tone="danger" disabled={busy} label={L("アカウントを削除","Delete account")} onPress={remove}/>
    {askPassword?<PasswordConfirm busy={busy} onConfirm={password=>void run(()=>leaveUnverified(password))}/>:null}
    <Status busy={busy} error={error} notice={notice}/>
  </ScrollView>;
}

const styles=StyleSheet.create({
  content:{width:"100%",maxWidth:560,alignSelf:"center",padding:16,paddingBottom:32,gap:12},
  input:{minHeight:48,borderWidth:1,paddingHorizontal:14,fontSize:15},
  button:{minHeight:48,justifyContent:"center",alignItems:"center"}
});
