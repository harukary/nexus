import type { FastifyInstance, FastifyReply } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../../../config/workspace.js";
import { PromptsStoreError, type PromptEntry, type PromptScope, type PromptsStore } from "../../../codex/prompts-store.js";
import {ContextTargetError,resolveMarkdownContextTarget} from "../../../context/markdown-context-target.js";
import type { ProjectContextSync } from "../../../context/project-context-sync.js";
import type { EventBus } from "../../../core/event-bus.js";
import {readRootFileBytes} from "../../../projects/workspace-reader.js";
import type { SqliteStore } from "../../../storage/sqlite.js";

const projectFields={projectId:z.string().min(1).max(128).optional(),rootId:z.string().min(1).max(128).optional()};
const listQuery=z.object({scope:z.enum(["shared","repo"]),...projectFields}).strict();
const entryQuery=z.object({scope:z.enum(["common","user","repo"]),name:z.string().min(1).max(512),...projectFields}).strict();
const revision=z.string().regex(/^[a-f0-9]{64}$/);
const saveBody=z.object({content:z.string().max(512*1024),expectedRevision:revision.nullable()}).strict();
const deleteBody=z.object({expectedRevision:revision,confirm:z.literal(true)}).strict();
type EntryInput=z.infer<typeof entryQuery>;

export interface PromptRouteDeps {
  store:SqliteStore;
  eventBus:EventBus;
  promptsStore:PromptsStore;
  projectContextSync:ProjectContextSync;
  codexHome:string;
  repoRoot:string;
  runSharedContextSync:(input:{trigger:string;promptName?:string})=>unknown;
  logSharedContextSyncFailed:(input:{trigger:string;error:unknown;cwd?:string;promptName?:string})=>void;
}

const dto=({name,scope,origin,editable}:PromptEntry)=>({name,scope,origin,editable});

function replyError(reply:FastifyReply,error:unknown){
  if(error instanceof ContextTargetError)return reply.code(error.statusCode).send({error:error.code});
  if(error instanceof PromptsStoreError){
    const status=error.code==="prompt_not_found"?404:
      error.code==="prompt_revision_conflict"||error.code==="prompt_name_reserved"?409:
      error.code==="prompt_symlink_not_allowed"||error.code==="prompt_unavailable"?403:400;
    return reply.code(status).send({error:error.code});
  }
  return reply.code(503).send({error:"prompt_unavailable"});
}

/** Compare managed generated files, not the state of already-running native sessions. */
function publication(deps:PromptRouteDeps,input:{cwd:string;scope:PromptScope;name:string;content:string|null}):"current"|"out_of_sync"|"unverified" {
  const dirs=input.scope==="repo"?[
    path.join(input.cwd,".codex","prompts"),path.join(input.cwd,".opencode","commands")
  ]:[path.join(deps.codexHome,"prompts")];
  try{
    for(const dir of dirs){
      const filename=input.name+".md";
      const target=path.join(dir,filename);
      const exists=fs.lstatSync(target,{throwIfNoEntry:false});
      if(!exists){if(input.content!==null)return "out_of_sync";continue;}
      if(input.content===null)return "out_of_sync";
      const realDir=fs.realpathSync.native(dir);
      if(realDir!==path.join(fs.realpathSync.native(input.scope==="repo"?input.cwd:deps.codexHome),path.relative(input.scope==="repo"?input.cwd:deps.codexHome,dir)))return "unverified";
      const {buffer}=readRootFileBytes(realDir,filename,512*1024);
      if(!buffer.equals(Buffer.from(input.content)))return "out_of_sync";
    }
    return "current";
  }catch(error){
    return (error as NodeJS.ErrnoException).code==="ENOENT"?"out_of_sync":"unverified";
  }
}

export function registerPromptRoutes(secured:FastifyInstance,deps:PromptRouteDeps):void {
  const store=deps.promptsStore;
  const detail=(input:{cwd:string;scope:PromptScope;name:string},writable:boolean)=>{
    const found=store.read(input);
    return {entry:{...dto(found.entry),editable:found.entry.editable&&writable},content:found.content,revision:found.revision,
      publication:publication(deps,{...input,content:found.content})};
  };
  function publish(input:{cwd:string;scope:"repo"|"user";name:string;content:string|null},trigger:string){
    if(input.scope==="repo"){
      if(!deps.projectContextSync.syncForCwd(input.cwd))throw new Error("Repository publication unavailable");
    }else{
      // A host-wide edit must not also publish an unrelated repository.
      deps.runSharedContextSync({trigger,promptName:input.name});
    }
    const expected=input.scope==="user"&&input.content===null?
      store.readExisting({cwd:input.cwd,scope:"common",name:input.name})?.content??null:input.content;
    if(publication(deps,{...input,content:expected})!=="current")throw new Error("Generated Prompt publication not verified");
  }

  secured.get("/api/context/prompts",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=listQuery.safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    try{
      const target=resolveMarkdownContextTarget(deps,"prompt",query.data);
      const data=store.list(target.cwd,query.data.scope==="repo"?["repo"]:["common","user"]);
      return {items:data.map(entry=>({...dto(entry),editable:entry.editable&&target.writable})),canCreate:target.writable};
    }catch(error){return replyError(reply,error);}
  });
  secured.get("/api/context/prompts/entry",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=entryQuery.safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    try{
      const target=resolveMarkdownContextTarget(deps,"prompt",query.data);
      return detail({cwd:target.cwd,scope:query.data.scope,name:query.data.name},target.writable);
    }catch(error){return replyError(reply,error);}
  });

  function mutate(reply:FastifyReply,query:EntryInput,change:{content:string;expectedRevision:string|null}|{content:null;expectedRevision:string}){
    let input:{cwd:string;scope:"repo"|"user";name:string};
    let previous:ReturnType<PromptsStore["read"]>|null;
    let applied:ReturnType<PromptsStore["read"]>|null=null;
    let changed=false;
    try{
      const target=resolveMarkdownContextTarget(deps,"prompt",query,true);
      if(query.scope==="common")throw new ContextTargetError("prompt_read_only",403);
      input={cwd:target.cwd,scope:query.scope,name:query.name};
      previous=store.readExisting(input);
      if((previous?.revision??null)!==change.expectedRevision)throw new PromptsStoreError("prompt_revision_conflict","Prompt changed");
      if(change.content===null){
        if(!store.delete({...input,expectedRevision:change.expectedRevision as string}))throw new PromptsStoreError("prompt_not_found","Prompt not found");
        changed=true;
      }else{
        store.write({...input,content:change.content,expectedRevision:change.expectedRevision});
        changed=true;
        applied=store.read(input);
      }
    }catch(error){
      // Do not roll back validation errors or overwrite a source whose exact post-write revision is unknown.
      return changed?reply.code(503).send({error:"prompt_mutation_unconfirmed"}):replyError(reply,error);
    }

    try{
      publish({...input,content:change.content},"prompt_mutation");
    }catch(error){
      let restored=false;
      try{
        if(previous)store.write({...input,content:previous.content,expectedRevision:applied?.revision??null});
        else if(applied&&!store.delete({...input,expectedRevision:applied.revision}))throw new Error("Prompt rollback not confirmed");
        restored=true;
        publish({...input,content:previous?.content??null},"prompt_rollback");
      }catch{
        deps.logSharedContextSyncFailed({trigger:"prompt_rollback",error:new Error("Prompt rollback or publication failed"),promptName:input.name});
      }
      deps.logSharedContextSyncFailed({trigger:"prompt_mutation",error:new Error("Prompt publication failed"),promptName:input.name});
      return reply.code(503).send({error:restored?"prompt_publish_failed":"prompt_mutation_unconfirmed",sourceRestored:restored});
    }
    // Publication is already committed to disk. Diagnostic failure is not a reason to undo it.
    try{
      const eventType=change.content===null?"context.prompt_deleted":"context.prompt_saved";
      deps.store.addEventLog({workspaceId:WORKSPACE_ID,source:"ui",eventType,payloadJson:JSON.stringify({scope:input.scope,name:input.name})});
      deps.eventBus.publish({type:"logs_changed",payload:{source:"ui",action:eventType.replace(".","_")}});
    }catch{/* diagnostics are best effort */}
    return change.content===null?{status:"deleted",publication:"current"}:
      {entry:dto(applied!.entry),content:applied!.content,revision:applied!.revision,publication:"current"};
  }

  secured.put("/api/context/prompts/entry",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=entryQuery.safeParse(request.query),body=saveBody.safeParse(request.body);
    if(!query.success||!body.success)return reply.code(400).send({error:"invalid_prompt_request"});
    return mutate(reply,query.data,body.data);
  });
  secured.delete("/api/context/prompts/entry",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=entryQuery.safeParse(request.query),body=deleteBody.safeParse(request.body);
    if(!query.success||!body.success)return reply.code(400).send({error:"invalid_prompt_request"});
    return mutate(reply,query.data,{content:null,expectedRevision:body.data.expectedRevision});
  });
}
