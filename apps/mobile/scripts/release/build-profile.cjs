// One target owns every public native and runtime setting. No independent
// environment flags, file overrides, or cloud settings from dotenv.
const fs=require("node:fs");
const path=require("node:path");
const {isDeepStrictEqual}=require("node:util");
const mobileRoot=path.resolve(__dirname,"../..");
const app=require("../../app.json").expo;
const releaseTargets=["production","internal"];
const targets={
  local:{qa:true},
  "cloud-qa":{qa:true,environment:"staging"},
  production:{environment:"production",store:true},
  // Same identity and services as production; also shows features held back from the store.
  internal:{environment:"production",store:true}
};
const environmentFields=["firebaseProjectId","cloudOrigin","webOrigin"];
function invariant(ok,message){if(!ok)throw new Error(message);}
function json(file,label){
  try{return JSON.parse(fs.readFileSync(file,"utf8"));}
  catch{throw new Error("Missing or invalid "+label);}
}
function plist(file){
  try{return require("@expo/plist").default.parse(fs.readFileSync(file,"utf8"));}
  catch{throw new Error("Missing or invalid iOS Firebase configuration.");}
}
function exactKeys(value,fields){
  return value&&typeof value==="object"&&!Array.isArray(value)&&
    isDeepStrictEqual(Object.keys(value).sort(),[...fields].sort());
}
function httpsOrigin(value){
  try{const url=new URL(value);return url.protocol==="https:"&&url.origin===value;}
  catch{return false;}
}
function environmentConfig(root,environment){
  const registry=json(path.join(root,".release-config/environments.json"),"environment registry");
  invariant(exactKeys(registry,["expoProjectId","staging","production"])&&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(registry.expoProjectId),
    "Registry must contain one shared Expo project and staging and production (null until provisioned).");
  for(const name of ["staging","production"]){
    const entry=registry[name];
    if(entry===null)continue;
    invariant(exactKeys(entry,environmentFields)&&/^[a-z][a-z0-9-]{4,29}$/.test(entry.firebaseProjectId)&&
      httpsOrigin(entry.cloudOrigin)&&httpsOrigin(entry.webOrigin),
      "Incomplete "+name+" environment identity.");
  }
  if(registry.staging&&registry.production){
    for(const field of environmentFields)invariant(registry.staging[field].toLowerCase()!==registry.production[field].toLowerCase(),
      "Staging and production must own distinct "+field+".");
  }
  invariant(registry[environment],environment+" is not provisioned.");
  return {...registry[environment],expoProjectId:registry.expoProjectId};
}
function loadProfile(target=process.env.NEXUS_BUILD_TARGET??"local",root=mobileRoot){
  invariant(Object.hasOwn(targets,target),"Unknown mobile build target.");
  const {qa=false,environment,store=false}=targets[target];
  const profile={target,qa,environment:environment??null,connect:null,firebase:null};
  if(!environment)return profile;
  const e=environmentConfig(root,environment);
  // The selected environment and package family fix the SDK file locations.
  const dir=path.join(root,".release-config",environment,qa?"qa":"store");
  const androidPath=path.join(dir,"google-services.json"),iosPath=path.join(dir,"GoogleService-Info.plist");
  const android=json(androidPath,"Android Firebase configuration"),ios=plist(iosPath);
  const androidPackage=app.android.package+(qa?".qa":""),iosBundle=app.ios.bundleIdentifier+(qa?".qa":"");
  invariant(android.project_info?.project_id===e.firebaseProjectId&&ios.PROJECT_ID===e.firebaseProjectId,
    "Firebase SDK files must belong to the selected environment.");
  const matches=(android.client??[]).filter(c=>c.client_info?.android_client_info?.package_name===androidPackage);
  invariant(matches.length===1&&ios.BUNDLE_ID===iosBundle,"Firebase SDK files must match the target app IDs.");
  const client=matches[0],androidAppId=client.client_info.mobilesdk_app_id;
  const webClients=[...new Set((client.oauth_client??[]).filter(x=>x.client_type===3).map(x=>x.client_id))];
  invariant(/^1:\d+:android:[a-f0-9]+$/.test(androidAppId)&&/^1:\d+:ios:[a-f0-9]+$/.test(ios.GOOGLE_APP_ID)&&
    webClients.length===1&&/^[-a-zA-Z0-9]+\.apps\.googleusercontent\.com$/.test(webClients[0])&&
    client.oauth_client.some(x=>x.client_type===1)&&typeof ios.REVERSED_CLIENT_ID==="string"&&ios.REVERSED_CLIENT_ID.length>0,
    "Missing native Firebase/OAuth identity.");
  const billing=store?json(path.join(root,".release-config/store-products.json"),"store catalog"):null;
  if(store)invariant(exactKeys(billing,["iosKey","androidKey"])&&/^appl_[A-Za-z0-9_-]+$/.test(billing.iosKey)&&
    /^goog_[A-Za-z0-9_-]+$/.test(billing.androidKey),"Invalid public store catalog.");
  profile.firebase={androidPath,iosPath,androidAppId,iosAppId:ios.GOOGLE_APP_ID};
  profile.connect={
    origin:e.cloudOrigin,
    auth:{projectId:e.firebaseProjectId,googleClientId:webClients[0],appleEnabled:!qa,
      ...(qa?{}:{deletionUrl:e.webOrigin+"/delete-account/"})},
    pushProjectId:e.expoProjectId,
    ...(store?{billing:{ios:{key:billing.iosKey,productId:"nexus_plus_annual"},
      android:{key:billing.androidKey,productId:"nexus_plus_annual:annual"},
      termsUrl:e.webOrigin+"/terms/",privacyUrl:e.webOrigin+"/privacy/"}}:{})
  };
  return profile;
}
function buildEnvironment(target,env=process.env){
  invariant(releaseTargets.includes(target),"Select production or internal explicitly for a signed release.");
  return {...Object.fromEntries(Object.entries(env).filter(([key])=>!key.startsWith("NEXUS_")&&!key.startsWith("EXPO_PUBLIC_"))),
    NEXUS_BUILD_TARGET:target,EXPO_NO_DOTENV:"1",CI:"1",LANG:"en_US.UTF-8"};
}
function artifactPath(target,platform,root=mobileRoot){
  invariant(releaseTargets.includes(target),"Select production or internal explicitly for a signed release.");
  invariant(platform==="ios"||platform==="android","Select ios or android.");
  return path.join(root,"dist/release",target,platform,platform==="ios"?"Nexus.ipa":"Nexus.aab");
}
function assertConfig(config,profile){
  const suffix=profile.qa?".qa":"";
  invariant(config.ios?.bundleIdentifier===app.ios.bundleIdentifier+suffix&&String(config.ios?.buildNumber)===app.ios.buildNumber&&
    config.android?.package===app.android.package+suffix&&Number(config.android?.versionCode)===app.android.versionCode&&
    config.version===app.version,"Mobile app identity or build version mismatch.");
  invariant(config.extra?.nexusBuildTarget===profile.target&&
    isDeepStrictEqual(config.extra?.nexusConnect??null,profile.connect),"Artifact belongs to another build profile.");
}
module.exports={loadProfile,buildEnvironment,artifactPath,assertConfig,releaseTargets,mobileRoot,app};
