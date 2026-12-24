import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {z} from "zod";
import {APP_WORKSPACE_ID as WS} from "../config/workspace.js";
import {loadNexusConfig} from "../config/product-config.js";
import type {Env} from "../config/env.js";
import type {AgentBackendPort,BackendKind} from "../backends/port.js";
import {BACKEND_KINDS,type ModelInfo} from "../backends/contract.js";
import {listAllBackendModels} from "../backends/model-catalog.js";
import type {ConversationService} from "../conversations/service.js";
import type {SourceWorkTarget} from "../storage/conversation-repository.js";
import type {SqliteStore,TaskEntry} from "../storage/sqlite.js";
import {projectWorkRoots,WorkTargetError} from "../projects/worktrees.js";
import {sameExecutionTarget} from "../projects/work-target.js";
import {isWithinRoot,type RegisteredProjectRoot} from "../projects/workspace-reader.js";
import {findRepoRoot} from "../codex/path-utils.js";
import {MarkdownStoreError} from "../context/markdown-store.js";
import {observeSubagentAvailability,subagentModelAvailability,subagentSelectionSchema,workerSettingsSchema,type SubagentStore,type WorkerSettings,type SubagentSelection,type SubagentTaskProvenance} from "../context/subagent-definitions.js";
import {resolveMarkdownContextTarget,ContextTargetError} from "../context/markdown-context-target.js";

export const subagentRunRequestSchema=z.object({
  clientRequestId:z.string().uuid(),
  selection:subagentSelectionSchema,
  objective:z.string().max(16000).refine(value=>Boolean(value.trim())&&!value.includes("\0")),
  noGoal:z.boolean().default(false),
  parentTaskId:z.string().uuid().optional()
}).strict();
export type SubagentRunRequest=z.infer<typeof subagentRunRequestSchema>;

export class SubagentDispatchError extends Error {
  constructor(readonly code:string,readonly statusCode=409){super(code);}
}
type DispatchDeps={
  store:SqliteStore;service:ConversationService;definitions:SubagentStore;
  agent:AgentBackendPort;env:Env;repoRoot:string;nexusHome:string;
  resolveBackend:(id:string)=>BackendKind;
  providerMaintenanceActive:()=>boolean;
};
export type PreparedSubagentTask={
  taskId:string;
  conversationId:string;
  cwd:string;
  noGoal:boolean;
  subagent:SubagentTaskProvenance;
  prompt:string;
  command:(promptPath:string)=>string[];
  commandDisplay:string;
};

export function subagentTaskReceipt(task:TaskEntry){
  if(!task.subagent)throw new SubagentDispatchError("subagent_task_not_found",404);
  const {requestHash:_,checkoutRoot:__,parentGeneration:___,...subagent}=task.subagent;
  return {taskId:task.id,conversationId:task.conversationId,status:task.status,
    subagent,exitCode:task.exitCode??null};
}
function executable(configured:string):string {
  if(!configured||configured.startsWith("-")||configured.includes("\0"))throw new SubagentDispatchError("subagent_launcher_unavailable",503);
  const candidates=path.isAbsolute(configured)?[configured]:configured.includes(path.sep)?[]:
    (process.env.PATH??"/usr/bin:/bin").split(path.delimiter).filter(dir=>path.isAbsolute(dir)).map(dir=>path.join(dir,configured));
  for(const file of candidates){
    try{fs.accessSync(file,fs.constants.X_OK);if(fs.statSync(file).isFile())return fs.realpathSync.native(file);}catch{/* Check next PATH entry. */}
  }
  throw new SubagentDispatchError("subagent_launcher_unavailable",503);
}
function canonicalDir(value:string){
  if(!path.isAbsolute(value)||fs.realpathSync.native(value)!==value||!fs.statSync(value).isDirectory())
    throw new SubagentDispatchError("subagent_target_unavailable");
}

/** One managed launch uses one immutable definition snapshot and the existing task runner.
 * The parent keeps control of the assignment and result acceptance.
 */
export class SubagentDispatcher {
  constructor(private readonly deps:DispatchDeps){}
  withParentLock<T>(id:string,operation:()=>Promise<T>):Promise<T>{
    return this.deps.service.withThreadLock(id,operation);
  }
  private requestHash(id:string,actor:string,input:SubagentRunRequest){
    return createHash("sha256").update(JSON.stringify([WS,id,actor,input])).digest("hex");
  }
  replay(id:string,actor:string,input:SubagentRunRequest):TaskEntry|null {
    const existing=this.deps.store.getTask(input.clientRequestId);
    if(!existing)return null;
    if(existing.workspaceId!==WS||existing.conversationId!==id||existing.subagent?.requestHash!==this.requestHash(id,actor,input))
      throw new SubagentDispatchError("subagent_request_conflict");
    return existing;
  }
  private parent(id:string,generation:number):{target:SourceWorkTarget;root:RegisteredProjectRoot|null;backend:BackendKind}{
    const {store,service}=this.deps;
    const thread=store.conversations.get(WS,id);
    if(!thread||store.conversations.isDeleted(WS,id))throw new SubagentDispatchError("conversation_not_found",404);
    if(thread.archivedAt||thread.generation!==generation||store.conversations.requiresRecovery(WS,id))
      throw new SubagentDispatchError("subagent_parent_changed");
    if(this.deps.providerMaintenanceActive()||store.host.executionBlocked())
      throw new SubagentDispatchError("subagent_host_busy");
    const target=service.resolveConversationWorkTarget(id);
    if(!target)throw new SubagentDispatchError("subagent_work_target_required");
    canonicalDir(target.workingDir);
    const root=target.projectId?projectWorkRoots(store,WS,target.projectId)?.roots.find(item=>item.canonicalPath===target.checkoutRoot)??null:null;
    if(target.projectId&&!root)throw new SubagentDispatchError("subagent_target_unavailable");
    return {target,root,backend:thread.executionHeadGeneration===thread.generation&&thread.executionHeadBackend?thread.executionHeadBackend:this.deps.resolveBackend(id)};
  }
  private repositoryCwd(parent:ReturnType<SubagentDispatcher["parent"]>):string {
    const {root,target}=parent;
    if(!root||!target.projectId||findRepoRoot(root.canonicalPath)!==root.canonicalPath)
      throw new SubagentDispatchError("subagent_target_unavailable");
    return resolveMarkdownContextTarget(this.deps,"subagent",{scope:"repo",projectId:target.projectId,rootId:root.rootId}).cwd;
  }
  private definition(parent:ReturnType<SubagentDispatcher["parent"]>,selection:SubagentSelection):{settings:WorkerSettings;instructions:string;description:string|null}{
    if(selection.kind==="model")return {settings:selection.settings,instructions:"",description:null};
    const cwd=selection.scope==="repository"?this.repositoryCwd(parent):this.deps.repoRoot;
    try{
      const found=this.deps.definitions.resolve({cwd,name:selection.name,scope:selection.scope==="repository"?"repo":selection.scope,revision:selection.revision});
      const {description,instructions,...settings}=found.definition;
      return {settings:workerSettingsSchema.parse(settings),instructions,description};
    }catch(error){
      if(error instanceof MarkdownStoreError)throw new SubagentDispatchError(error.code,error.code==="subagent_not_found"?404:409);
      throw error;
    }
  }
  private permission(parent:ReturnType<SubagentDispatcher["parent"]>,settings:WorkerSettings){
    // Managed remote dispatch never bypasses approvals. A writable worker is
    // only admitted when the running Codex policy and exact checkout permit it.
    // Other providers' tool permissions are not equivalent to an OS sandbox.
    if(settings.sandbox==="danger-full-access")throw new SubagentDispatchError("subagent_permission_unavailable",403);
    if(settings.sandbox==="read-only")return;
    const {root,backend}=parent;
    const {env,store,nexusHome}=this.deps;
    const configured=loadNexusConfig({nexusHome}).config;
    const permits=(mode:string)=>mode==="workspace-write"||mode==="danger-full-access";
    if(backend!=="codex"||settings.backend!=="codex"||!root||root.access!=="read_write"||
      !permits(env.CODEX_SANDBOX_MODE)||env.CODEX_APPROVAL_POLICY!=="never"||store.getSettings().approvalPolicy!=="never"||
      (configured&&(!permits(configured.backends.codex.sandboxMode)||configured.backends.codex.approvalPolicy!=="never"))||
      [...(root.readOnlyPaths??[]),...(root.excludedPaths??[]).filter(locked=>fs.lstatSync(locked,{throwIfNoEntry:false})!==undefined)]
        .some(locked=>isWithinRoot(locked,root.canonicalPath)||isWithinRoot(root.canonicalPath,locked)))
      throw new SubagentDispatchError("subagent_permission_unavailable",403);
  }
  private launcher(parent:ReturnType<SubagentDispatcher["parent"]>,settings:WorkerSettings,requestedParent?:BackendKind){
    this.permission(parent,settings);
    if(requestedParent)this.permission({...parent,backend:requestedParent},settings);
    // The CLI launcher cannot transfer a Codex provider override or implicit default alias.
    if((settings.backend==="codex"&&settings.model.includes("/"))||settings.model==="default"||settings.model.endsWith(":default"))
      throw new SubagentDispatchError("subagent_launcher_model_unsupported");
    const {env,repoRoot,nexusHome}=this.deps;
    const configured=loadNexusConfig({nexusHome}).config;
    const active=this.deps.agent.listConfiguredBackends?.();
    if((active&&!active.includes(settings.backend))||(configured&&!configured.backends[settings.backend].enabled))
      throw new SubagentDispatchError("subagent_backend_unavailable");
    const commands={codex:env.CODEX_COMMAND,claude:env.CLAUDE_COMMAND,opencode:env.OPENCODE_COMMAND,antigravity:env.ANTIGRAVITY_COMMAND};
    const binary=executable(commands[settings.backend]);
    const launcher=path.join(repoRoot,"scripts/lib/subagent-worker.sh");
    if(!fs.existsSync(launcher)||!fs.statSync(launcher).isFile())throw new SubagentDispatchError("subagent_launcher_unavailable",503);
    return {binary,launcher};
  }
  /** Selection validation is shared by Composer send and managed dispatch. It does
   * not reserve, launch, or persist a worker until the parent assigns an objective.
   */
  async prepareSelection(id:string,generation:number,selection:SubagentSelection,requestedParent?:BackendKind){
    const parent=this.parent(id,generation);
    const first=this.definition(parent,selection);
    this.launcher(parent,first.settings,requestedParent);
    const availability=await observeSubagentAvailability(this.deps.agent,first.settings);
    if(availability!=="available")throw new SubagentDispatchError("subagent_"+availability,availability==="unverified"?503:409);
    return ()=>{
      const current=this.parent(id,generation);
      const {settings,instructions}=this.definition(current,selection);
      if(!sameExecutionTarget(current.target,parent.target)||current.backend!==parent.backend||
        JSON.stringify(settings)!==JSON.stringify(first.settings)||instructions!==first.instructions)
        throw new SubagentDispatchError("subagent_parent_changed");
      return {current,settings,instructions,...this.launcher(current,settings,requestedParent)};
    };
  }
  async complete(id:string,query:string){
    const thread=this.deps.store.conversations.get(WS,id);
    if(!thread)throw new SubagentDispatchError("conversation_not_found",404);
    const parent=this.parent(id,thread.generation);
    const requestedParent=this.deps.resolveBackend(id);
    const needle=query.trim().toLowerCase();
    const active=this.deps.agent.listConfiguredBackends?.()??[requestedParent];
    const config=loadNexusConfig({nexusHome:this.deps.nexusHome}).config;
    const backends=BACKEND_KINDS.filter(backend=>active.includes(backend)&&(!config||config.backends[backend].enabled));
    const catalog=new Map<BackendKind,ModelInfo[]>();
    const unavailableBackends:BackendKind[]=[];
    await Promise.all(backends.map(async backend=>{
      try{catalog.set(backend,(await listAllBackendModels(this.deps.agent,backend)).data);}
      catch{unavailableBackends.push(backend);}
    }));
    // Re-read the target and source catalog after the provider observation.
    const current=this.parent(id,thread.generation);
    if(!sameExecutionTarget(current.target,parent.target)||current.backend!==parent.backend||requestedParent!==this.deps.resolveBackend(id))
      throw new SubagentDispatchError("subagent_parent_changed");
    const items:Array<{kind:"subagent";label:string;detail:string;description:string|null;reference:{kind:"subagent";selection:SubagentSelection};unavailable?:string}>=[];
    const add=(selection:SubagentSelection,settings:WorkerSettings,label:string,detail:string,description:string|null)=>{
      let unavailable:string|undefined;
      try{
        this.launcher(current,settings,requestedParent);
        const models=catalog.get(settings.backend);
        const availability=models?subagentModelAvailability(models,settings):"unverified";
        if(availability!=="available")unavailable="subagent_"+availability;
      }catch(error){unavailable=subagentDispatchFailure(error).error;}
      items.push({kind:"subagent",label,detail,description,reference:{kind:"subagent",selection},...(unavailable?{unavailable}:{})});
    };
    let repoCwd:string|undefined;
    try{repoCwd=this.repositoryCwd(current);}catch{/* Only shared definitions are eligible without an authorized repository source. */}
    const cwd=repoCwd??this.deps.repoRoot;
    const definitions=this.deps.definitions.catalog(cwd,repoCwd?["repo","user","common"]:["user","common"]);
    for(const row of definitions){
      if(items.length>=31)break;
      if(row.problem||!row.metadata)continue;
      const {description,...settings}=row.metadata;
      const scope=row.scope==="repo"?"repository":row.scope;
      const detail=scope+" · "+settings.backend+":"+settings.model+" · "+settings.sandbox+(settings.reasoningEffort?" · "+settings.reasoningEffort:"");
      if(![row.name,description,detail].some(value=>value.toLowerCase().includes(needle)))continue;
      try{
        const found=this.deps.definitions.read({cwd,scope:row.scope,name:row.name});
        const selection:SubagentSelection={kind:"named",scope,name:row.name,revision:found.revision};
        // Verify the exact revision/identity, not only the catalog metadata.
        const resolved=this.definition(current,selection);
        const actual=resolved.settings;
        const actualDetail=scope+" · "+actual.backend+":"+actual.model+" · "+actual.sandbox+(actual.reasoningEffort?" · "+actual.reasoningEffort:"");
        const actualDescription=resolved.description??"";
        if([row.name,actualDescription,actualDetail].some(value=>value.toLowerCase().includes(needle)))
          add(selection,actual,row.name,actualDetail,actualDescription.slice(0,500));
      }catch{/* Invalid or conflicting definitions are repaired in Context. */}
    }
    for(const backend of backends){
      if(items.length>=31)break;
      const seen=new Set<string>();
      for(const model of catalog.get(backend)??[]){
        if(items.length>=31)break;
        if(seen.has(model.model))continue;
        seen.add(model.model);
        const label=backend+":"+model.model;
        if(![label,model.displayName].some(value=>value.toLowerCase().includes(needle)))continue;
        const parsed=workerSettingsSchema.safeParse({backend,model:model.model,reasoningEffort:null,sandbox:"read-only"});
        if(!parsed.success)continue;
        add({kind:"model",settings:parsed.data},parsed.data,label,"Read-only · Default effort",model.displayName);
      }
    }
    // Named roles first, then model IDs. An unavailable option is never silently substituted.
    return {items:items.slice(0,30),truncated:items.length>30,unavailableBackends:BACKEND_KINDS.filter(backend=>unavailableBackends.includes(backend))};
  }
  async prepare(id:string,actor:string,input:SubagentRunRequest):Promise<()=>PreparedSubagentTask>{
    const thread=this.deps.store.conversations.get(WS,id);
    if(!thread)throw new SubagentDispatchError("conversation_not_found",404);
    const validate=await this.prepareSelection(id,thread.generation,input.selection);
    return ()=>{
    const {current,settings,instructions,binary,launcher}=validate();
    const {env,nexusHome}=this.deps;
    const prompt=[
      "You are a worker explicitly assigned by a parent Nexus Thread. Perform only the stated objective. Return evidence and results for the parent to review. Do not re-dispatch the assignment or expand its permissions.",
      "Requested execution settings: "+JSON.stringify(settings),
      ...(instructions?["Selected role instructions:\n"+instructions]:[]),
      "Objective:\n"+input.objective
    ].join("\n\n");
    // Native CLI argument size is bounded, including the selected instructions.
    if(Buffer.byteLength(prompt)>96*1024)throw new SubagentDispatchError("subagent_input_too_large",400);
    const cwd=current.target.workingDir;
    const subagent:SubagentTaskProvenance={selection:input.selection,settings,parentGeneration:thread.generation,
      projectId:current.target.projectId,checkoutRoot:current.target.checkoutRoot??null,requestHash:this.requestHash(id,actor,input)};
    const codexHome=env.CODEX_HOME||path.join(nexusHome,".codex");
    const claudeHome=env.CLAUDE_HOME||path.join(nexusHome,".claude");
    const opencodeHome=env.OPENCODE_HOME||path.join(nexusHome,".config/opencode");
    return {taskId:input.clientRequestId,conversationId:id,cwd,noGoal:input.noGoal,subagent,prompt,
      commandDisplay:`Subagent ${input.selection.kind==="named"?input.selection.scope+"/"+input.selection.name+" · ":""}${settings.backend}:${settings.model} · ${settings.reasoningEffort??"default effort"} · ${settings.sandbox}`,
      command:promptPath=>["/usr/bin/env","NEXUS_HOME="+nexusHome,"CODEX_HOME="+codexHome,"CLAUDE_HOME="+claudeHome,
        "OPENCODE_HOME="+opencodeHome,"OPENCODE_CONFIG_DIR="+opencodeHome,"OPENCODE_CONFIG="+path.join(opencodeHome,"opencode.json"),
        ...(settings.backend==="antigravity"?["NEXUS_NATIVE_HOOK_SCOPE="+path.resolve(nexusHome)]:[]),
        "/bin/bash",launcher,settings.backend,binary,cwd,settings.model,settings.reasoningEffort??"",settings.sandbox,promptPath]};
    };
  }
}

export function subagentDispatchFailure(error:unknown):{statusCode:number;error:string}{
  if(error instanceof SubagentDispatchError||error instanceof ContextTargetError||error instanceof WorkTargetError)
    return {statusCode:error.statusCode,error:error.code};
  if(error instanceof MarkdownStoreError)
    return {statusCode:error.code==="subagent_not_found"?404:409,error:error.code};
  return {statusCode:503,error:"subagent_dispatch_unavailable"};
}
