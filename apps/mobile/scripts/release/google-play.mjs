#!/usr/bin/env node
// Android Publisher API, internal testing only. Never prints OAuth tokens or credential values.
import { createSign } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { verifyRelease } from "./release-artifact.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const app = JSON.parse(readFileSync(new URL("../../app.json", import.meta.url), "utf8")).expo;
const packageName = app.android.package;
const versionCode = app.android.versionCode;
const track = "internal";
const origin = "https://androidpublisher.googleapis.com";
const api = origin + "/androidpublisher/v3/applications/" + encodeURIComponent(packageName);
const uploadApi = origin + "/upload/androidpublisher/v3/applications/" + encodeURIComponent(packageName);
const published = "RELEASE_LIFECYCLE_STATE_PUBLISHED";

export function selectBundle(bundles, expectedCode, sha256) {
  const existing = bundles.find(b => Number(b.versionCode) === expectedCode);
  if (!existing) return null;
  if (existing.sha256?.toLowerCase() !== sha256.toLowerCase()) {
    throw new Error("The versionCode is already used by a different bundle; increment it and rebuild.");
  }
  return existing;
}

export function releaseState(releases, expectedCode) {
  return releases.find(r => r.activeArtifacts?.some(a => Number(a.versionCode) === expectedCode))?.releaseLifecycleState ?? null;
}

function assertNoNewerVersion(releases, expectedCode) {
  if (releases.some(r => r.activeArtifacts?.some(a => Number(a.versionCode) > expectedCode))) {
    throw new Error("Internal testing contains a newer versionCode. Refusing to replace it.");
  }
}

function loadCredential(env = process.env) {
  const json = env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  const file = env.GOOGLE_PLAY_SERVICE_ACCOUNT_KEY;
  if (Boolean(json) === Boolean(file)) throw new Error("Set exactly one of GOOGLE_PLAY_SERVICE_ACCOUNT_JSON or GOOGLE_PLAY_SERVICE_ACCOUNT_KEY.");
  let key;
  try { key = JSON.parse(json ?? readFileSync(file, "utf8")); }
  catch { throw new Error("Google Play service account could not be read."); }
  if (key.type !== "service_account" || !key.client_email || !key.private_key) throw new Error("Invalid service account credential.");
  return key;
}

async function getToken() {
  const key = loadCredential();
  const now = Math.floor(Date.now() / 1000);
  const encode = x => Buffer.from(JSON.stringify(x)).toString("base64url");
  const input = encode({alg:"RS256",typ:"JWT"}) + "." + encode({
    iss:key.client_email, scope:"https://www.googleapis.com/auth/androidpublisher",
    aud:"https://oauth2.googleapis.com/token", iat:now, exp:now+3600
  });
  const assertion = input + "." + createSign("RSA-SHA256").update(input).sign(key.private_key).toString("base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method:"POST", body:new URLSearchParams({grant_type:"urn:ietf:params:oauth:grant-type:jwt-bearer",assertion}),
    signal:AbortSignal.timeout(20_000)
  });
  if (!response.ok) throw new Error("Google OAuth token exchange failed: HTTP " + response.status);
  const token = (await response.json()).access_token;
  if (!token) throw new Error("Google OAuth token response omitted the access token.");
  return token;
}

export function createPublisher(token, transport = fetch) {
  async function request(url, {method="GET", json, file, timeout=30_000}={}) {
    const headers = {authorization:"Bearer "+token};
    const options = {method, headers, signal:AbortSignal.timeout(timeout)};
    if (json !== undefined) {
      headers["content-type"]="application/json";
      options.body=JSON.stringify(json);
    }
    if (file) {
      headers["content-type"]="application/octet-stream";
      headers["content-length"]=String(statSync(file).size);
      options.body=createReadStream(file);
      options.duplex="half";
    }
    const response=await transport(url,options);
    const body=await response.text();
    let result={};
    if(body) {
      try { result=JSON.parse(body); }
      catch { if(response.ok)throw new Error("Invalid Google Play API response."); }
    }
    if(!response.ok) {
      const code=typeof result.error?.status==="string"&&/^[A-Z_]+$/.test(result.error.status)?result.error.status:"ERROR";
      // Error bodies and request URLs can include private service information.
      throw new Error("Google Play "+method+" "+url.split("?")[0].split("/").at(-1)+": HTTP "+response.status+" "+code);
    }
    return result;
  }
  const lifecycle=async()=> {
    const body=await request(api+"/tracks/"+track+"/releases");
    return (body.releases??[]).map(r=>({
      releaseName:r.releaseName,track:r.track,releaseLifecycleState:r.releaseLifecycleState,
      activeArtifacts:(r.activeArtifacts??[]).map(a=>({versionCode:a.versionCode}))
    }));
  };
  const discard=async edit=>request(edit,{method:"DELETE"});
  const annualUrl=api+"/subscriptions/nexus_plus_annual";
  const annual=async()=>{
    const data=await request(annualUrl);
    if(data.productId!=="nexus_plus_annual"||data.packageName!==packageName||!Array.isArray(data.listings))throw new Error("Annual subscription identity or listings mismatch");
    return data;
  };
  return {
    lifecycle,
    async subscriptionStatus(){
      const data=await annual();
      return {packageName:data.packageName,productId:data.productId,listings:data.listings,basePlans:data.basePlans?.map(p=>({basePlanId:p.basePlanId,state:p.state,autoRenewingBasePlanType:p.autoRenewingBasePlanType}))};
    },
    // Metadata-only PATCH: never change base plans, prices or availability.
    async renameSubscription(){
      const before=await annual();
      if(!before.listings.length||before.listings.some(l=>!["Nexus Plus","Nexus Connect"].includes(l.title)))
        throw new Error("Unexpected existing subscription listing");
      const listings=before.listings.map(l=>({...l,title:"Nexus Connect"}));
      const en=listings.find(l=>l.languageCode==="en-US");
      if(!en)throw new Error("Missing US English listing");
      en.description="Push notifications, 30-day notification history, and synced read status.";
      const ja=listings.find(l=>l.languageCode==="ja-JP");
      if(ja)ja.description="作業のプッシュ通知、30日間の通知履歴、端末間の既読同期";
      else listings.push({languageCode:"ja-JP",title:"Nexus Connect",description:"作業のプッシュ通知、30日間の通知履歴、端末間の既読同期"});
      if(!isDeepStrictEqual(before.listings,listings)){
        // The API requires the current regions version even for listing-only changes.
        const quote=await request(api+"/pricing:convertRegionPrices",{method:"POST",json:{price:{currencyCode:"USD",units:"1"}}});
        const version=quote.regionVersion?.version;
        if(!version)throw new Error("Could not obtain the current regions version");
        const query=new URLSearchParams({updateMask:"listings","regionsVersion.version":version,allowMissing:"false"});
        await request(annualUrl+"?"+query,{method:"PATCH",json:{packageName:before.packageName,productId:before.productId,listings}});
      }
      const after=await annual();
      const sorted=l=>[...l].sort((a,b)=>a.languageCode.localeCompare(b.languageCode));
      if(!isDeepStrictEqual(sorted(after.listings),sorted(listings)))throw new Error("Listing read-back mismatch");
      const {listings:oldListings,...oldContract}=before;
      const {listings:newListings,...newContract}=after;
      if(!isDeepStrictEqual(oldContract,newContract))throw new Error("Non-listing subscription metadata differs; inspect before retrying");
      return {verified:true,packageName:after.packageName,productId:after.productId,listings:after.listings,contractUnchanged:true};
    },
    async publish({file,code,sha256,notes,name}) {
      const before=await lifecycle();
      assertNoNewerVersion(before,code);
      const alreadyPublished=releaseState(before,code)===published;
      const created=await request(api+"/edits",{method:"POST",json:{}});
      if(!created.id)throw new Error("Google Play did not return an edit ID.");
      const edit=api+"/edits/"+encodeURIComponent(created.id);
      let commitAttempted=false;
      try {
        const current=await request(edit+"/tracks/"+track);
        if((current.releases??[]).some(r=>r.versionCodes?.some(c=>Number(c)>code)))throw new Error("Internal track contains a newer versionCode.");
        const bundles=(await request(edit+"/bundles")).bundles??[];
        let bundle=selectBundle(bundles,code,sha256);
        if(alreadyPublished){
          if(!bundle)throw new Error("Published version is missing its matching bundle; inspect the store before retrying.");
          await discard(edit);
          return {result:"already_published",bundle:{versionCode:bundle.versionCode,sha256:bundle.sha256,reused:true},releases:before};
        }
        const reused=Boolean(bundle);
        if(!bundle)bundle=await request(uploadApi+"/edits/"+encodeURIComponent(created.id)+"/bundles?uploadType=media",{method:"POST",file,timeout:240_000});
        if(Number(bundle.versionCode)!==code||bundle.sha256?.toLowerCase()!==sha256.toLowerCase())throw new Error("Google Play uploaded bundle metadata does not match the expected artifact.");
        const release={name,status:"completed",versionCodes:[String(code)],releaseNotes:[{language:"en-US",text:notes}]};
        const updated=await request(edit+"/tracks/"+track,{method:"PUT",json:{track,releases:[release]}});
        if(updated.track!==track||!(updated.releases??[]).some(r=>r.status==="completed"&&r.versionCodes?.some(c=>Number(c)===code)))throw new Error("Track update did not match the requested Internal testing release.");
        await request(edit+":validate",{method:"POST",json:{}});
        commitAttempted=true;
        await request(edit+":commit",{method:"POST",json:{}});
        const after=await lifecycle();
        return {result:releaseState(after,code)===published?"published":"committed_publication_pending",bundle:{versionCode:bundle.versionCode,sha256:bundle.sha256,reused},releases:after};
      } catch(error) {
        if(!commitAttempted)await discard(edit).catch(()=>undefined);
        // A lost commit response must be reconciled by status, never retried blindly.
        if(commitAttempted) {
          const after=await lifecycle().catch(()=>null);
          if(after&&releaseState(after,code)===published)return {result:"published_after_reconciliation",releases:after};
          throw new Error("Commit or post-commit verification could not be confirmed. Run play:status before retrying. "+error.message);
        }
        throw error;
      }
    }
  };
}

function argsFrom(argv) {
  const [command,...rest]=argv;
  const flags={};
  for(let i=0;i<rest.length;i+=2) {
    const key=rest[i],value=rest[i+1];
    if(!["--notes","--target"].includes(key)||!value||value.startsWith("--")||key in flags)throw new Error("Invalid argument: use --target and --notes.");
    flags[key]=value;
  }
  return {command,flags};
}

async function main() {
  const {command,flags}=argsFrom(process.argv.slice(2));
  if(!command||command==="--help"||command==="help"){
    console.log("Usage: node scripts/release/google-play.mjs status | subscription-status | rename-subscription | publish-internal --target production|internal --notes \"English release notes\"\nCredentials: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON or GOOGLE_PLAY_SERVICE_ACCOUNT_KEY. The package and versionCode are read from app.json; no production track operation is provided.");
    return;
  }
  if(!["status","subscription-status","rename-subscription","publish-internal"].includes(command))throw new Error("Unknown Google Play command.");
  if(command!=="publish-internal"&&Object.keys(flags).length)throw new Error("status does not accept options.");
  if(command==="publish-internal"&&(!flags["--target"]||!flags["--notes"]?.trim()||flags["--notes"].length>500))throw new Error("publish-internal requires a target and nonempty release notes (maximum 500 characters).");
  if(command==="status") {
    const releases=await createPublisher(await getToken()).lifecycle();
    console.log(JSON.stringify({packageName,track,versionCode,releases},null,2));
    return;
  }
  if(command==="subscription-status") {
    console.log(JSON.stringify(await createPublisher(await getToken()).subscriptionStatus(),null,2));
    return;
  }
  if(command==="rename-subscription") {
    console.log(JSON.stringify(await createPublisher(await getToken()).renameSubscription(),null,2));
    return;
  }
  // The selected target fixes the artifact path and its embedded configuration.
  const {file,sha256}=verifyRelease(flags["--target"],"android");
  const publisher=createPublisher(await getToken());
  const result=await publisher.publish({file,code:versionCode,sha256,notes:flags["--notes"].trim(),name:versionCode+" ("+app.version+")"});
  console.log(JSON.stringify({packageName,track,versionCode,sha256,...result},null,2));
  if(result.result==="committed_publication_pending")process.exitCode=2;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{
  console.error(error instanceof Error?error.message:"Google Play operation failed");
  process.exitCode=1;
});
