import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFileSync,statSync,mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {isDeepStrictEqual} from "node:util";
import {createRequire} from "node:module";
const plist=createRequire(import.meta.url)("@expo/plist").default;
import profileModule from "./build-profile.cjs";
const {assertConfig,artifactPath,app,loadProfile}=profileModule;
const invariant=(ok,message)=>{if(!ok)throw new Error(message);};
const run=(command,args,options={})=>execFileSync(command,args,{maxBuffer:32*1024*1024,...options});
const zip=(file,name)=>run("unzip",["-p",file,name]);
const parsePlist=bytes=>plist.parse((bytes.subarray(0,6).toString()==="bplist"?
  run("plutil",["-convert","xml1","-o","-","-"],{input:bytes}):bytes).toString("utf8"));
const digest=file=>createHash("sha256").update(readFileSync(file)).digest("hex");
export function verifyAndroid(file,profile){
  invariant(file.endsWith(".aab")&&statSync(file).isFile(),"A signed AAB is required.");
  run("unzip",["-tq",file],{stdio:"ignore"});
  const entries=run("unzip",["-Z1",file],{encoding:"utf8"}).split("\n");
  invariant(["BundleConfig.pb","base/manifest/AndroidManifest.xml","base/assets/app.config","base/resources.pb"].every(x=>entries.includes(x)),"Invalid Android App Bundle.");
  assertConfig(JSON.parse(zip(file,"base/assets/app.config")),profile);
  if(profile.firebase){
    const resources=zip(file,"base/resources.pb");
    invariant([profile.firebase.androidAppId,profile.connect.auth.projectId,profile.connect.auth.googleClientId].every(x=>resources.includes(Buffer.from(x))),
      "Android bundle lacks the selected native Firebase resources.");
  }
  const verified=run("jarsigner",["-verify",file],{encoding:"utf8",env:{...process.env,LC_ALL:"C",LANG:"C"}});
  invariant(verified.includes("jar verified."),"AAB signature was not verified.");
  return {sha256:digest(file)};
}
export function verifyIos(file,profile){
  invariant(file.endsWith(".ipa")&&statSync(file).isFile(),"A signed IPA is required.");
  run("unzip",["-tq",file],{stdio:"ignore"});
  const entries=run("unzip",["-Z1",file],{encoding:"utf8"}).split("\n");
  const appEntries=entries.filter(name=>/^Payload\/[^/]+\.app\/Info\.plist$/.test(name));
  invariant(appEntries.length===1,"Expected one iOS app.");
  const base=appEntries[0].replace(/Info\.plist$/,"");
  const info=parsePlist(zip(file,base+"Info.plist"));
  invariant(info.CFBundleIdentifier===app.ios.bundleIdentifier&&String(info.CFBundleVersion)===app.ios.buildNumber&&info.CFBundleShortVersionString===app.version,
    "iOS app identity or build version mismatch.");
  invariant(isDeepStrictEqual(info.UIDeviceFamily,app.ios.supportsTablet?[1,2]:[1]),
    "iOS supported device families differ from app.json.");
  assertConfig(JSON.parse(zip(file,base+"EXConstants.bundle/app.config")),profile);
  const hasFirebase=entries.includes(base+"GoogleService-Info.plist");
  invariant(hasFirebase===Boolean(profile.firebase),"Unexpected native Firebase configuration.");
  if(profile.firebase){
    const native=parsePlist(zip(file,base+"GoogleService-Info.plist"));
    invariant(native.PROJECT_ID===profile.connect.auth.projectId&&native.GOOGLE_APP_ID===profile.firebase.iosAppId&&
      native.BUNDLE_ID===app.ios.bundleIdentifier,"iOS Firebase identity mismatch.");
    // Verify the complete provider file, not just its project label.
    invariant(isDeepStrictEqual(native,parsePlist(readFileSync(profile.firebase.iosPath))),
      "iOS native Firebase file differs from the selected profile.");
  }
  const temp=mkdtempSync(join(tmpdir(),"nexus-ipa-"));
  try{
    run("unzip",["-q",file,"-d",temp]);
    const bundle=join(temp,base);
    run("codesign",["--verify","--deep","--strict",bundle],{stdio:"ignore"});
    const provisioning=parsePlist(run("security",["cms","-D","-i",join(bundle,"embedded.mobileprovision")]));
    const signed=parsePlist(run("codesign",["-d","--entitlements","-","--xml",bundle],{stdio:["ignore","pipe","ignore"]}));
    const identifier=provisioning.Entitlements?.["application-identifier"];
    invariant(typeof identifier==="string"&&identifier.endsWith("."+app.ios.bundleIdentifier)&&
      signed["application-identifier"]===identifier&&provisioning.Entitlements?.["get-task-allow"]===false&&
      !signed["get-task-allow"]&&!provisioning.ProvisionedDevices&&!provisioning.ProvisionsAllDevices&&
      new Date(provisioning.ExpirationDate).getTime()>Date.now(),"Expected valid App Store distribution signing.");
    // Host OAuth uses loopback paste-back. The app must not claim HTTPS callbacks.
    const domains=signed["com.apple.developer.associated-domains"];
    invariant(domains===undefined||(Array.isArray(domains)&&domains.length===0),"Unexpected iOS associated domains.");
    if(profile.connect)invariant(signed["aps-environment"]==="production"&&Array.isArray(signed["com.apple.developer.applesignin"])&&
      signed["com.apple.developer.applesignin"].includes("Default"),"iOS cloud entitlements missing.");
  }finally{rmSync(temp,{recursive:true,force:true});}
  return {sha256:digest(file)};
}
export function verifyRelease(target,platform){
  const file=artifactPath(target,platform),profile=loadProfile(target);
  const result=platform==="ios"?verifyIos(file,profile):verifyAndroid(file,profile);
  return {target,platform,file,...result};
}
