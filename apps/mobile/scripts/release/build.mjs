#!/usr/bin/env node
// This is the only signed build entrypoint. It accepts no configuration or artifact paths.
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,renameSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {dirname,join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {isDeepStrictEqual} from "node:util";
import profileModule from "./build-profile.cjs";
import {verifyAndroid,verifyIos,verifyRelease} from "./release-artifact.mjs";
import {createRequire} from "node:module";
const plist=createRequire(import.meta.url)("@expo/plist").default;
const {loadProfile,buildEnvironment,assertConfig,artifactPath,mobileRoot,app}=profileModule;
const [target,platform,mode,...rest]=process.argv.slice(2);
function fail(message){throw new Error(message);}
function main(){
  if(rest.length||!target||!platform||![undefined,"--check","--verify"].includes(mode))
    fail("Usage: release:build production|internal ios|android [--check|--verify]");
  const file=artifactPath(target,platform);
  if(mode==="--verify"){console.log(JSON.stringify(verifyRelease(target,platform)));return;}
  const profile=loadProfile(target),env=buildEnvironment(target);
  env.ANDROID_HOME=process.env.ANDROID_HOME||resolve(process.env.HOME,"Library/Android/sdk");
  const expo=join(mobileRoot,"node_modules/.bin/expo");
  const run=(command,args,options={})=>execFileSync(command,args,{cwd:mobileRoot,env,stdio:"inherit",...options});
  const generated=JSON.parse(run(expo,["config","--type","public","--json"],{encoding:"utf8",stdio:["ignore","pipe","inherit"],maxBuffer:2*1024*1024}));
  assertConfig(generated,profile);
  if(mode==="--check"){
    console.log(JSON.stringify({target,platform,environment:profile.environment,cloudConfigured:!!profile.connect,publicConfigVerified:true}));
    return;
  }
  const dist=join(mobileRoot,"dist");
  mkdirSync(dist,{recursive:true});
  // Both profiles/platforms share generated native directories. Serialize the
  // entire generation/build/export step, not just signing.
  const lock=join(dist,".native-build-lock");
  try{mkdirSync(lock);}catch{fail("Another native build owns the workspace (or its lock needs inspection).");}
  let temporary;
  try{
    mkdirSync(dirname(file),{recursive:true});
    temporary=mkdtempSync(join(dirname(file),".build-"));
    const output=join(temporary,platform==="ios"?"Nexus.ipa":"Nexus.aab");
    if(platform==="android"){
      const {NEXUS_UPLOAD_KEYSTORE_BASE64:key,NEXUS_UPLOAD_STORE_PASSWORD:password}=process.env;
      if(!key||!password)fail("Android signing credentials are required.");
      const keydir=mkdtempSync(join(tmpdir(),"nexus-upload-"));
      try{
        const keyfile=join(keydir,"upload.p12");
        writeFileSync(keyfile,Buffer.from(key,"base64"),{mode:0o600});
        const buildEnv={...env,NEXUS_ANDROID_RELEASE_SIGNING:"true"};
        run(expo,["prebuild","--platform","android","--clean","--no-install"],{env:buildEnv});
        if(profile.firebase&&!readFileSync(join(mobileRoot,"android/app/google-services.json")).equals(readFileSync(profile.firebase.androidPath)))
          fail("Generated native Android configuration differs from the profile.");
        run("./gradlew",["--no-daemon",":app:bundleRelease"],{cwd:join(mobileRoot,"android"),env:{...buildEnv,NEXUS_UPLOAD_STORE_FILE:keyfile,NEXUS_UPLOAD_STORE_PASSWORD:password}});
        copyFileSync(join(mobileRoot,"android/app/build/outputs/bundle/release/app-release.aab"),output);
      }finally{rmSync(keydir,{recursive:true,force:true});}
    }else{
      const {NEXUS_IOS_PROFILE_NAME:name,NEXUS_IOS_TEAM_ID:team}=process.env;
      if(!name||!team)fail("An App Store signing profile and team are required.");
      const buildEnv={...env,NEXUS_IOS_PROFILE_NAME:name,NEXUS_IOS_TEAM_ID:team};
      const archive=join(temporary,"Nexus.xcarchive");
      run(expo,["prebuild","--platform","ios","--clean","--no-install"],{env:buildEnv});
      run("pod",["install"],{cwd:join(mobileRoot,"ios"),env:buildEnv});
      run("xcodebuild",["-workspace","ios/Nexus.xcworkspace","-scheme","Nexus","-configuration","Release","-destination","generic/platform=iOS","-archivePath",archive,"archive","-quiet"],{env:buildEnv});
      const options=join(temporary,"ExportOptions.plist");
      writeFileSync(options,plist.build({method:"app-store-connect",destination:"export",signingStyle:"manual",teamID:team,
        manageAppVersionAndBuildNumber:false,provisioningProfiles:{[app.ios.bundleIdentifier]:name}}));
      run("xcodebuild",["-exportArchive","-archivePath",archive,"-exportPath",temporary,"-exportOptionsPlist",options],{env:buildEnv});
    }
    const current=loadProfile(target);
    if(!isDeepStrictEqual(profile,current))fail("Build profile changed during the native build.");
    const result=platform==="ios"?verifyIos(output,current):verifyAndroid(output,current);
    renameSync(output,file);
    console.log(JSON.stringify({target,platform,file,...result}));
  }finally{
    if(temporary)rmSync(temporary,{recursive:true,force:true});
    rmSync(lock,{recursive:true,force:true});
  }
}
try{main();}catch(error){console.error("Mobile release failed: "+(error instanceof Error?error.message.split("\n")[0]:"unknown error"));process.exitCode=1;}
