#!/usr/bin/env node
import { buildGatewayEnv, loadNexusDotenv, parseArgs, requestJson, CliInputError } from "../lib/cli-common.mjs";

const usage = `Usage:
  nexusctl hooks list [--projectId ID --rootId ID] [--pretty]
  nexusctl hooks check [--projectId ID --rootId ID] [--pretty]
  nexusctl hooks show ID [--projectId ID --rootId ID] [--pretty]
  nexusctl hooks approve ID --expected-revision REV --expected-digest DIGEST --backends LIST --confirm true [--projectId ID --rootId ID]
  nexusctl hooks source ID [--projectId ID --rootId ID] [--pretty]
  nexusctl hooks enable|disable ID --backend BACKEND --expected-revision REV --confirm true [--projectId ID --rootId ID]
  nexusctl hooks revoke ID --expected-revision REV --confirm true
  nexusctl hooks publish --expected-revision REV --confirm true [--projectId ID --rootId ID]
  nexusctl hooks access-list [--pretty]
  nexusctl hooks access-approve|access-revoke REQUEST_ID --confirm true
Inspect and approve exact source, enable individual supported backends, then publish. Native trust and execution are separate.`;

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!action || ["help", "--help", "-h"].includes(action)) { console.log(usage); return; }
  const { positional, flags } = parseArgs(args, { booleans: ["pretty", "confirm"] });
  if(["access-list","access-approve","access-revoke"].includes(action)){
    const list=action==="access-list";
    if(positional.length!==(list?0:1)||Object.keys(flags).some(key=>key!=="pretty"&&(list||key!=="confirm"))||
      (!list&&(flags.confirm!=="true"||!/^[0-9a-f-]{36}$/.test(positional[0]??""))))throw new CliInputError(usage);
    const endpoint="/api/context/hooks/access/requests"+(list?"":"/"+encodeURIComponent(positional[0])+"/"+action.slice(7));
    const data=await requestJson({method:list?"GET":"POST",endpoint,...(list?{}:{body:{confirm:true}}),env:buildGatewayEnv(loadNexusDotenv().dotenv)});
    console.log(JSON.stringify(data,null,flags.pretty==="true"?2:0));return;
  }
  const common = ["projectId", "rootId", "pretty"];
  const enablement=["enable","disable"].includes(action);
  const mutating=enablement||["approve","revoke","publish"].includes(action);
  const extra = action === "approve" ? ["expected-revision", "expected-digest", "backends", "confirm"]
    : enablement ? ["expected-revision","backend","confirm"] : mutating?["expected-revision","confirm"]:[];
  if (!["list","check","show","source","approve","revoke","enable","disable","publish"].includes(action) ||
      Object.keys(flags).some(key => ![...common, ...extra].includes(key)) ||
      positional.length !== (["list","check","publish"].includes(action) ? 0 : 1) ||
      Boolean(flags.projectId) !== Boolean(flags.rootId) ||
      flags.pretty !== undefined && !["true", "false"].includes(flags.pretty))
    throw new CliInputError(usage);
  const id = positional[0];
  if (id && !/^hook_[a-f0-9]{64}$/.test(id)) throw new CliInputError("Invalid Hook package ID");
  const query = new URLSearchParams();
  if (flags.projectId) { query.set("projectId", flags.projectId); query.set("rootId", flags.rootId); }
  let endpoint = "/api/context/hooks";
  let method = "GET";
  let body;
  if(action==="check")endpoint+="/check";
  if(action==="source")endpoint+="/"+encodeURIComponent(id)+"/source";
  if (mutating) {
    if (flags.confirm !== "true" || !/^[a-f0-9]{64}$/.test(flags["expected-revision"] ?? ""))
      throw new CliInputError("Explicit confirmation and current revision are required");
    method = "POST";
    endpoint += action==="publish"?"/publish":"/"+encodeURIComponent(id)+"/"+(enablement?"enablement":action);
    body = { expectedRevision: flags["expected-revision"], confirm: true };
    if (action === "approve") {
      if (!/^[a-f0-9]{64}$/.test(flags["expected-digest"] ?? "") || !flags.backends)
        throw new CliInputError("Exact source digest and selected backends are required");
      body.expectedDigest = flags["expected-digest"];
      body.backends = flags.backends.split(",");
    }
    if(enablement){
      if(!["codex","claude","antigravity","opencode"].includes(flags.backend))throw new CliInputError("Backend is required");
      body.backend=flags.backend;body.enabled=action==="enable";
    }
  }
  if (query.size && action !== "revoke") endpoint += "?" + query.toString();
  const data = await requestJson({ method, endpoint, ...(body ? {body} : {}), env: buildGatewayEnv(loadNexusDotenv().dotenv), timeoutMs: 60000 });
  if (action === "show") {
    const item = data.items.find(candidate => candidate.id === id);
    if (!item) throw new CliInputError("Hook package not found");
    console.log(JSON.stringify({ revision: data.revision, item }, null, flags.pretty === "true" ? 2 : 0));
  } else {
    console.log(JSON.stringify(data, null, flags.pretty === "true" ? 2 : 0));
    if(action==="check"&&data.ok!==true||action==="publish"&&Object.values(data.outcomes??{}).some(row=>row.ok!==true))process.exitCode=1;
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = error instanceof CliInputError ? 2 : 1; });
