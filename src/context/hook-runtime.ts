import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { HookApprovalStore } from "./hook-approvals.js";
import { hookPackageIdSchema, hookDigestSchema, readHookPackage, type HookScope } from "./hook-packages.js";
import { assertSyncPathWithinRoot } from "./sync-tree.js";
import { ProjectRepository } from "../storage/project-repository.js";
import { projectWorkRoots } from "../projects/worktrees.js";

export const nativeHookBackendSchema = z.enum(["codex", "claude", "opencode", "antigravity"]);
export const ANTIGRAVITY_HOOK_SCOPE_ENV="NEXUS_NATIVE_HOOK_SCOPE";
export type NativeHookBackend = z.infer<typeof nativeHookBackendSchema>;
const scopeSchema = z.union([
  z.object({origin:z.enum(["common","user"]),root:z.string().min(1)}).strict(),
  z.object({origin:z.literal("project"),root:z.string().min(1),projectId:z.string().min(1),rootId:z.string().min(1)}).strict(),
]);
export const hookBindingSchema = z.object({
  id: hookPackageIdSchema, name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  digest: hookDigestSchema, activation: z.string().uuid(), backend: nativeHookBackendSchema,
  scope: scopeSchema, event: z.enum(["PreToolUse","PostToolUse"]),
  sqlitePath: z.string().min(1),
}).strict();
export type HookBinding = z.infer<typeof hookBindingSchema>;

export const hookPayloadLimit = 1024 * 1024;
const resultLimit = 16 * 1024;
const allowedFields = ["hook_event_name","session_id","cwd","tool_name","tool_use_id","tool_input","tool_response"] as const;

export function hookBindingRoot(home:string, binding:Pick<HookBinding,"id"|"backend"|"activation">):string {
  return path.join(home, "hook-runtime", binding.id, binding.backend, binding.activation);
}

function scopedCwd(binding:HookBinding,cwd:string):boolean {
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) return false;
  if(binding.scope.origin !== "project") return true;
  const scope = binding.scope;
  // A project registration can be removed or a checkout can be replaced after publication.
  const db = new DatabaseSync(binding.sqlitePath,{readOnly:true});
  try {
    const projects = new ProjectRepository(db, operation => operation());
    const current = projectWorkRoots(projects,"default",scope.projectId);
    const root = current?.roots.find(row => row.rootId === scope.rootId && row.canonicalPath === scope.root);
    if(!root || root.access !== "read_write" ||
       !current?.worktrees.some(tree => tree.path === scope.root && !tree.prunable)) return false;
    const real = fs.realpathSync.native(cwd);
    const gitRoot = execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null","-C",real,"rev-parse","--show-toplevel"],{
      env:{PATH:"/usr/bin:/bin",GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0"},encoding:"utf8",
      timeout:1500,maxBuffer:8192,stdio:["ignore","pipe","ignore"],
    }).trimEnd();
    // Do not run a parent checkout's package in a nested repository or worktree.
    return fs.realpathSync.native(gitRoot) === scope.root;
  } finally {db.close();}
}

function published(home:string,binding:HookBinding):boolean {
  const file=path.join(home,"hook-runtime",binding.backend+".json");
  assertSyncPathWithinRoot(home,file);
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat||!stat.isFile()||stat.nlink!==1||stat.size>2*1024*1024||(stat.mode&0o077))return false;
  const entries=z.array(z.object({binding:hookBindingSchema})).max(4096);
  const ledger=z.object({entries,pending:z.object({entries}).optional()}).safeParse(JSON.parse(fs.readFileSync(file,"utf8")));
  if(!ledger.success)return false;
  const contains=(rows:z.infer<typeof entries>)=>rows.some(row=>isDeepStrictEqual(row.binding,binding));
  // During a journaled write, only bindings present on both sides remain
  // admitted; new bindings wait for commit and removed bindings stop early.
  return contains(ledger.data.entries)&&(!ledger.data.pending||contains(ledger.data.pending.entries));
}
function authorized(home:string,binding:HookBinding):boolean {
  const approval = new HookApprovalStore(home).read().approvals[binding.id];
  return approval?.digest === binding.digest && approval.activations[binding.backend] === binding.activation&&published(home,binding);
}

export function readHookBinding(home:string,file:string):HookBinding {
  assertSyncPathWithinRoot(home,file);
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || stat.nlink!==1 || stat.size>64*1024 || (stat.mode&0o077)) throw new Error("Invalid hook binding");
  const binding=hookBindingSchema.parse(JSON.parse(fs.readFileSync(file,"utf8")));
  if(file!==path.join(hookBindingRoot(home,binding),"binding.json")) throw new Error("Invalid hook binding location");
  return binding;
}

export function normalizeHookInput(binding:HookBinding,value:unknown):Record<string,unknown>|null {
  if(!value || typeof value!=="object" || Array.isArray(value)) return null;
  const input=value as Record<string,unknown>;
  if(binding.backend==="antigravity"){
    // ACP/CLI global Hooks use the documented camelCase native protocol.
    // Ignore transcript paths, prompt text and all unrelated native metadata.
    const tool=input.toolCall;
    if(input.hookEventName!==binding.event||typeof input.conversationId!=="string"||
       typeof input.cwd!=="string"||!tool||typeof tool!=="object"||Array.isArray(tool))return null;
    const call=tool as Record<string,unknown>;
    if(typeof call.id!=="string"||typeof call.name!=="string")return null;
    const result:Record<string,unknown>={backend:binding.backend,hook_event_name:binding.event,
      session_id:input.conversationId,cwd:input.cwd,tool_name:call.name,tool_use_id:call.id};
    if(Object.hasOwn(call,"args"))result.tool_input=call.args;
    if(binding.event==="PostToolUse"){
      if(Object.hasOwn(input,"result"))result.tool_response=input.result;
      result.tool_outcome=typeof input.error==="string"?(input.error?"failure":"success"):"unknown";
      if(typeof input.error==="string"&&input.error)result.tool_error=input.error;
    }
    return result;
  }
  if(input.hook_event_name!==binding.event || typeof input.cwd!=="string" || typeof input.tool_name!=="string" || typeof input.session_id!=="string")return null;
  const normalized:Record<string,unknown>={backend:binding.backend};
  for(const field of allowedFields)if(Object.hasOwn(input,field))normalized[field]=input[field];
  // The generic Codex tool_response is tool-specific JSON, not an outcome
  // contract. Do not parse shell output text or arbitrary tool-return fields
  // as success/failure. Other adapters emit only native success events.
  if(binding.event==="PostToolUse")normalized.tool_outcome=binding.backend==="codex"?"unknown":"success";
  return normalized;
}

function runCommand(command:string,args:string[],cwd:string,payload:string,timeoutMs:number):Promise<string>{
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{
      cwd,detached:true,stdio:["pipe","pipe","ignore"],
      // No provider, SSH agent, MCP, Node loader or daemon credentials in the inherited environment.
      env:{PATH:path.dirname(process.execPath)+":/usr/bin:/bin:/usr/sbin:/sbin",LANG:"C.UTF-8"},
    });
    const chunks:Buffer[]=[];let bytes=0;let failure:Error|undefined;
    const kill=()=>{try{if(child.pid)process.kill(-child.pid,"SIGKILL");}catch{/* exited */}};
    const fail=(message:string)=>{failure??=new Error(message);kill();};
    const timer=setTimeout(()=>fail("Hook timed out"),timeoutMs);
    child.stdout.on("data",(chunk:Buffer)=>{
      bytes+=chunk.length;
      if(bytes>resultLimit)fail("Hook output exceeded limit");
      else if(!failure)chunks.push(chunk);
    });
    child.stdin.on("error",()=>{/* process may exit before reading stdin */});
    child.on("error",()=>fail("Hook could not start"));
    child.on("close",code=>{
      clearTimeout(timer);kill();
      if(failure || code!==0)reject(failure??new Error("Hook command failed"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(payload);
  });
}

export function translateHookResult(event:HookBinding["event"],output:string,backend?:NativeHookBackend):Record<string,unknown>|null {
  if(!output.trim())return null;
  const value:unknown=JSON.parse(output);
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid hook result");
  const result=value as Record<string,unknown>;
  if(!Object.keys(result).length)return null;
  if(event==="PreToolUse" && result.decision==="deny" && typeof result.reason==="string" &&
     result.reason.trim() && result.reason.length<=1000 &&
     Object.keys(result).every(key=>key==="decision"||key==="reason")){
    if(backend==="antigravity")return {decision:"deny",reason:result.reason};
    return {hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:result.reason}};
  }
  // An observer cannot change outputs or grant native permission.
  throw new Error("Unsupported hook result");
}

/** Every invocation uses a published byte snapshot and the current Host authorization.
 * A revocation prevents subsequent admissions; it does not undo a started process. */
export async function executePublishedHook(home:string,file:string,input:unknown):Promise<Record<string,unknown>|null>{
  const binding=readHookBinding(home,file);
  // Antigravity native configuration is shared with standalone surfaces.
  // This is launch routing, not a security boundary against the same OS user.
  if(binding.backend==="antigravity"&&process.env[ANTIGRAVITY_HOOK_SCOPE_ENV]!==path.resolve(home))return null;
  if(!authorized(home,binding))return null;
  const normalized=normalizeHookInput(binding,input);
  if(!normalized || !scopedCwd(binding,normalized.cwd as string))return null;
  let source;
  try {source=readHookPackage(binding.scope as HookScope,binding.name);} catch {return null;}
  if(source.summary.id!==binding.id || source.summary.digest!==binding.digest || source.summary.definition.event!==binding.event)return null;
  const root=hookBindingRoot(home,binding);
  const snapshot=readHookPackage({origin:"user",root},binding.name);
  if(snapshot.summary.digest!==binding.digest)throw new Error("Hook snapshot mismatch");
  const definition=snapshot.summary.definition;
  if(!definition.backends.includes(binding.backend))return null;
  const scriptRoot=path.join(root,"hooks",binding.name);
  const interpreter=definition.command==="node"?process.execPath:definition.command==="bash"?"/bin/bash":"/bin/sh";
  if(!authorized(home,binding))return null;
  const result=await runCommand(interpreter,definition.args,scriptRoot,JSON.stringify(normalized),definition.timeoutSeconds*1000);
  return translateHookResult(binding.event,result,binding.backend);
}
