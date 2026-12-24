import {beforeEach,describe,expect,it,vi} from "vitest";

const sdk=vi.hoisted(()=>{
  type FixtureUser={uid:string;providerData:{providerId:string}[]};
  const auth:{currentUser:FixtureUser|null}={currentUser:null};
  type Fn=(...args:unknown[])=>unknown;
  const email:{signIn?:Fn;signUp?:Fn;verify?:Fn;reset?:Fn;remove?:Fn}={};
  const platform={OS:"android"};
  return {auth,platform,email,makeUser:(uid:string,providers:string[])=>({uid,providerData:providers.map(providerId=>({providerId}))}),
    reload:vi.fn<(user:FixtureUser)=>Promise<void>>(),
    getIdToken:vi.fn(async(_user:FixtureUser,_force:boolean)=>"fixture-token"),
    reauthenticate:vi.fn(async(user:FixtureUser,_credential:unknown)=>({user})),
    link:vi.fn(),linkPopup:vi.fn(),revoke:vi.fn(async()=>undefined),signOut:vi.fn(),
    googleSignIn:vi.fn(async()=>({type:"success",data:{idToken:"google-token"}})),
    appleSignIn:vi.fn(async()=>({identityToken:"apple-token",authorizationCode:"apple-code"}))};
});
vi.mock("react-native",()=>({Platform:sdk.platform}));
vi.mock("@react-native-firebase/app",()=>({getApp:()=>({options:{projectId:"fixture"}})}));
vi.mock("@react-native-firebase/auth",()=>({
  getAuth:()=>sdk.auth,reload:sdk.reload,getIdToken:sdk.getIdToken,
  onAuthStateChanged:vi.fn(),signInWithCredential:vi.fn(),signInWithPopup:vi.fn(),
  linkWithCredential:sdk.link,linkWithPopup:sdk.linkPopup,
  reauthenticateWithCredential:sdk.reauthenticate,revokeToken:sdk.revoke,signOut:sdk.signOut,
  setLanguageCode:vi.fn(),
  signInWithEmailAndPassword:(...a:unknown[])=>sdk.email.signIn!(...a),
  createUserWithEmailAndPassword:(...a:unknown[])=>sdk.email.signUp!(...a),
  sendEmailVerification:(...a:unknown[])=>sdk.email.verify!(...a),
  sendPasswordResetEmail:(...a:unknown[])=>sdk.email.reset!(...a),
  deleteUser:(...a:unknown[])=>sdk.email.remove!(...a),
  EmailAuthProvider:{credential:(email:string,password:string)=>({provider:"password",email,password})},
  GoogleAuthProvider:{credential:(token:string)=>({provider:"google",token})},
  OAuthProvider:class {addScope(){} credential(input:unknown){return {provider:"apple",input};}}
}));
vi.mock("@react-native-google-signin/google-signin",()=>({
  GoogleSignin:{configure:vi.fn(),hasPlayServices:vi.fn(async()=>true),signIn:sdk.googleSignIn,signOut:vi.fn()},
  isSuccessResponse:(response:{type:string})=>response.type==="success"
}));
vi.mock("expo-apple-authentication",()=>({
  isAvailableAsync:vi.fn(async()=>true),signInAsync:sdk.appleSignIn,AppleAuthenticationScope:{FULL_NAME:0,EMAIL:1}
}));
vi.mock("expo-crypto",()=>({
  randomUUID:()=>"fixture",digestStringAsync:vi.fn(async()=>"nonce-hash"),CryptoDigestAlgorithm:{SHA256:"SHA-256"}
}));
import {openCloudIdentity} from "../src/state/cloudIdentity";

const config={projectId:"fixture",googleClientId:"fixture",appleEnabled:true,deletionUrl:"https://example.test/delete-account/"};
const linked=()=>sdk.makeUser("uid-a",["google.com","apple.com"]);
const googleOnly=()=>sdk.makeUser("uid-a",["google.com"]);
beforeEach(()=>{
  vi.clearAllMocks();
  sdk.platform.OS="android";sdk.auth.currentUser=googleOnly();
  sdk.reload.mockReset().mockImplementation(async()=>{sdk.auth.currentUser=linked();});
  sdk.googleSignIn.mockReset().mockResolvedValue({type:"success",data:{idToken:"google-token"}});
  sdk.appleSignIn.mockReset().mockResolvedValue({identityToken:"apple-token",authorizationCode:"apple-code"});
});
describe("Firebase provider refresh and deletion",()=>{
  it("reads the replacement SDK user after reload without signing out or refreshing session identity",async()=>{
    const api=openCloudIdentity(config),cached=sdk.auth.currentUser;
    expect(api.current()?.providers).toEqual(["google"]);
    expect(await api.refresh("uid-a")).toEqual({uid:"uid-a",providers:["google","apple"]});
    expect(sdk.reload).toHaveBeenCalledExactlyOnceWith(cached);
    expect(sdk.auth.currentUser).not.toBe(cached);
    expect(sdk.signOut).not.toHaveBeenCalled();
  });
  it("routes an Android account linked to Apple on another device to Web without native reauthentication",async()=>{
    const api=openCloudIdentity(config);
    expect(await api.reauthenticateForDeletion("uid-a")).toBe("web_required");
    expect(api.current()?.providers).toEqual(["google","apple"]);
    expect(sdk.googleSignIn).not.toHaveBeenCalled();
    expect(sdk.appleSignIn).not.toHaveBeenCalled();
    expect(sdk.reauthenticate).not.toHaveBeenCalled();
    expect(sdk.revoke).not.toHaveBeenCalled();
    expect(sdk.getIdToken).not.toHaveBeenCalled();
  });
  it("uses native Google reauthentication when the authoritative account has no Apple link",async()=>{
    sdk.auth.currentUser=linked();
    sdk.reload.mockImplementation(async()=>{sdk.auth.currentUser=googleOnly();});
    expect(await openCloudIdentity(config).reauthenticateForDeletion("uid-a")).toBe("ready");
    expect(sdk.reauthenticate).toHaveBeenCalledExactlyOnceWith(sdk.auth.currentUser,{provider:"google",token:"google-token"});
    expect(sdk.getIdToken).toHaveBeenCalledExactlyOnceWith(sdk.auth.currentUser,true);
    expect(sdk.revoke).not.toHaveBeenCalled();
  });
  it("fails closed on a network error without using the stale provider list",async()=>{
    sdk.reload.mockRejectedValueOnce({code:"auth/network-request-failed"});
    await expect(openCloudIdentity(config).reauthenticateForDeletion("uid-a")).rejects.toMatchObject({code:"auth/network-request-failed"});
    expect(sdk.googleSignIn).not.toHaveBeenCalled();
    expect(sdk.reauthenticate).not.toHaveBeenCalled();
  });
  it("rejects an account change during the server refresh",async()=>{
    sdk.reload.mockImplementation(async()=>{sdk.auth.currentUser=sdk.makeUser("uid-b",["google.com"]);});
    await expect(openCloudIdentity(config).reauthenticateForDeletion("uid-a")).rejects.toMatchObject({code:"account_changed"});
    expect(sdk.googleSignIn).not.toHaveBeenCalled();
    expect(sdk.reauthenticate).not.toHaveBeenCalled();
  });
  it("does not start native reauthentication if the account changes during the Google credential prompt",async()=>{
    sdk.reload.mockImplementation(async()=>{sdk.auth.currentUser=googleOnly();});
    sdk.googleSignIn.mockImplementationOnce(async()=>{
      sdk.auth.currentUser=sdk.makeUser("uid-b",["google.com"]);
      return {type:"success",data:{idToken:"google-token"}};
    });
    await expect(openCloudIdentity(config).reauthenticateForDeletion("uid-a")).rejects.toMatchObject({code:"account_changed"});
    expect(sdk.reauthenticate).not.toHaveBeenCalled();
  });
  it("uses Apple reauthentication and revocation on iOS when the refreshed account is Apple-linked",async()=>{
    sdk.platform.OS="ios";
    expect(await openCloudIdentity(config).reauthenticateForDeletion("uid-a")).toBe("ready");
    expect(sdk.appleSignIn).toHaveBeenCalledTimes(1);
    expect(sdk.reauthenticate).toHaveBeenCalledTimes(1);
    expect(sdk.revoke).toHaveBeenCalledExactlyOnceWith(sdk.auth,"apple-code");
    expect(sdk.getIdToken).toHaveBeenCalledExactlyOnceWith(sdk.auth.currentUser,true);
    expect(sdk.reauthenticate.mock.invocationCallOrder[0]).toBeLessThan(sdk.revoke.mock.invocationCallOrder[0]);
    expect(sdk.revoke.mock.invocationCallOrder[0]).toBeLessThan(sdk.getIdToken.mock.invocationCallOrder[0]);
    expect(sdk.googleSignIn).not.toHaveBeenCalled();
  });
  it("requires a configured Web deletion URL rather than falling back to Google on Android",async()=>{
    await expect(openCloudIdentity({...config,deletionUrl:null}).reauthenticateForDeletion("uid-a")).rejects.toMatchObject({code:"web_deletion_required"});
    expect(sdk.reauthenticate).not.toHaveBeenCalled();
  });
  it("avoids a duplicate link when another device has already linked the provider",async()=>{
    expect(await openCloudIdentity(config).link("uid-a","apple")).toEqual({uid:"uid-a",providers:["google","apple"]});
    expect(sdk.link).not.toHaveBeenCalled();
    expect(sdk.linkPopup).not.toHaveBeenCalled();
  });
});

const passwordUser=(emailVerified:boolean)=>({...sdk.makeUser("uid-p",["password"]),email:"a@example.test",emailVerified});
describe("email and password accounts",()=>{
  beforeEach(()=>{
    sdk.email.signIn=vi.fn();sdk.email.verify=vi.fn(async()=>undefined);sdk.email.reset=vi.fn(async()=>undefined);
    sdk.email.remove=vi.fn(async()=>{sdk.auth.currentUser=null;});
    sdk.email.signUp=vi.fn(async()=>{const user=passwordUser(false);sdk.auth.currentUser=user;return {user};});
    sdk.reload.mockReset().mockResolvedValue(undefined);
  });
  it("marks a new account unverified and sends the verification mail",async()=>{
    sdk.auth.currentUser=null;
    const user=await openCloudIdentity(config).signUpWithEmail("a@example.test","long-password","en");
    expect(user).toEqual({uid:"uid-p",providers:["password"],unverifiedEmail:"a@example.test"});
    expect(sdk.email.verify).toHaveBeenCalledTimes(1);
  });
  it("refreshes the token only after the address is verified",async()=>{
    sdk.auth.currentUser=passwordUser(false);
    const api=openCloudIdentity(config);
    await expect(api.confirmEmail("uid-p")).rejects.toMatchObject({code:"email_unverified"});
    expect(sdk.getIdToken).not.toHaveBeenCalled();
    sdk.reload.mockImplementation(async()=>{sdk.auth.currentUser=passwordUser(true);});
    expect(await api.confirmEmail("uid-p")).toEqual({uid:"uid-p",providers:["password"]});
    expect(sdk.getIdToken).toHaveBeenCalledExactlyOnceWith(sdk.auth.currentUser,true);
  });
  it("asks for the password before deleting, then reauthenticates with it",async()=>{
    sdk.auth.currentUser=passwordUser(true);
    const api=openCloudIdentity(config);
    expect(await api.reauthenticateForDeletion("uid-p")).toBe("password_required");
    expect(sdk.reauthenticate).not.toHaveBeenCalled();
    expect(await api.reauthenticateForDeletion("uid-p","long-password")).toBe("ready");
    expect(sdk.reauthenticate).toHaveBeenCalledExactlyOnceWith(sdk.auth.currentUser,{provider:"password",email:"a@example.test",password:"long-password"});
  });
  it("deletes only an unverified account directly",async()=>{
    sdk.auth.currentUser=passwordUser(true);
    await expect(openCloudIdentity(config).deleteUnverified("uid-p","long-password")).rejects.toMatchObject({code:"account_changed"});
    expect(sdk.email.remove).not.toHaveBeenCalled();
    sdk.auth.currentUser=passwordUser(false);
    await openCloudIdentity(config).deleteUnverified("uid-p","long-password");
    expect(sdk.email.remove).toHaveBeenCalledTimes(1);
  });
  it("does not reveal whether an address is registered",async()=>{
    sdk.email.reset=vi.fn(async()=>{throw {code:"auth/user-not-found"};});
    await expect(openCloudIdentity(config).resetPassword("a@example.test","en")).resolves.toBeUndefined();
    sdk.auth.currentUser=null;
    sdk.email.signIn=vi.fn(async()=>{throw {code:"auth/invalid-credential"};});
    await expect(openCloudIdentity(config).signInWithEmail("a@example.test","x")).rejects.toMatchObject({code:"invalid_credentials"});
  });
});
