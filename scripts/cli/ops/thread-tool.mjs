#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import os from "node:os";
import {buildGatewayEnv, loadNexusDotenv, parseArgs, requestJson,CliInputError} from "../lib/cli-common.mjs";
import {localGatewayReader,resolveThreadScope,ThreadScopeError,nativeSessionCandidate} from "../lib/thread-scope.mjs";
import {classifyWorkspacePath,isProtectedProjectPath} from "../../../src/projects/workspace-path-policy.mjs";

/** Thread operations use the same gateway contract as Desktop and Mobile.
 * The caller owns request IDs and revision checks; no automatic replay or revision refresh.
 * Exception: `rename` reads the current attrRevision once and patches only the title; a concurrent
 * change still fails with the API conflict and is not retried. */
const reads = {
  list: ["/api/conversations", ["limit", "cursor", "q", "projectId", "includeArchived", "include-system", "order", "full"]],
  show: ["", ["full"]],
  snapshot: ["/snapshot", ["full"]],
  messages: ["/messages", ["limit", "before", "around","after","last","summary"]],
  interactions: ["/interactions", []],
  "interaction-history": ["/interactions/history", ["kind", "limit", "before"]],
  branches: ["/branches", []],
  receipt: ["/send-requests", []],
  settings: ["/settings", []],
  completions: ["/completions", ["kind","query"]],
  queue: ["/queue", []],
  "queue-receipt": ["/queue", []],
  "queue-request": ["/queue/requests", []]
};
const writes = {
  create: ["POST", "/api/conversations"],
  patch: ["PATCH", ""],
  delete: ["DELETE", ""],
  send: ["POST", "/messages"],
  steer: ["POST", "/messages"],
  enqueue: ["POST", "/queue"],
  "edit-queue": ["PATCH", "/queue"],
  "set-settings": ["PATCH", "/settings"],
  fork: ["POST", "/forks"],
  abort: ["POST", "/turns"],
  resolve: ["POST", "/interactions"],
  goal: ["POST", "/api/goals/current"]
};

export const usage = `Usage:
  nexus thread current [--json]
  nexus thread list [--limit <n>] [--cursor <cursor>] [--q <query>] [--projectId <id>] [--include-system] [--full]
  nexus thread rename <id> <title>
  nexus thread create [--project <id>] [--title <title>] [--root <id>] [--working-directory <path>] [--cwd <path>] [--request-id <id>]
  nexus thread create-receipt <request-id>
  nexus thread send|steer|enqueue <id> <text> [--request-id <id>]
  nexus thread send|steer|enqueue <id> --stdin [--request-id <id>]
  nexus thread upload <id> <filePath> [--pretty]
  nexus thread attach <id> <filePath> [--caption <text>] [--request-id <id>]
  nexus thread attach <id> --artifact-id <id> [--caption <text>] [--request-id <id>]
  nexus thread show|snapshot <id> [--full]
  nexus thread messages <id> [--last <n>] [--after <message-id>] [--summary]
  nexus thread <show|snapshot|messages|interactions|interaction-history|branches|settings> <id> [query flags]
  nexus thread completions <id> --kind <file|context|subagent> [--query <text>]
  nexus thread receipt <id> <clientRequestId>
  nexus thread queue <id>
  nexus thread queue-receipt <id> <itemId>
  nexus thread queue-request <id> <clientRequestId>
  nexus thread enqueue <id> --input-json <object>
  nexus thread edit-queue <id> --input-json <object>
  nexus thread <patch|delete|send|steer|set-settings|fork|goal> <id> --input-json <object>
  nexus thread abort <id> <turnId>
  nexus thread resolve <id> <interactionId> --input-json <object>
  --json-file <path|-> or --input-json accepts a common API request body.
  Simple creates and text sends generate request IDs; explicitly reuse --request-id after an uncertain response.
  Structured send/fork bodies require clientRequestId; patch/delete/settings require expectedRevision.
  Create and fork accept target:{rootId,workingDirectory?} for projects, or cwd for No project.
  Discover root IDs with nexusctl project worktrees. Unassigned cwd must be inside a host-authorized folder.
  <id> may be "current" to use the Thread resolved by nexus thread current.
  list prints a compact summary without system:* Threads; --full prints the API page and
  --include-system includes system Threads. rename reads attrRevision once and patches the title.
  JSON results are bounded API pages. --pretty indents JSON.`;

const booleanFlags=["pretty","full","include-system","stdin","summary"];

const MESSAGE_SUMMARY_CHARS=300;
export function summarizeMessagesResponse(result){
  const messages=Array.isArray(result?.messages)?result.messages.map(message=>{
    const text=typeof message?.text==="string"?message.text:"";
    const truncated=text.length>MESSAGE_SUMMARY_CHARS;
    const artifactCount=Array.isArray(message?.artifactIds)?message.artifactIds.length:0;
    return {
      messageId:message.messageId,
      direction:message.direction,
      ...(message.automated?{automated:message.automated}:{}),
      phase:message.phase,
      createdAt:message.createdAt,
      text:truncated?text.slice(0,MESSAGE_SUMMARY_CHARS):text,
      ...(truncated?{truncated:true}:{}),
      ...(artifactCount>0?{artifactCount}:{})
    };
  }):[];
  return {messages};
}

function identifier(value, name) {
  if (!value || !value.trim()) throw new CliInputError(name+" is required");
  return encodeURIComponent(value);
}

function readInput(file){
  return fs.readFileSync(file==="-"?0:path.resolve(process.env.NEXUS_CALLER_CWD??process.cwd(),file),"utf8");
}
function inputObject(flags, optional = false) {
  if(flags["input-json"]!==undefined&&flags["json-file"]!==undefined)throw new CliInputError("Choose one JSON input");
  const raw=flags["json-file"]!==undefined?readInput(flags["json-file"]):flags["input-json"];
  if(raw===undefined&&optional)return {};
  let body;
  try { body = JSON.parse(raw ?? ""); } catch { throw new CliInputError("Input must be a JSON object"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new CliInputError("Input must be a JSON object");
  return body;
}
function revision(body, key) {
  if (!Number.isSafeInteger(body[key]) || body[key] < 0) throw new CliInputError(key+" is required");
}
function requestId(body) {
  if (typeof body.clientRequestId !== "string" || !body.clientRequestId.trim()) throw new CliInputError("clientRequestId is required; reuse it only for the same input");
}

export function buildThreadRequest(argv) {
  const { positional, flags } = parseArgs(argv, { booleans: booleanFlags });
  const [command, id, target] = positional;
  for(const key of booleanFlags)if(flags[key]!==undefined&&!["true","false"].includes(flags[key]))throw new CliInputError("--"+key+" expects true or false");
  if(command==="create-receipt"){
    if(positional.length!==2||Object.keys(flags).some(k=>k!=="pretty"))throw new CliInputError(usage);
    return {method:"GET",endpoint:"/api/conversation-create-requests/"+identifier(id,"Request id"),pretty:flags.pretty==="true"};
  }
  const read = Object.hasOwn(reads, command) ? reads[command] : null;
  const write = Object.hasOwn(writes, command) ? writes[command] : null;
  if (!read && !write) throw new CliInputError(usage);
  const collection = command === "list" || command === "create";
  const targetRequired = ["receipt", "queue-receipt","queue-request", "abort", "resolve"].includes(command);
  const textCommand=["send","steer","enqueue"].includes(command);
  const simpleText=textCommand&&(positional.length===3||flags.stdin==="true");
  const expected = collection ? 1 : targetRequired||simpleText&&positional.length===3 ? 3 : 2;
  if (positional.length !== expected) throw new CliInputError(usage);
  const base = collection ? "" : "/api/conversations/" + identifier(id,"Thread id");
  const allowedFlags = new Set(["pretty", ...(read ? read[1] : command === "abort" ? [] : ["input-json","json-file"])]);
  if(textCommand||command==="create")allowedFlags.add("request-id");
  if(textCommand)allowedFlags.add("stdin");
  if(command==="create")for(const key of ["project","title","root","working-directory","cwd"])allowedFlags.add(key);
  for (const key of Object.keys(flags)) if (!allowedFlags.has(key)) throw new CliInputError("Unknown flag: --"+key);
  if (read) {
    const query = new URLSearchParams();
    for (const key of read[1]) if (flags[key] !== undefined && !["include-system","full","last","summary"].includes(key)) query.set(key,flags[key]);
    if(command==="list"&&flags["include-system"]!=="true")query.set("includeSystem","false");
    if((command==="list"||command==="show")&&flags.full!=="true")query.set("view","summary");
    if(command==="snapshot"&&flags.full!=="true")query.set("view","timeline");
    if(command==="messages"&&flags.last!==undefined){
      if(flags.limit!==undefined||flags.before!==undefined||flags.after!==undefined||flags.around!==undefined||!/^\d+$/.test(flags.last))throw new CliInputError("--last requires a count and cannot be combined with other page options");
      query.set("limit",flags.last);
    }
    if(command==="completions"&&!["file","context","subagent"].includes(flags.kind))throw new CliInputError("--kind file, context or subagent is required");
    if (command === "interaction-history" && !["approval","question"].includes(flags.kind)) throw new CliInputError("--kind approval or question is required");
    if (read[1].includes("limit") && !query.has("limit")) query.set("limit","50");
    const suffix = command === "receipt" ? "/" + identifier(target,"clientRequestId") :
      command==="queue-receipt"?"/"+identifier(target,"itemId"):
      command==="queue-request"?"/"+identifier(target,"clientRequestId"):"";
    return {method:"GET",endpoint:base+read[0]+suffix+(query.size?"?"+query:""),pretty:flags.pretty==="true",...(flags.summary==="true"?{summary:true}:{})};
  }
  const structured=flags["input-json"]!==undefined||flags["json-file"]!==undefined;
  if(simpleText&&(structured||flags.stdin==="true"&&target!==undefined))throw new CliInputError("Choose one text or JSON input");
  let body;
  if(simpleText){
    const text=flags.stdin==="true"?readInput("-"):target;
    if(!text?.trim())throw new CliInputError("Input is required");
    body=command==="enqueue"?{input:{text}}:{text};
  }else body=inputObject(flags,command==="create"||command==="abort");
  if(command==="create"){
    const direct=["project","title","root","working-directory","cwd"];
    if(structured&&direct.some(k=>flags[k]!==undefined))throw new CliInputError("Choose flags or a JSON body");
    if(!structured){
      if(flags["working-directory"]!==undefined&&!flags.root)throw new CliInputError("--working-directory requires --root");
      body={...(flags.project?{projectId:flags.project}:{}),...(flags.title?{title:flags.title}:{}),
        ...(flags.root?{target:{rootId:flags.root,...(flags["working-directory"]?{workingDirectory:flags["working-directory"]}:{})}}:{}),
        ...(flags.cwd?{cwd:path.resolve(process.env.NEXUS_CALLER_CWD??process.cwd(),flags.cwd)}:{})};
    }
  }
  if(flags["request-id"]!==undefined){
    if(!flags["request-id"].trim()||flags["request-id"]==="true")throw new CliInputError("--request-id is required");
    if(body.clientRequestId!==undefined&&body.clientRequestId!==flags["request-id"])throw new CliInputError("clientRequestId conflicts with --request-id");
    body.clientRequestId=flags["request-id"];
  }
  if((command==="create"||simpleText)&&body.clientRequestId===undefined)body.clientRequestId=randomUUID();
  let endpoint=collection ? write[1] : base+write[1];
  if (command==="goal") {
    if (!["show","start","pause","resume","cancel","complete","block","tasks"].includes(body.action)) throw new CliInputError("Valid goal action is required");
    if (body.conversationId !== undefined && body.conversationId !== id) throw new CliInputError("conversationId conflicts with Thread id");
    endpoint=write[1];
    body={...body,conversationId:id};
  }
  if (["send","steer","fork","enqueue"].includes(command)) requestId(body);
  if(command==="enqueue"){
    if(!body.input||typeof body.input!=="object"||Array.isArray(body.input))throw new CliInputError("input is required");
  }
  if (["patch","delete","set-settings","edit-queue"].includes(command)) revision(body,"expectedRevision");
  if(command==="edit-queue"&&!["pause","resume","clear","remove","reorder","edit"].includes(body.action))throw new CliInputError("Valid queue action is required");
  if (command==="send"||command==="steer") {
    if (body.intent !== undefined && body.intent !== command) throw new CliInputError("intent conflicts with command");
    body={...body,intent:command};
  }
  if (command==="abort") endpoint += "/"+identifier(target,"turnId")+"/abort";
  if (command==="resolve") endpoint += "/"+identifier(target,"interactionId")+"/resolve";
  return {method:write[0],endpoint,body,pretty:flags.pretty==="true"};
}

const MAX_ATTACH_BYTES = 25 * 1024 * 1024;
const ALLOWED_ATTACH_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".heif",
  ".mp4", ".mov", ".webm",
  ".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".opus", ".flac",
  ".pdf", ".txt", ".md", ".csv", ".json"
]);
const PRIVATE_STORE_RE = /(?:^|\/)(?:\.git|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.nexus|\.agent-browser|keychains|keyrings)(?:\/|$)/i;
const PROTECTED_CONFIG_RE = /(?:^|\/)\.config\/(?:gh|gcloud|op|1password)(?:\/|$)/i;

function isWithinDir(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** A Bot Home has no root of its own, so the Host resolves one for the named file. */
function fileScopeEndpoint(base, filePath) {
  return base + "/local-file-scope?path=" + encodeURIComponent(path.resolve(process.env.NEXUS_CALLER_CWD ?? process.cwd(), String(filePath)));
}

/** Validates a local file before uploading it as an assistant artifact. Never fetches URLs or reads sensitive paths. */
function readVerifiedAttachFile(rawPath, scope) {
  if (typeof rawPath !== "string" || !rawPath.trim() || /[\x00-\x1f]/.test(rawPath)) {
    throw new CliInputError("A valid local file path is required");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath) || /^data:/i.test(rawPath)) {
    throw new CliInputError("URLs are not allowed; pass a local file inside the thread's authorized work root");
  }
  if (!scope || typeof scope.canonicalPath !== "string" || typeof scope.workingDir !== "string" || !Array.isArray(scope.excludedPaths)) {
    throw new CliInputError("Thread file scope is unavailable; pass --artifact-id for an already-uploaded artifact");
  }
  const callerCwd = process.env.NEXUS_CALLER_CWD ?? process.cwd();
  const absolute = path.resolve(callerCwd, rawPath);
  const root = scope.canonicalPath;
  // The generated output folder sits inside the private context home; the Host names it explicitly.
  const checkedPath = scope.generated === true ? path.relative(root, absolute) : absolute;
  if (!isWithinDir(root, absolute)) {
    throw new CliInputError("File must be inside the thread's authorized work root");
  }
  const home = os.homedir();
  if (scope.excludedPaths.some((p) => absolute === p || isWithinDir(p, absolute))) {
    throw new CliInputError("File is inside an excluded directory");
  }
  const relative = path.relative(root, absolute);
  const policy = classifyWorkspacePath(relative, false);
  if (
    policy.normallyHidden ||
    policy.sensitive ||
    isProtectedProjectPath(relative) ||
    PRIVATE_STORE_RE.test(relative) ||
    PRIVATE_STORE_RE.test(checkedPath) ||
    PROTECTED_CONFIG_RE.test(absolute) ||
    (home && isWithinDir(path.join(home, ".ssh"), absolute))
  ) {
    throw new CliInputError("Sensitive, hidden, or protected files cannot be attached");
  }
  const ext = path.extname(absolute).toLowerCase();
  if (!ALLOWED_ATTACH_EXTENSIONS.has(ext)) {
    throw new CliInputError(`Unsupported attachment extension: ${ext || "(none)"}`);
  }
  if (fs.realpathSync.native(root) !== root || !fs.lstatSync(root).isDirectory()) {
    throw new CliInputError("Thread work root could not be verified");
  }
  const segments = relative.split(path.sep);
  let current = root;
  let stat;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (index < segments.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new CliInputError("Attachment must be a regular non-symlink file");
    }
  }
  if (!stat || fs.realpathSync.native(absolute) !== absolute || stat.nlink !== 1) {
    throw new CliInputError("Attachment must be a regular non-symlink file");
  }
  if (stat.size <= 0 || stat.size > MAX_ATTACH_BYTES) {
    throw new CliInputError(`Attachment must be between 1 byte and ${MAX_ATTACH_BYTES} bytes`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(absolute, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new CliInputError("Attachment file changed during validation");
    }
    const buffer = fs.readFileSync(fd);
    if (buffer.length <= 0 || buffer.length > MAX_ATTACH_BYTES) {
      throw new CliInputError(`Attachment must be between 1 byte and ${MAX_ATTACH_BYTES} bytes`);
    }
    return {
      fileName: path.basename(absolute).slice(0, 255),
      contentBase64: buffer.toString("base64"),
      sizeBytes: buffer.length
    };
  } finally {
    fs.closeSync(fd);
  }
}

async function runUploadCommand(argv, env) {
  const { positional, flags } = parseArgs(argv, { booleans: ["pretty"] });
  for (const key of Object.keys(flags)) {
    if (key !== "pretty") throw new CliInputError("Unknown flag: --" + key);
  }
  if (flags.pretty !== undefined && !["true", "false"].includes(flags.pretty)) {
    throw new CliInputError("--pretty expects true or false");
  }
  const id = positional[1];
  const filePath = positional[2];
  if (!id || positional.length !== 3) {
    throw new CliInputError("Usage: nexus thread upload <id> <filePath> [--pretty]");
  }
  const base = "/api/conversations/" + identifier(id, "Thread id");
  const scope = await requestJson({ method: "GET", endpoint: fileScopeEndpoint(base, filePath), env });
  const file = readVerifiedAttachFile(filePath, scope);
  const uploaded = await requestJson({
    method: "POST",
    endpoint: base + "/artifacts",
    env,
    body: { fileName: file.fileName, contentBase64: file.contentBase64 }
  });
  if (!uploaded?.artifactId) {
    throw new Error("Artifact upload did not return an artifactId");
  }
  const safeAlt = String(uploaded.fileName ?? file.fileName).replace(/[\[\]\r\n]/g, " ").trim() || "Attachment";
  const output = {
    artifactId: uploaded.artifactId,
    conversationId: id,
    fileName: uploaded.fileName,
    mimeType: uploaded.mimeType,
    sizeBytes: uploaded.sizeBytes,
    sha256: uploaded.sha256,
    inlineMarkdown: `![${safeAlt}](nexus-artifact:${uploaded.artifactId})`
  };
  console.log(JSON.stringify(output, null, flags.pretty === "true" ? 2 : 0));
}

async function runAttachCommand(argv, env) {
  const { positional, flags } = parseArgs(argv, { booleans: ["pretty"] });
  const allowed = new Set(["caption", "request-id", "artifact-id", "pretty"]);
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) throw new CliInputError("Unknown flag: --" + key);
  }
  if (flags.pretty !== undefined && !["true", "false"].includes(flags.pretty)) {
    throw new CliInputError("--pretty expects true or false");
  }
  const id = positional[1];
  const filePath = positional[2];
  const hasArtifactId = flags["artifact-id"] !== undefined;
  if (!id || (!hasArtifactId && positional.length !== 3) || (hasArtifactId && positional.length !== 2)) {
    throw new CliInputError("Usage: nexus thread attach <id> <filePath> [--caption <text>] [--request-id <id>] | --artifact-id <id>");
  }
  if (flags.caption !== undefined && (flags.caption === "true" || flags.caption.length > 4000)) {
    throw new CliInputError("--caption must be a string up to 4000 characters");
  }
  const requestIdValue = flags["request-id"] !== undefined ? flags["request-id"] : randomUUID();
  if (!requestIdValue || !requestIdValue.trim() || requestIdValue === "true") {
    throw new CliInputError("--request-id is required");
  }
  const base = "/api/conversations/" + identifier(id, "Thread id");
  let artifactId;
  if (hasArtifactId) {
    if (!flags["artifact-id"] || !flags["artifact-id"].trim() || flags["artifact-id"] === "true") {
      throw new CliInputError("--artifact-id is required");
    }
    artifactId = flags["artifact-id"].trim();
  } else {
    const scope = await requestJson({ method: "GET", endpoint: fileScopeEndpoint(base, filePath), env });
    const file = readVerifiedAttachFile(filePath, scope);
    const uploaded = await requestJson({
      method: "POST",
      endpoint: base + "/artifacts",
      env,
      body: { fileName: file.fileName, contentBase64: file.contentBase64 }
    });
    if (!uploaded?.artifactId) {
      throw new Error("Artifact upload did not return an artifactId");
    }
    artifactId = uploaded.artifactId;
  }
  console.error(JSON.stringify({ requestId: requestIdValue }));
  const attached = await requestJson({
    method: "POST",
    endpoint: base + "/assistant-artifacts",
    env,
    body: {
      clientRequestId: requestIdValue,
      artifactIds: [artifactId],
      ...(flags.caption !== undefined ? { caption: flags.caption } : {})
    }
  });
  const meta = attached?.message?.artifacts?.find((item) => item.id === artifactId) ?? null;
  const output = {
    artifactId,
    conversationId: id,
    messageId: attached?.message?.messageId ?? null,
    fileName: meta?.fileName ?? null,
    mimeType: meta?.mimeType ?? null,
    sizeBytes: meta?.sizeBytes ?? null,
    replayed: Boolean(attached?.replayed)
  };
  console.log(JSON.stringify(output, null, flags.pretty === "true" ? 2 : 0));
}

async function main() {
  const argv=process.argv.slice(2);
  if(!argv.length || argv.includes("--help") || argv[0]==="help") {
    console.log(usage);
    return;
  }
  // The gateway credential may come from a remote secret provider; resolve it at most once per command.
  let gateway;
  const gatewayEnv=()=>gateway??=buildGatewayEnv(loadNexusDotenv().dotenv);
  let scopePromise,scopeThread;
  const currentScope=()=>scopePromise??=resolveThreadScope({lookup:localGatewayReader(undefined,gatewayEnv),compact:true,onVerified:thread=>{scopeThread=thread;}});
  if(argv[0]==="current"){
    const {positional,flags}=parseArgs(argv,{booleans:["json"]});
    if(positional.length!==1||Object.keys(flags).some(key=>key!=="json")||![undefined,"true","false"].includes(flags.json))
      throw new CliInputError("Usage: nexus thread current [--json]");
    const scope=await currentScope();
    if(flags.json!=="true"){console.log(scope.conversationId);return;}
    const thread=scopeThread;
    console.log(JSON.stringify({conversationId:thread.conversationId,title:thread.title,attrRevision:thread.attrRevision,projectId:thread.project?.id??null}));
    return;
  }
  if(argv[1]==="current"&&!["create-receipt","create","list"].includes(argv[0]))argv[1]=(await currentScope()).conversationId;
  if(argv[0]==="upload"){
    await runUploadCommand(argv,gatewayEnv());
    return;
  }
  if(argv[0]==="attach"){
    await runAttachCommand(argv,gatewayEnv());
    return;
  }
  if(argv[0]==="rename"){
    const {positional,flags}=parseArgs(argv);
    if(positional.length!==3||Object.keys(flags).length)throw new CliInputError("Usage: nexus thread rename <id> <title>");
    const title=positional[2].trim();
    if(!title)throw new CliInputError("title is required");
    const endpoint="/api/conversations/"+identifier(positional[1],"Thread id");
    const env=gatewayEnv();
    const current=scopeThread?.conversationId===positional[1]?scopeThread:await requestJson({method:"GET",endpoint:endpoint+"?view=summary",env});
    const renamed=await requestJson({method:"PATCH",endpoint,env,body:{title,expectedRevision:current.attrRevision}});
    console.log(JSON.stringify({conversationId:renamed.conversationId,title:renamed.title,attrRevision:renamed.attrRevision}));
    return;
  }
  const {pretty,summary,...request}=buildThreadRequest(argv);
  const scopedMutation=["create","send","steer","enqueue","fork"].includes(argv[0])||
    (argv[0]==="edit-queue"&&request.body?.action==="edit");
  if(scopedMutation){
    if(Object.hasOwn(request.body,"caller"))throw new CliInputError("caller is resolved from the current execution scope");
    if(process.env.NEXUS_CONVERSATION_ID||process.env.NEXUS_EXECUTION_ID||nativeSessionCandidate(process.env)){
      const scope=await currentScope();
      request.body={...request.body,caller:{conversationId:scope.conversationId,...(scope.kind==="execution"?{taskId:scope.executionId}:{})}};
    }
  }
  if(request.body?.clientRequestId)console.error(JSON.stringify({requestId:request.body.clientRequestId}));
  const result=request.method==="GET"&&scopeThread&&request.endpoint==="/api/conversations/"+encodeURIComponent(scopeThread.conversationId)+"?view=summary"
    ?scopeThread:await requestJson({...request,env:gatewayEnv()});
  const output=summary?summarizeMessagesResponse(result):result;
  console.log(JSON.stringify(output,null,pretty?2:0));
}
if (import.meta.url === pathToFileURL(process.argv[1]??"").href) {
  main().catch(error=>{
    if(error instanceof ThreadScopeError)console.error(JSON.stringify({error:"THREAD_"+error.code,message:error.message}));
    else console.error(error instanceof Error?error.message:String(error));
    process.exitCode=error instanceof CliInputError?2:1;
  });
}
