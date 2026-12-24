#!/usr/bin/env node
// App Store Connect helper for Nexus Mobile.
// Supply ASC_KEY_ID, ASC_ISSUER_ID and ASC_P8_CONTENT via the secret provider,
// or explicitly select ASC_API_KEY_JSON alongside its AuthKey_<key_id>.p8.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const plistParser=createRequire(import.meta.url)("@expo/plist").default;
import { verifyRelease } from "./release-artifact.mjs";
import profileModule from "./build-profile.cjs";
const {loadProfile,releaseTargets}=profileModule;

const root = path.resolve(import.meta.dirname, "../..");
const app = JSON.parse(fs.readFileSync(path.join(root, "app.json"), "utf8")).expo;
const bundleIdentifier = app.ios.bundleIdentifier;

function loadKey() {
  const { ASC_API_KEY_JSON: jsonPath, ASC_KEY_ID, ASC_ISSUER_ID, ASC_P8_CONTENT } = process.env;
  const hasEnv = Boolean(ASC_KEY_ID || ASC_ISSUER_ID || ASC_P8_CONTENT);
  if (jsonPath && hasEnv) throw new Error("Choose exactly one ASC credential source");
  let keyId, issuerId, keyPath, pem;
  if (jsonPath) {
    ({ key_id: keyId, issuer_id: issuerId } = JSON.parse(fs.readFileSync(jsonPath, "utf8")));
    if (!/^[A-Z0-9]+$/.test(keyId ?? "")) throw new Error("Invalid ASC key identifier");
    keyPath = path.join(path.dirname(jsonPath), `AuthKey_${keyId}.p8`);
    pem = fs.readFileSync(keyPath, "utf8");
  } else {
    keyId = ASC_KEY_ID;
    issuerId = ASC_ISSUER_ID;
    pem = ASC_P8_CONTENT?.replace(/\\n/g, "\n");
  }
  if (!/^[A-Z0-9]+$/.test(keyId ?? "") || !issuerId || !pem)
    throw new Error("ASC credentials are incomplete");
  let key;
  try {
    key = crypto.createPrivateKey(pem);
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
      throw new Error("Invalid key type");
  } catch {
    throw new Error("ASC signing key is invalid");
  }
  return { keyId, issuerId, keyPath, key };
}

function token() {
  const { keyId, issuerId, key } = loadKey();
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: "ES256", kid: keyId, typ: "JWT" })}.${encode({
    iss: issuerId,
    iat: now,
    exp: now + 600,
    aud: "appstoreconnect-v1"
  })}`;
  const signature = crypto.sign("sha256", Buffer.from(input), {
    key,
    dsaEncoding: "ieee-p1363"
  });
  return `${input}.${signature.toString("base64url")}`;
}

async function request(pathname, body, method = body ? "POST" : "GET", version = "v1") {
  const response = await fetch(`https://api.appstoreconnect.apple.com/${version}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const detail = (json.errors ?? []).map((error) => `${error.code}: ${error.detail}`).join("; ");
    throw new Error(`ASC ${response.status} ${pathname.split("?")[0]} ${detail}`);
  }
  return json;
}

async function findBundleId(identifier=bundleIdentifier) {
  const { data } = await request(`/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=50`);
  return data.find((item) => item.attributes.identifier === identifier);
}

async function findApp() {
  const { data } = await request(`/apps?filter[bundleId]=${bundleIdentifier}`);
  return data.find((item) => item.attributes.bundleId === bundleIdentifier);
}

async function ensureBundleId() {
  const existing = await findBundleId();
  if (existing) return existing;
  const { data } = await request("/bundleIds", {
    data: { type: "bundleIds", attributes: { identifier: bundleIdentifier, name: "Nexus Mobile", platform: "IOS" } }
  });
  console.error(`registered App ID ${bundleIdentifier}`);
  return data;
}

// expo-notifications contributes an aps-environment entitlement during iOS
// prebuild, even when the app's optional cloud delivery is not configured.
// Provision the capability on this exact App ID; actual push delivery and
// APNs credentials remain separate from build signing.
async function ensureCapability(bundle,capabilityType) {
  const read=()=>request(`/bundleIds/${encodeURIComponent(bundle.id)}/bundleIdCapabilities`);
  const has=({data})=>data.some(item=>item.attributes.capabilityType===capabilityType);
  if(!has(await read())){
    await request("/bundleIdCapabilities",{
      data:{type:"bundleIdCapabilities",attributes:{capabilityType},
        relationships:{bundleId:{data:{type:"bundleIds",id:bundle.id}}}}
    });
    if(!has(await read()))throw new Error("Capability could not be verified: "+capabilityType);
  }
}
async function ensureMcpDomains(){
  const results=[];
  // Only already registered exact app IDs. Never create a new App ID or
  // enable a capability on another application's bundle.
  for(const identifier of [bundleIdentifier,bundleIdentifier+".qa"]){
    const bundle=await findBundleId(identifier);
    if(!bundle){results.push({identifier,status:"not_registered"});continue;}
    await ensureCapability(bundle,"ASSOCIATED_DOMAINS");
    results.push({identifier,status:"enabled"});
  }
  console.log(JSON.stringify(results));
}

async function localDistributionCertificate() {
  const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  const { data } = await request("/certificates?limit=200");
  const usable = data
    .filter((item) => item.attributes.certificateType === "DISTRIBUTION")
    .filter((item) => Date.parse(item.attributes.expirationDate) > Date.now())
    .map((item) => ({
      id: item.id,
      expires: item.attributes.expirationDate,
      sha1: crypto
        .createHash("sha1")
        .update(Buffer.from(item.attributes.certificateContent, "base64"))
        .digest("hex")
        .toUpperCase()
    }))
    .filter((item) => identities.includes(item.sha1))
    .sort((a, b) => Date.parse(b.expires) - Date.parse(a.expires));
  if (!usable[0]) throw new Error("No valid Apple Distribution certificate with a local private key");
  return usable[0];
}

async function ensureProfile(target) {
  const profileConfig=loadProfile(target);
  const bundle = await ensureBundleId();
  const certificate = await localDistributionCertificate();
  await ensureCapability(bundle,"PUSH_NOTIFICATIONS");
  await ensureCapability(bundle,"ASSOCIATED_DOMAINS");
  const { data: capabilities } = await request(`/bundleIds/${encodeURIComponent(bundle.id)}/bundleIdCapabilities`);
  const apple = capabilities.some((item) => item.attributes.capabilityType === "APPLE_ID_AUTH");
  if (profileConfig.connect?.auth.appleEnabled && !apple)
    throw new Error("Enable Sign in with Apple on the exact bundle ID before creating its profile");
  const baseName = `Nexus Mobile App Store ${certificate.sha1.slice(0, 8)} Push${apple ? " Apple" : ""} Domains`;
  // A capability change invalidates older profiles without releasing their names.
  // Reuse a valid profile for this bundle/certificate; otherwise allocate a fresh name.
  const listed = await request(`/bundleIds/${encodeURIComponent(bundle.id)}/profiles?limit=200`);
  const names = new Set(listed.data.map((item) => item.attributes.name));
  let profile = listed.data.find((item) => (item.attributes.name === baseName || item.attributes.name.startsWith(`${baseName} - `)) &&
    item.attributes.profileType === "IOS_APP_STORE" && item.attributes.profileState === "ACTIVE" &&
    Date.parse(item.attributes.expirationDate) > Date.now());
  let name = profile?.attributes.name ?? baseName;
  if (!profile) {
    for (let suffix = 2; names.has(name); suffix++) name = `${baseName} - ${suffix}`;
    profile = (
      await request("/profiles", {
        data: {
          type: "profiles",
          attributes: { name, profileType: "IOS_APP_STORE" },
          relationships: {
            bundleId: { data: { type: "bundleIds", id: bundle.id } },
            certificates: { data: [{ type: "certificates", id: certificate.id }] }
          }
        }
      })
    ).data;
    console.error(`created profile ${name}`);
  }
  const content = Buffer.from(profile.attributes.profileContent, "base64");
  const directory = path.join(os.homedir(), "Library/Developer/Xcode/UserData/Provisioning Profiles");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${profile.attributes.uuid}.mobileprovision`);
  fs.writeFileSync(file, content);
  const plist = execFileSync("security", ["cms", "-D", "-i", file], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const decoded=plistParser.parse(plist);
  const team=decoded.TeamIdentifier?.[0];
  const entitlements=decoded.Entitlements??{};
  if(!team||entitlements["application-identifier"]!==team+"."+bundleIdentifier)
    throw new Error("Profile application identity mismatch");
  if(entitlements["aps-environment"]!=="production")
    throw new Error("App Store profile does not include the production push entitlement");
  // Provisioning profiles may authorize the capability with a wildcard
  // string; the signed app must not claim the retired callback domain.
  const domains=entitlements["com.apple.developer.associated-domains"];
  if(domains!=="*"&&!(Array.isArray(domains)&&(domains.includes("*")||domains.includes("applinks:nexus.harukary.com"))))
    throw new Error("App Store profile does not include Associated Domains");
  if(apple&&!(Array.isArray(entitlements["com.apple.developer.applesignin"])&&entitlements["com.apple.developer.applesignin"].includes("Default")))
    throw new Error("App Store profile does not include the Sign in with Apple entitlement");
  console.error(`distribution certificate expires ${certificate.expires}`);
  console.log(JSON.stringify({ name, team }));
}

async function status() {
  const bundle = await findBundleId();
  const record = await findApp();
  const result = {
    bundleIdentifier,
    appIdRegistered: Boolean(bundle),
    app: record ? { id: record.id, name: record.attributes.name } : null
  };
  if (record) {
    const builds = await request(`/builds?filter[app]=${record.id}&sort=-uploadedDate&include=buildBetaDetail&limit=10`);
    const betaDetails = new Map((builds.included ?? []).filter(item => item.type === "buildBetaDetails").map(item => [item.id, item.attributes]));
    result.builds = builds.data.map(({ id, attributes, relationships }) => ({
      id,
      build: attributes.version,
      state: attributes.processingState,
      expired: attributes.expired,
      internalBuildState: betaDetails.get(relationships?.buildBetaDetail?.data?.id)?.internalBuildState ?? null
    }));
    const groups = await request(`/betaGroups?filter[app]=${record.id}&limit=50`);
    result.groups = groups.data.map(({ id, attributes }) => ({
      id,
      name: attributes.name,
      internal: attributes.isInternalGroup,
      allBuilds: attributes.hasAccessToAllBuilds
    }));
  }
  console.log(JSON.stringify(result, null, 2));
}

// Creates an internal group that receives every build, and adds the account holder as its only tester.
async function ensureInternalGroup() {
  const record = await findApp();
  if (!record) throw new Error("App record does not exist");
  const groups = await request(`/betaGroups?filter[app]=${record.id}&limit=50`);
  let group = groups.data.find((item) => item.attributes.isInternalGroup);
  if (!group) {
    group = (
      await request("/betaGroups", {
        data: {
          type: "betaGroups",
          attributes: { name: "Internal", isInternalGroup: true, hasAccessToAllBuilds: true },
          relationships: { app: { data: { type: "apps", id: record.id } } }
        }
      })
    ).data;
    console.error("created internal group");
  }
  const users = await request("/users?limit=200");
  const holder = users.data.find((item) => item.attributes.roles.includes("ACCOUNT_HOLDER"));
  if (!holder) throw new Error("Account holder not found");
  const listed = await request(`/betaGroups/${group.id}/betaTesters?limit=200`);
  if (!listed.data.some((item) => item.attributes.email === holder.attributes.username)) {
    await request("/betaTesters", {
      data: {
        type: "betaTesters",
        attributes: {
          email: holder.attributes.username,
          firstName: holder.attributes.firstName,
          lastName: holder.attributes.lastName
        },
        relationships: { betaGroups: { data: [{ type: "betaGroups", id: group.id }] } }
      }
    });
  }
  const after = await request(`/betaGroups/${group.id}/betaTesters?limit=200`);
  const builds = await request(`/builds?filter[app]=${record.id}&include=buildBetaDetail&limit=10`);
  console.log(
    JSON.stringify({
      group: group.attributes.name,
      allBuilds: group.attributes.hasAccessToAllBuilds,
      testers: after.data.map((item) => item.attributes.state),
      buildStates: (builds.included ?? []).map((item) => item.attributes.internalBuildState)
    })
  );
}

function upload(target) {
  const {file:ipa,sha256}=verifyRelease(target,"ios");
  console.log(JSON.stringify({target,sha256}));
  const { keyId, issuerId, keyPath, key } = loadKey();
  // altool requires a file; use a private, short-lived directory only for
  // environment credentials. Never pass the private key through argv.
  const directory = keyPath ? null : fs.mkdtempSync(path.join(os.tmpdir(), "nexus-asc-"));
  try {
    const uploadKey = keyPath ?? path.join(directory, `AuthKey_${keyId}.p8`);
    if (directory) fs.writeFileSync(uploadKey, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const env = { ...process.env };
    for (const name of ["ASC_P8_CONTENT", "ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_API_KEY_JSON"]) delete env[name];
    execFileSync(
      "xcrun",
      ["altool", "--upload-package", ipa, "--api-key", keyId, "--api-issuer", issuerId, "--p8-file-path", uploadKey],
      { stdio: "inherit", env }
    );
  } finally {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
}

// This command deliberately excludes prices, availability and review submission.
const annualId = "nexus_plus_annual";
async function subscriptionDetails() {
  const record = await findApp();
  if (!record) throw new Error("Nexus app record not found");
  const groups = (await request(`/apps/${record.id}/subscriptionGroups?limit=50`)).data;
  const matches = [];
  for (const group of groups) {
    const subs = (await request(`/subscriptionGroups/${group.id}/subscriptions?limit=50`)).data;
    for (const sub of subs) if (sub.attributes.productId === annualId) matches.push({group, sub});
  }
  if (matches.length !== 1) throw new Error("Expected exactly one existing annual subscription");
  const {group, sub} = matches[0];
  const [versions, groupVersions] = await Promise.all([
    request(`/subscriptions/${sub.id}/versions?limit=50&include=localizations`),
    request(`/subscriptionGroups/${group.id}/versions?limit=50&include=localizations`)
  ]);
  const select = ({id,type,attributes,relationships})=>({id,type,attributes,relationships});
  return {appId:record.id,subscription:select(sub),group:select(group),
    versions:{data:versions.data.map(select),included:(versions.included??[]).map(select)},
    groupVersions:{data:groupVersions.data.map(select),included:(groupVersions.included??[]).map(select)}};
}

async function subscriptionStatus() {
  const d = await subscriptionDetails();
  const brief = ({id,type,attributes})=>({id,type,attributes});
  console.log(JSON.stringify({appId:d.appId, subscription:brief(d.subscription), group:brief(d.group),
    versions:d.versions.data.map(brief), groupVersions:d.groupVersions.data.map(brief),
    localizations:d.versions.included.map(brief), groupLocalizations:d.groupVersions.included.map(brief)},null,2));
}

async function renameSubscription() {
  const before = await subscriptionDetails();
  const {subscription:sub,group} = before;
  const draftLocalizations = (versions,type) => {
    const drafts = versions.data.filter(v=>v.attributes.state==="PREPARE_FOR_SUBMISSION");
    if(drafts.length!==1)throw new Error("Expected one editable draft: "+type);
    const ids = new Set(drafts[0].relationships.localizations?.data?.map(l=>l.id));
    const rows = versions.included.filter(l=>l.type===type&&ids.has(l.id));
    if(rows.length!==2||!["ja","en-US"].every(locale=>rows.some(l=>l.attributes.locale===locale)))
      throw new Error("Expected Japanese and US English localizations: "+type);
    if(rows.some(l=>!["Nexus Plus","Nexus Connect"].includes(l.attributes.name)))
      throw new Error("Unexpected existing localized name");
    return rows;
  };
  const products = draftLocalizations(before.versions,"subscriptionLocalizations");
  const groups = draftLocalizations(before.groupVersions,"subscriptionGroupLocalizations");
  if(!["Nexus Plus Annual","Nexus Connect Annual"].includes(sub.attributes.name)||
    !["Nexus Plus","Nexus Connect"].includes(group.attributes.referenceName)||
    sub.attributes.subscriptionPeriod!=="ONE_YEAR")throw new Error("Unexpected subscription or group state");
  const reviewNote = "Nexus Connect is an optional annual auto-renewable subscription for task notifications, 30-day cloud notification history, and synchronized read status across devices. Local Nexus features and direct Host connections do not require a subscription or a cloud account. In Settings > Nexus Connect (or the notification bell), sign in to view the annual offer with its localized App Store price and purchase or restore it. Active subscribers can open the notification inbox; notification settings, registered Hosts and devices, and account and subscription management are available under Nexus Connect. Notifications require a paired and linked Nexus Host to generate events. History remains available if the Host is offline or OS push permission is disabled.";
  const patch = (item,attributes,version="v1")=>request(`/${item.type}/${item.id}`,{data:{type:item.type,id:item.id,attributes}},"PATCH",version);
  const copy = {"ja":"作業のプッシュ通知、30日間の通知履歴、既読同期","en-US":"Push alerts, 30-day history, and synced read status."};
  if(sub.attributes.name!=="Nexus Connect Annual"||sub.attributes.reviewNote!==reviewNote)await patch(sub,{name:"Nexus Connect Annual",reviewNote});
  if(group.attributes.referenceName!=="Nexus Connect")await patch(group,{referenceName:"Nexus Connect"});
  for(const row of products){
    const description=copy[row.attributes.locale];
    if(row.attributes.name!=="Nexus Connect"||row.attributes.description!==description)await patch(row,{name:"Nexus Connect",description},"v2");
  }
  for(const row of groups)if(row.attributes.name!=="Nexus Connect")await patch(row,{name:"Nexus Connect"},"v2");
  const after=await subscriptionDetails();
  if(after.subscription.attributes.name!=="Nexus Connect Annual"||after.subscription.attributes.reviewNote!==reviewNote||
    after.group.attributes.referenceName!=="Nexus Connect"||
    draftLocalizations(after.versions,"subscriptionLocalizations").some(l=>l.attributes.name!=="Nexus Connect"||l.attributes.description!==copy[l.attributes.locale])||
    draftLocalizations(after.groupVersions,"subscriptionGroupLocalizations").some(l=>l.attributes.name!=="Nexus Connect"))
    throw new Error("Updated subscription metadata could not be verified");
  console.log(JSON.stringify({verified:true,productId:annualId,subscription:after.subscription.attributes.name,
    state:after.subscription.attributes.state,group:after.group.attributes.referenceName,
    localizations:after.versions.included.map(l=>l.attributes),groupLocalizations:after.groupVersions.included.map(l=>l.attributes)},null,2));
}

const [command, flag, target, ...rest] = process.argv.slice(2);
const commands = { status, "ensure-mcp-domains":ensureMcpDomains, "subscription-status": subscriptionStatus, "rename-subscription": renameSubscription, "ensure-profile": () => ensureProfile(target), "ensure-internal-group": ensureInternalGroup, upload: () => upload(target) };
const targetCommand=command==="upload"||command==="ensure-profile";
if (!commands[command] || rest.length || (targetCommand ? flag!=="--target"||!releaseTargets.includes(target) : flag!==undefined)) {
  console.error("Usage: asc.mjs status | ensure-mcp-domains | subscription-status | rename-subscription | ensure-internal-group | (ensure-profile|upload) --target production");
  process.exit(2);
}
await commands[command]();
