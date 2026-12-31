import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse, modify, applyEdits, type ParseError } from "jsonc-parser";
import { z } from "zod";
import { HookApprovalStore, hookApprovalRevision, type HookApprovals } from "./hook-approvals.js";
import { listHookPackages, readHookPackage, type HookScope, type HookPackage, type HookBackend } from "./hook-packages.js";
import { ANTIGRAVITY_HOOK_SCOPE_ENV, hookBindingSchema, hookBindingRoot, readHookBinding, type HookBinding, type NativeHookBackend } from "./hook-runtime.js";
import { assertCommonContextGitClean, inspectCommonContextGitState, allowDirtyCommonContext } from "./common-context-git.js";
import { assertSyncPathWithinRoot } from "./sync-tree.js";
import { renderOpenCodeHookPlugin } from "./hook-opencode.js";
import { acquireHookLock } from "./hook-lock.js";

type JsonObject=Record<string,unknown>;
const eventSchema=z.enum(["PreToolUse","PostToolUse"]);
const groupSchema=z.object({matcher:z.literal("*").optional(),hooks:z.array(z.object({type:z.literal("command"),command:z.string(),timeout:z.number().int()}).strict()).length(1)}).strict();
const entrySchema=z.object({binding:hookBindingSchema,group:groupSchema}).strict();
type Entry=z.infer<typeof entrySchema>;
const entriesSchema=z.array(entrySchema).max(4096);
const digestSchema=z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema=z.object({
  entries:entriesSchema,
  // A dedicated generated plugin owns the entire file, unlike shared native JSON.
  nativeDigest:digestSchema.optional(),
  pending:z.object({before:digestSchema,after:digestSchema,entries:entriesSchema}).strict().optional(),
}).strict();
type Manifest=z.infer<typeof manifestSchema>;
export type HookPublicationDeps={nexusHome:string;sqlitePath:string;homes:Record<Exclude<NativeHookBackend,"antigravity">,string>;antigravityHome?:string;configuredBackends:()=>HookBackend[]};
const nativeBackends=["codex","claude","opencode","antigravity"] as const;
function antigravityKey(home:string):string{return "nexus-hooks-"+hash(path.resolve(home)).slice(0,24);}
function antigravityDefinition(entries:Entry[]):JsonObject|undefined{
  if(!entries.length)return undefined;
  const definition:JsonObject={enabled:true};
  for(const event of eventSchema.options){
    const groups=entries.filter(entry=>entry.binding.event===event).map(entry=>entry.group);
    if(groups.length)definition[event]=groups;
  }
  return definition;
}
export type HookPublicationState="excluded"|"unsupported"|"disabled"|"out_of_sync"|"conflict"|"published";
export type HookBackendPublication={backend:HookBackend;state:HookPublicationState;enabled:boolean;detail:string;runtime:"unverified";trust:"native_required"|"unverified"};

function hash(value:string|undefined):string {
  return createHash("sha256").update(value===undefined?"missing":"present:"+value).digest("hex");
}
function readText(file:string,max=2*1024*1024):string|undefined {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return undefined;
  if(!stat.isFile()||stat.nlink!==1||stat.size>max)throw new Error("Invalid Hook configuration file");
  return fs.readFileSync(file,"utf8");
}
function writeAtomic(file:string,before:string|undefined,after:string):void {
  if(before===after)return;
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const temporary=file+".tmp-"+randomUUID();
  try{
    fs.writeFileSync(temporary,after,{mode:0o600,flag:"wx"});
    if(readText(file)!==before)throw new Error("Hook configuration changed during publication");
    fs.renameSync(temporary,file);
  }finally{fs.rmSync(temporary,{force:true});}
}
function object(value:unknown):JsonObject {
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("Invalid native Hook object");
  return value as JsonObject;
}
function parseNative(text:string|undefined):{document:JsonObject;hooks:JsonObject} {
  const errors:ParseError[]=[];
  const document=object(text===undefined?{}:parse(text,errors,{allowTrailingComma:true}));
  if(errors.length)throw new Error("Invalid native Hook configuration");
  const hooks=document.hooks===undefined?{}:object(document.hooks);
  for(const event of eventSchema.options)if(hooks[event]!==undefined&&!Array.isArray(hooks[event]))throw new Error("Invalid native Hook group");
  return {document,hooks};
}
function quote(value:string):string { return "'"+value.replaceAll("'","'\"'\"'")+"'"; }
function runnerCommand(home:string,file:string,backend:NativeHookBackend):string {
  const current=fileURLToPath(import.meta.url);
  const entry=path.join(path.dirname(current),"hook-runner-cli"+path.extname(current));
  const argv=["/usr/bin/env","-i","PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    ...(backend==="antigravity"?[ANTIGRAVITY_HOOK_SCOPE_ENV+"="+path.resolve(home)]:[]),process.execPath,"--no-warnings"];
  if(entry.endsWith(".ts"))argv.push("--import",import.meta.resolve("tsx"));
  const command=[...argv,entry,home,file].map(quote).join(" ");
  // A copied registration or an unmarked invocation must not run a Nexus package.
  return backend==="antigravity"?
    'if [ "${'+ANTIGRAVITY_HOOK_SCOPE_ENV+'-}" = '+quote(path.resolve(home))+' ]; then exec '+command+"; else printf '%s\\n' '{}'; fi":command;
}
function scopeKey(scope:HookScope):string {
  return scope.origin==="project"?JSON.stringify([scope.origin,scope.projectId,scope.rootId,scope.root]):scope.origin;
}
function isInside(root:string,file:string):boolean {
  const relative=path.relative(root,file);
  return Boolean(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep)&&!path.isAbsolute(relative);
}
function nativePath(deps:HookPublicationDeps,backend:NativeHookBackend):string {
  if(backend==="antigravity"){
    if(!deps.antigravityHome)throw new Error("Antigravity home unavailable");
    const home=path.resolve(deps.antigravityHome),file=path.join(home,"config","hooks.json");
    assertSyncPathWithinRoot(home,file);
    return file;
  }
  const home=path.resolve(deps.homes[backend]);
  // Other backends require private Nexus homes.
  if(!isInside(path.resolve(deps.nexusHome),home))throw new Error("Backend home is not isolated under Nexus home");
  assertSyncPathWithinRoot(deps.nexusHome,home);
  const file=backend==="opencode"?path.join(home,"plugins","nexus-native-hooks.js"):
    path.join(home,backend==="codex"?"hooks.json":"settings.json");
  assertSyncPathWithinRoot(deps.nexusHome,file);
  return file;
}
function supported(deps:HookPublicationDeps,backend:HookBackend,event:string):backend is NativeHookBackend {
  if(!nativeBackends.some(candidate=>candidate===backend))return false;
  if(!eventSchema.safeParse(event).success)return false;
  if(process.platform!=="darwin"&&process.platform!=="linux")return false;
  if(!deps.configuredBackends().includes(backend))return false;
  // PostToolUse follows each backend's native emission semantics.
  // Codex also emits after unsuccessful commands; no success inference here.
  try{nativePath(deps,backend);return true;}catch{return false;}
}
function manifestPath(deps:HookPublicationDeps,backend:NativeHookBackend):string {
  const file=path.join(deps.nexusHome,"hook-runtime",backend+".json");
  assertSyncPathWithinRoot(deps.nexusHome,file);
  return file;
}
function loadProjection(deps:HookPublicationDeps,backend:NativeHookBackend) {
  const file=nativePath(deps,backend),manifestFile=manifestPath(deps,backend);
  const before=readText(file),manifestBefore=readText(manifestFile);
  const manifest:Manifest=manifestBefore===undefined?{entries:[]}:manifestSchema.parse(JSON.parse(manifestBefore));
  let entries=manifest.entries;
  let nativeDigest=manifest.nativeDigest??hash(undefined);
  if(manifest.pending){
    if(hash(before)===manifest.pending.after){
      entries=manifest.pending.entries;
      nativeDigest=manifest.pending.after;
    }else if(hash(before)!==manifest.pending.before)throw new Error("Unresolved Hook publication");
  }
  if(backend==="opencode"){
    if(hash(before)!==nativeDigest||new Set(entries.map(entry=>entry.binding.id)).size!==entries.length||
       entries.some(entry=>entry.binding.backend!==backend))
      throw new Error("Managed OpenCode Hook plugin changed");
    const generatedCurrent=before===undefined?entries.length===0:before===renderOpenCodeHookPlugin(entries.flatMap(entry=>entry.group.hooks.map(hook=>({...hook,event:entry.binding.event}))));
    return {file,before,manifestFile,manifestBefore,entries,hooks:{} as JsonObject,generatedCurrent};
  }
  if(backend==="antigravity"){
    const document=object(before===undefined?{}:JSON.parse(before));
    const key=antigravityKey(deps.nexusHome);
    if(new Set(entries.map(entry=>entry.binding.id)).size!==entries.length||
       entries.some(entry=>entry.binding.backend!==backend)||
       !isDeepStrictEqual(document[key],antigravityDefinition(entries)))
      throw new Error("Managed Antigravity Hook registration changed");
    // A different owner must never copy our managed command into a second group.
    for(const [name,value] of Object.entries(document)){
      if(name!==key&&JSON.stringify(value).includes(path.join(deps.nexusHome,"hook-runtime")))
        throw new Error("Unrecognized managed Antigravity Hook registration");
    }
    return {file,before,manifestFile,manifestBefore,entries,hooks:{} as JsonObject,generatedCurrent:true};
  }
  const {hooks}=parseNative(before);
  const ids=new Set<string>();
  for(const entry of entries){
    if(entry.binding.backend!==backend || ids.has(entry.binding.id))throw new Error("Invalid Hook publication ownership");
    ids.add(entry.binding.id);
    const rows=(hooks[entry.binding.event]??[]) as unknown[];
    if(rows.filter(group=>isDeepStrictEqual(group,entry.group)).length!==1)throw new Error("Managed native Hook changed");
  }
  // A command that points at our private runtime but is not in the owned ledger
  // must not be adopted, duplicated or silently removed.
  for(const event of Object.keys(hooks)){
    const rows=hooks[event];
    if(!Array.isArray(rows))continue;
    for(const group of rows){
      const handlers=group&&typeof group==="object"&&!Array.isArray(group)?(group as JsonObject).hooks:null;
      if(!Array.isArray(handlers))continue;
      const managed=handlers.some(handler=>handler&&typeof handler==="object"&&typeof (handler as JsonObject).command==="string"&&
        ((handler as JsonObject).command as string).includes(path.join(deps.nexusHome,"hook-runtime")));
      if(managed&&!entries.some(entry=>entry.binding.event===event&&isDeepStrictEqual(entry.group,group)))
        throw new Error("Unrecognized managed Hook registration");
    }
  }
  return {file,before,manifestFile,manifestBefore,entries,hooks,generatedCurrent:true};
}
function createEntry(deps:HookPublicationDeps,pkg:HookPackage,backend:NativeHookBackend,activation:string):Entry {
  const binding:HookBinding={id:pkg.summary.id,name:pkg.summary.name,digest:pkg.summary.digest,activation,
    backend,event:pkg.summary.definition.event,scope:pkg.scope,sqlitePath:deps.sqlitePath};
  const root=hookBindingRoot(deps.nexusHome,binding);
  const file=path.join(root,"binding.json");
  assertSyncPathWithinRoot(deps.nexusHome,root);
  if(!fs.existsSync(root)){
    fs.mkdirSync(path.dirname(root),{recursive:true,mode:0o700});
    const tmp=fs.mkdtempSync(path.join(path.dirname(root),".prepare-"));
    try {
      fs.writeFileSync(path.join(tmp,"binding.json"),JSON.stringify(binding),{mode:0o600,flag:"wx"});
      for(const [relative,bytes] of pkg.files){
        const target=path.join(tmp,"hooks",binding.name,relative);
        fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
        fs.writeFileSync(target,bytes,{mode:0o400,flag:"wx"});
      }
      fs.renameSync(tmp,root);
    }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  }
  if(!isDeepStrictEqual(readHookBinding(deps.nexusHome,file),binding)||
    readHookPackage({origin:"user",root},binding.name).summary.digest!==binding.digest)throw new Error("Published Hook snapshot differs");
  return {binding,group:{...(backend==="antigravity"?{matcher:"*" as const}:{}),hooks:[{type:"command",command:runnerCommand(deps.nexusHome,file,backend),
    timeout:pkg.summary.definition.timeoutSeconds+15}]}};
}
function desiredEntries(deps:HookPublicationDeps,backend:NativeHookBackend,scopes:HookScope[],registry:HookApprovals):Entry[]{
  const entries:Entry[]=[];
  for(const scope of scopes)for(const item of listHookPackages(scope)){
    const approval=registry.approvals[item.id],activation=approval?.activations[backend];
    if(!activation||!item.definition||approval.digest!==item.digest||!supported(deps,backend,item.definition.event))continue;
    const pkg=readHookPackage(scope,item.name);
    if(pkg.summary.digest!==approval.digest)throw new Error("Hook source changed during publication");
    entries.push(createEntry(deps,pkg,backend,activation));
  }
  return entries;
}

export class HookPublisher {
  constructor(readonly deps:HookPublicationDeps) {}
  canEnable(backend:HookBackend,event:string):boolean {return supported(this.deps,backend,event);}
  inspect(scopes:HookScope[],registry:HookApprovals) {
    const projections=new Map<NativeHookBackend,ReturnType<typeof loadProjection>|null>();
    for(const backend of nativeBackends)try{projections.set(backend,loadProjection(this.deps,backend));}catch{projections.set(backend,null);}
    return scopes.flatMap(scope=>listHookPackages(scope).map(item=>{
      const approval=registry.approvals[item.id];
      const backends=(item.definition?.backends??[]).map((backend):HookBackendPublication=>{
        const enabled=Boolean(approval?.activations[backend]);
        const base={backend,enabled,runtime:"unverified" as const,trust:backend==="codex"?"native_required" as const:"unverified" as const};
        if(!this.canEnable(backend,item.definition!.event))return {...base,state:"unsupported",detail:"Native event or isolated Backend home not verified."};
        const projection=projections.get(backend as NativeHookBackend);
        if(!projection)return {...base,state:"conflict",detail:"Native configuration or publication ownership needs review."};
        const entry=projection.entries.find(row=>row.binding.id===item.id);
        if(!enabled)return {...base,state:entry?"out_of_sync":"disabled",detail:entry?"Disabled; publish to remove the old registration.":"Not enabled."};
        if(approval?.digest!==item.digest)return {...base,state:"out_of_sync",detail:"Source changed; previous authorization cannot execute."};
        if(entry?.binding.digest===item.digest&&entry.binding.activation===approval?.activations[backend]){
          try{
            const root=hookBindingRoot(this.deps.nexusHome,entry.binding);
            if(!isDeepStrictEqual(readHookBinding(this.deps.nexusHome,path.join(root,"binding.json")),entry.binding)||
              readHookPackage({origin:"user",root},entry.binding.name).summary.digest!==item.digest)throw new Error("Snapshot drift");
            if(!projection.generatedCurrent||entry.group.hooks[0]?.command!==runnerCommand(this.deps.nexusHome,path.join(root,"binding.json"),entry.binding.backend))
              return {...base,state:"out_of_sync",detail:"Runtime entry changed; publish again."};
            const eventDetail=item.definition!.event==="PostToolUse"?
              backend==="codex"||backend==="antigravity"?" Includes unsuccessful tool results; outcome may be unknown.":" Successful tool events only.":"";
            return {...base,state:"published",detail:"Native registration and snapshot confirmed. Runtime execution is unverified."+eventDetail};
          }catch{return {...base,state:"conflict",detail:"Published executable snapshot differs."};}
        }
        return {...base,state:"out_of_sync",detail:"Publish required."};
      });
      return {...item,backends};
    }));
  }
  /** Read-only check of the selected scope, including removed sources whose
   * native registrations are still present. Native execution is not inferred. */
  check(scopes:HookScope[],registry:HookApprovals) {
    const issues:Array<{backend?:HookBackend;id?:string;code:string}>=[];
    for(const scope of scopes)if(scope.origin==="common"&&!allowDirtyCommonContext()&&
      inspectCommonContextGitState(scope.root).dirtyEntries.length)issues.push({code:"common_source_dirty"});
    const items=this.inspect(scopes,registry);
    for(const item of items){
      if(item.problem)issues.push({id:item.id,code:item.problem});
      for(const row of item.backends)
        if(row.state==="out_of_sync"||row.state==="conflict"||row.state==="unsupported"&&row.enabled&&this.deps.configuredBackends().includes(row.backend))
          issues.push({id:item.id,backend:row.backend,code:row.state});
    }
    const keys=new Set(scopes.map(scopeKey));
    for(const backend of nativeBackends){
      // Unsupported homes are not touched; a desired enabled binding is
      // already reported above. Inspect previously owned projections even if
      // the backend is no longer configured.
      try{nativePath(this.deps,backend);}catch{continue;}
      if(!this.deps.configuredBackends().includes(backend)&&!fs.existsSync(manifestPath(this.deps,backend)))continue;
      try{
        const projection=loadProjection(this.deps,backend);
        for(const entry of projection.entries.filter(row=>keys.has(scopeKey(row.binding.scope)))){
          const item=items.find(row=>row.id===entry.binding.id);
          const state=item?.backends.find(row=>row.backend===backend);
          if(!state||state.state==="unsupported")
            issues.push({id:entry.binding.id,backend,code:"obsolete_registration"});
        }
      }catch{
        if(!issues.some(row=>row.backend===backend&&row.code==="conflict"))
          issues.push({backend,code:"conflict"});
      }
    }
    return {ok:issues.length===0,scope:"configuration_only" as const,issues};
  }
  publish(scopes:HookScope[],expectedRevision:string,onlyBackends?:readonly HookBackend[]) {
    const deps=this.deps;
    for(const scope of scopes)if(scope.origin==="common")assertCommonContextGitClean(scope.root);
    fs.mkdirSync(deps.nexusHome,{recursive:true,mode:0o700});
    const release=acquireHookLock(deps.nexusHome,path.join(deps.nexusHome,"hook-runtime.lock.sqlite"));
    try {
      const registry=new HookApprovalStore(deps.nexusHome).read();
      if(hookApprovalRevision(registry)!==expectedRevision)throw new Error("Hook authorization changed");
      const keys=new Set(scopes.map(scopeKey));
      const outcomes:Record<string,{ok:boolean;detail:string}>={};
      for(const backend of nativeBackends){
        // A retry narrows the write set, never replays prior source or authorization.
        if(onlyBackends){
          if(!onlyBackends.includes(backend))continue;
          outcomes[backend]={ok:false,detail:"Requested backend is no longer available."};
        }
        if(backend==="antigravity"&&!deps.antigravityHome)continue;
        // A disabled backend cannot receive new entries, but its owned native
        // registrations still need reconciliation for the selected scope.
        if(!deps.configuredBackends().includes(backend)&&!fs.existsSync(manifestPath(deps,backend)))continue;
        let releaseShared:(()=>void)|undefined;
        try{
          // Keep the Antigravity native file lock compatible with offline migration.
          if(backend==="antigravity"&&(Object.values(registry.approvals).some(row=>row.activations.antigravity)||fs.existsSync(manifestPath(deps,backend)))){
            const file=nativePath(deps,backend)+".nexus.lock.sqlite";
            releaseShared=acquireHookLock(deps.antigravityHome!,file);
          }
          const projection=loadProjection(deps,backend);
          const desired=desiredEntries(deps,backend,scopes,registry);
          const previous=projection.entries.filter(entry=>keys.has(scopeKey(entry.binding.scope)));
          const remaining=projection.entries.filter(entry=>!keys.has(scopeKey(entry.binding.scope)));
          const next=[...remaining,...desired];
          if(isDeepStrictEqual(previous,desired)&&projection.manifestBefore===undefined) {
            outcomes[backend]={ok:true,detail:"No managed registrations."};continue;
          }
          const hooks={...projection.hooks};
          for(const event of eventSchema.options){
            const rows=(hooks[event]??[]) as unknown[];
            const owned=previous.filter(entry=>entry.binding.event===event);
            const replacements=desired.filter(entry=>entry.binding.event===event);
            const used=new Set<string>();
            const updated=rows.flatMap(group=>{
              const old=owned.find(entry=>isDeepStrictEqual(group,entry.group));
              if(!old)return [group];
              const replacement=replacements.find(entry=>entry.binding.id===old.binding.id);
              if(!replacement)return [];
              used.add(replacement.binding.id);return [replacement.group];
            });
            updated.push(...replacements.filter(entry=>!used.has(entry.binding.id)).map(entry=>entry.group));
            if(updated.length||Object.hasOwn(hooks,event))hooks[event]=updated;
          }
          if(hookApprovalRevision(new HookApprovalStore(deps.nexusHome).read())!==expectedRevision)throw new Error("Hook authorization changed");
          const after=backend==="opencode"?renderOpenCodeHookPlugin(next.flatMap(entry=>entry.group.hooks.map(hook=>({...hook,event:entry.binding.event})))):
            backend==="antigravity"?(isDeepStrictEqual(antigravityDefinition(projection.entries),antigravityDefinition(next))?projection.before:
              applyEdits(projection.before??"{}\n",modify(projection.before??"{}\n",[antigravityKey(deps.nexusHome)],antigravityDefinition(next),{formattingOptions:{insertSpaces:true,tabSize:2}}))):
            isDeepStrictEqual(hooks,projection.hooks)?projection.before:
            applyEdits(projection.before??"{}\n",modify(projection.before??"{}\n",["hooks"],hooks,{formattingOptions:{insertSpaces:true,tabSize:2}}));
          const committed:Manifest={entries:next,...(backend==="opencode"?{nativeDigest:hash(after)}:{})};
          const committedText=JSON.stringify(committed,null,2)+"\n";
          if(after!==undefined&&after!==projection.before){
            const pending:Manifest={entries:projection.entries,...(backend==="opencode"?{nativeDigest:hash(projection.before)}:{}),
              pending:{before:hash(projection.before),after:hash(after),entries:next}};
            const journal=JSON.stringify(pending,null,2)+"\n";
            writeAtomic(projection.manifestFile,projection.manifestBefore,journal);
            writeAtomic(projection.file,projection.before,after);
            writeAtomic(projection.manifestFile,journal,committedText);
          }else if(projection.manifestBefore!==undefined||next.length){
            writeAtomic(projection.manifestFile,projection.manifestBefore,committedText);
          }
          loadProjection(deps,backend);
          outcomes[backend]={ok:true,detail:"Native registration read-back confirmed; runtime not confirmed."};
        }catch{outcomes[backend]={ok:false,detail:"Hook publication unavailable or native configuration conflict."};}
        finally{releaseShared?.();}
      }
      return outcomes;
    }finally{release();}
  }
}

/** Transfer or remove just the Host-owned group, using the existing Hook ledger. */
export function migrateLegacyAntigravityHooks(
  nexusHome: string, legacyHome: string, targetHome: string, cleanup: boolean
): boolean {
  const relative = path.join("config", "hooks.json");
  const legacyFile = path.join(legacyHome, relative);
  const targetFile = path.join(targetHome, relative);
  const ledgerFile = path.join(nexusHome, "hook-runtime", "antigravity.json");
  assertSyncPathWithinRoot(nexusHome, ledgerFile);
  assertSyncPathWithinRoot(nexusHome, targetFile);
  assertSyncPathWithinRoot(path.dirname(legacyHome), legacyFile);
  const release = acquireHookLock(nexusHome, path.join(nexusHome, "hook-runtime.lock.sqlite"));
  try {
    const ledger = readText(ledgerFile);
    const manifest = ledger === undefined ? {entries: []} : manifestSchema.parse(JSON.parse(ledger));
    if (manifest.pending) throw new Error("Finish pending Antigravity Hook publication before migrating");
    if (manifest.entries.some(entry => entry.binding.backend !== "antigravity") ||
        new Set(manifest.entries.map(entry => entry.binding.id)).size !== manifest.entries.length) {
      throw new Error("Invalid Antigravity Hook ownership ledger");
    }
    // The scope marker identifies the Nexus Host, so the same command and
    // committed ledger remain valid at the new location.
    const key = antigravityKey(nexusHome);
    const expected = antigravityDefinition(manifest.entries);
    const releaseLegacy = cleanup && fs.existsSync(legacyFile)
      ? acquireHookLock(legacyHome, legacyFile + ".nexus.lock.sqlite") : undefined;
    try {
      const legacyText = readText(legacyFile);
      const targetText = readText(targetFile);
      const legacyGroup = legacyText === undefined ? undefined : object(JSON.parse(legacyText))[key];
      const targetGroup = targetText === undefined ? undefined : object(JSON.parse(targetText))[key];
      if ((legacyGroup !== undefined && !isDeepStrictEqual(legacyGroup, expected)) ||
          (targetGroup !== undefined && !isDeepStrictEqual(targetGroup, expected))) {
        throw new Error("Antigravity Hook group differs from the ownership ledger");
      }
      if (isDeepStrictEqual(targetGroup, expected)) {
        if (!cleanup || legacyText === undefined || legacyGroup === undefined) return false;
        writeAtomic(legacyFile, legacyText, applyEdits(legacyText, modify(legacyText, [key], undefined, {})));
        return true;
      }
      if (cleanup || legacyGroup === undefined) {
        throw new Error("The Nexus Antigravity directory is missing the registered Hook group");
      }
      const target = targetText ?? "{}\n";
      writeAtomic(targetFile, targetText, applyEdits(target, modify(target, [key], expected,
        { formattingOptions: { insertSpaces: true, tabSize: 2 } })));
      return true;
    } finally {
      releaseLegacy?.();
    }
  } finally {
    release();
  }
}
