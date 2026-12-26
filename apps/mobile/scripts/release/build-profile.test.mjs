import {afterEach,describe,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {execFileSync,spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import plist from "@expo/plist";
import profileModule from "./build-profile.cjs";
import {verifyAndroid,verifyIos} from "./release-artifact.mjs";
const {loadProfile,buildEnvironment,artifactPath,assertConfig,app}=profileModule;
const require=createRequire(import.meta.url);
const {applyProfile}=require("../../app.config.js");
const homes=[];
afterEach(()=>{vi.unstubAllEnvs();for(const root of homes.splice(0))rmSync(root,{recursive:true,force:true});});
function write(root,name,value){const file=join(root,name);mkdirSync(resolve(file,".."),{recursive:true});writeFileSync(file,typeof value==="string"?value:JSON.stringify(value));}
function fixture({production=true}={}){
  const root=mkdtempSync(join(tmpdir(),"nexus-profile-"));homes.push(root);
  const staging={firebaseProjectId:"fixture-staging",cloudOrigin:"https://staging-api.example.test",webOrigin:"https://staging-web.example.test"};
  const prod={firebaseProjectId:"fixture-production",cloudOrigin:"https://api.example.test",webOrigin:"https://web.example.test"};
  const registry={expoProjectId:"00000000-0000-4000-8000-000000000001",staging,production:production?prod:null};
  write(root,".release-config/environments.json",registry);
  write(root,".release-config/store-products.json",{iosKey:"appl_fixture",androidKey:"goog_fixture"});
  for(const environment of ["staging","production"]){
    const e=registry[environment];
    if(!e)continue;
    for(const family of environment==="staging"?["qa"]:["store"]){
      const suffix=family==="qa"?".qa":"",dir=".release-config/"+environment+"/"+family;
      const number=environment==="staging"?"123":"456";
      write(root,dir+"/google-services.json",{project_info:{project_id:e.firebaseProjectId},client:[{
        client_info:{mobilesdk_app_id:"1:"+number+":android:abc",android_client_info:{package_name:app.android.package+suffix}},
        oauth_client:[{client_type:1,client_id:"native-fixture"},{client_type:3,client_id:environment+".apps.googleusercontent.com"}]
      }]});
      write(root,dir+"/GoogleService-Info.plist",plist.build({PROJECT_ID:e.firebaseProjectId,BUNDLE_ID:app.ios.bundleIdentifier+suffix,
        GOOGLE_APP_ID:"1:"+number+":ios:def",REVERSED_CLIENT_ID:"com.googleusercontent.apps."+environment}));
    }
  }
  return {root,registry};
}
const config=profile=>applyProfile(structuredClone(app),profile);
describe("single mobile build profile",()=>{
  it("keeps local builds cloud-free even with ambient legacy cloud flags",()=>{
    vi.stubEnv("NEXUS_ENABLE_CLOUD_AUTH","true");vi.stubEnv("EXPO_PUBLIC_NEXUS_CLOUD_ORIGIN","https://wrong.test");
    const local=loadProfile("local");
    expect(config(local).extra).toMatchObject({nexusBuildTarget:"local"});
    expect(config(local).extra.nexusConnect).toBeUndefined();
    expect(config(local).ios.bundleIdentifier).toBe(app.ios.bundleIdentifier+".qa");
    expect(config(local).plugins).toContain("./plugins/without-apple-auth-entitlement");
    expect(()=>loadProfile("unknown")).toThrow("Unknown");
  });
  it("derives native SDKs, API, auth and shared Expo from the app identity",()=>{
    const {root,registry}=fixture(),prod=loadProfile("production",root),qa=loadProfile("cloud-qa",root);
    for(const p of [prod,qa]){
      expect(()=>assertConfig(config(p),p)).not.toThrow();
    }
    expect(qa.connect.origin).toBe("https://staging-api.example.test");
    expect(prod.connect.origin).toBe("https://api.example.test");
    expect(qa.connect.auth.googleClientId).toBe("staging.apps.googleusercontent.com");
    expect(prod.connect.auth.googleClientId).toBe("production.apps.googleusercontent.com");
    expect(prod.connect.billing.ios.key).toBe("appl_fixture");
    expect(prod.connect.billing.android.key).toBe("goog_fixture");
    expect(prod.connect.billing.termsUrl).toBe("https://web.example.test/terms/");
    expect(prod.connect.auth.deletionUrl).toBe("https://web.example.test/delete-account/");
    expect(qa.connect.pushProjectId).toBe(registry.expoProjectId);
    expect(prod.connect.pushProjectId).toBe(registry.expoProjectId);
    expect(prod.firebase.iosPath).toContain("/production/store/");
    expect(qa.firebase.iosPath).toContain("/staging/qa/");
    expect(qa.connect.billing).toBeUndefined();
    expect(qa.connect.auth.appleEnabled).toBe(false);
    expect(config(prod).ios.googleServicesFile).toBe(prod.firebase.iosPath);
    expect(config(prod).android.googleServicesFile).toBe(prod.firebase.androidPath);
    expect(config(prod).ios.usesAppleSignIn).toBe(true);
    for(const p of [prod,qa])expect(config(p).plugins).toContainEqual(["expo-notifications",{defaultChannel:"nexus-notifications",icon:"./assets/notification-icon.png"}]);
    expect(config(qa).ios.bundleIdentifier).toBe(app.ios.bundleIdentifier+".qa");
    expect(config(prod).ios.bundleIdentifier).toBe(app.ios.bundleIdentifier);
    expect(config(prod).android.package).toBe(app.android.package);
  });
  it("has no production fallback or environment-specific Expo identity",()=>{
    const {root,registry}=fixture({production:false});
    expect(()=>loadProfile("production",root)).toThrow("not provisioned");
    expect(loadProfile("cloud-qa",root).environment).toBe("staging");
    write(root,".release-config/environments.json",{...registry,production:registry.staging});
    expect(()=>loadProfile("production",root)).toThrow("distinct");
    write(root,".release-config/environments.json",{...registry,staging:{...registry.staging,expoProjectId:registry.expoProjectId}});
    expect(()=>loadProfile("cloud-qa",root)).toThrow("Incomplete");
  });
  it("rejects a staging SDK file copied into production or a formal app ID in staging",()=>{
    const {root,registry}=fixture();
    write(root,".release-config/production/store/GoogleService-Info.plist",plist.build({PROJECT_ID:registry.staging.firebaseProjectId,BUNDLE_ID:app.ios.bundleIdentifier}));
    expect(()=>loadProfile("production",root)).toThrow("selected environment");
    write(root,".release-config/staging/qa/GoogleService-Info.plist",plist.build({PROJECT_ID:registry.staging.firebaseProjectId,BUNDLE_ID:app.ios.bundleIdentifier}));
    expect(()=>loadProfile("cloud-qa",root)).toThrow("target app IDs");
  });
  it("builds internal testing candidates against production under their own artifact path",()=>{
    const {root}=fixture(),production=loadProfile("production",root),internal=loadProfile("internal",root);
    expect(internal.connect).toEqual(production.connect);
    expect(internal.firebase).toEqual(production.firebase);
    expect(artifactPath("internal","android",root)).toBe(join(root,"dist/release/internal/android/Nexus.aab"));
  });
  it("ignores ambient settings and only permits production store artifacts",()=>{
    const {root}=fixture(),env=buildEnvironment("production",{NEXUS_BUILD_TARGET:"cloud-qa",NEXUS_FIREBASE_PROJECT_ID:"wrong",EXPO_PUBLIC_NEXUS_CLOUD_ORIGIN:"wrong",PATH:"/bin"});
    expect(env).toMatchObject({NEXUS_BUILD_TARGET:"production",EXPO_NO_DOTENV:"1",PATH:"/bin"});
    expect(env.NEXUS_FIREBASE_PROJECT_ID).toBeUndefined();expect(env.EXPO_PUBLIC_NEXUS_CLOUD_ORIGIN).toBeUndefined();
    expect(artifactPath("production","ios",root)).toBe(join(root,"dist/release/production/ios/Nexus.ipa"));
    expect(artifactPath("production","android",root)).toBe(join(root,"dist/release/production/android/Nexus.aab"));
    for(const target of ["local","local-qa","cloud-qa","store-qa"]){
      expect(()=>artifactPath(target,"ios",root)).toThrow("production");
      expect(()=>buildEnvironment(target)).toThrow("production");
    }
    expect(()=>loadProfile("store-qa",root)).toThrow("Unknown");
    expect(()=>loadProfile("local-qa",root)).toThrow("Unknown");
    const prod=loadProfile("production",root),obsolete=config(prod);
    obsolete.extra.nexusBuildTarget="store-qa";
    expect(()=>assertConfig(obsolete,prod)).toThrow("another build profile");
  });
  it("reconstructs selection inside the real credential injection boundary",()=>{
    const {root}=fixture();
    writeFileSync(join(root,".env.secret"),"FIXTURE_KEY=synthetic-signing-secret\n",{mode:0o600});
    const cli=resolve(fileURLToPath(new URL(".",import.meta.url)),"../../../../scripts/cli/secrets.mjs");
    const moduleUrl=new URL("./build-profile.cjs",import.meta.url).href;
    const source=`import p from ${JSON.stringify(moduleUrl)};
      if(process.env.NEXUS_BUILD_TARGET||process.env.EXPO_PUBLIC_NEXUS_CLOUD_ORIGIN||process.env.NEXUS_UPLOAD_STORE_PASSWORD!=="synthetic-signing-secret")process.exit(4);
      const env=p.buildEnvironment("production");const release=p.loadProfile(env.NEXUS_BUILD_TARGET,process.argv[1]);
      console.log(JSON.stringify({target:release.target,origin:release.connect.origin}));`;
    const r=spawnSync(process.execPath,[cli,"run","--env","NEXUS_UPLOAD_STORE_PASSWORD=FIXTURE_KEY","--",process.execPath,"--input-type=module","-e",source,root],
      {cwd:root,encoding:"utf8",env:{PATH:process.env.PATH,HOME:root,NEXUS_HOME:root,NEXUS_BUILD_TARGET:"production",EXPO_PUBLIC_NEXUS_CLOUD_ORIGIN:"wrong"}});
    expect(r.stderr).toBe("");expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({target:"production",origin:"https://api.example.test"});
    expect(r.stdout+r.stderr).not.toContain("synthetic-signing-secret");
  });
  it("rejects AABs with wrong native resources and IPAs from another target before signing checks",()=>{
    const {root}=fixture(),prod=loadProfile("production",root);
    const obsolete=config(prod);obsolete.extra.nexusBuildTarget="store-qa";
    const entries={"BundleConfig.pb":"bundle","base/manifest/AndroidManifest.xml":"manifest","base/assets/app.config":JSON.stringify(config(prod)),"base/resources.pb":"missing"};
    for(const [name,value] of Object.entries(entries))write(root,name,value);
    const aab=join(root,"fixture.aab");execFileSync("zip",["-q",aab,...Object.keys(entries)],{cwd:root});
    expect(()=>verifyAndroid(aab,prod)).toThrow("native Firebase resources");
    write(root,"base/assets/app.config",JSON.stringify(obsolete));
    execFileSync("zip",["-q",aab,"base/assets/app.config"],{cwd:root});
    expect(()=>verifyAndroid(aab,prod)).toThrow("another build profile");
    const iosEntries={"Payload/Nexus.app/Info.plist":plist.build({CFBundleIdentifier:app.ios.bundleIdentifier,CFBundleVersion:app.ios.buildNumber,CFBundleShortVersionString:app.version,UIDeviceFamily:[1]}),"Payload/Nexus.app/EXConstants.bundle/app.config":JSON.stringify(obsolete)};
    for(const [name,value] of Object.entries(iosEntries))write(root,name,value);
    const ipa=join(root,"fixture.ipa");execFileSync("zip",["-q",ipa,...Object.keys(iosEntries)],{cwd:root});
    expect(()=>verifyIos(ipa,prod)).toThrow("another build profile");
    write(root,"Payload/Nexus.app/Info.plist",plist.build({CFBundleIdentifier:app.ios.bundleIdentifier,CFBundleVersion:app.ios.buildNumber,CFBundleShortVersionString:app.version,UIDeviceFamily:[1,2]}));
    execFileSync("zip",["-q",ipa,"Payload/Nexus.app/Info.plist"],{cwd:root});
    expect(()=>verifyIos(ipa,prod)).toThrow("supported device families");
  });
});
