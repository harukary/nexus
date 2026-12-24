import type {FastifyInstance,FastifyReply} from "fastify";
import {z} from "zod";
import {MarkdownStoreError} from "../../../context/markdown-store.js";
import {parseSubagentDefinition,serializeSubagentDefinition,subagentMetadataSchema,observeSubagentAvailability,type SubagentStore,type SubagentDefinition} from "../../../context/subagent-definitions.js";
import {ContextTargetError,resolveMarkdownContextTarget} from "../../../context/markdown-context-target.js";
import type {AgentBackendPort} from "../../../backends/port.js";
import type {SqliteStore} from "../../../storage/sqlite.js";
import type {EventBus} from "../../../core/event-bus.js";
import {APP_WORKSPACE_ID as WORKSPACE_ID} from "../../../config/workspace.js";

const projectFields={projectId:z.string().min(1).max(128).optional(),rootId:z.string().min(1).max(128).optional()};
const listQuery=z.object({scope:z.enum(["shared","repo"]),...projectFields}).strict();
const entryQuery=z.object({scope:z.enum(["common","user","repo"]),name:z.string().min(1).max(128),...projectFields}).strict();
const revision=z.string().regex(/^[a-f0-9]{64}$/);
const saveBody=z.object({metadata:subagentMetadataSchema,instructions:z.string().max(128*1024),expectedRevision:revision.nullable()}).strict();
const deleteBody=z.object({expectedRevision:revision,confirm:z.literal(true)}).strict();

function fail(reply:FastifyReply,error:unknown){
  if(error instanceof ContextTargetError)return reply.code(error.statusCode).send({error:error.code});
  if(error instanceof MarkdownStoreError){
    const status=error.code==="subagent_not_found"?404:
      error.code==="subagent_revision_conflict"||error.code==="subagent_name_reserved"?409:
      error.code==="subagent_symlink_not_allowed"||error.code==="subagent_unavailable"?403:400;
    return reply.code(status).send({error:error.code});
  }
  return reply.code(503).send({error:"subagent_unavailable"});
}
export function registerSubagentDefinitionRoutes(secured:FastifyInstance,deps:{
  store:SqliteStore;repoRoot:string;definitions:SubagentStore;agent:AgentBackendPort;eventBus:EventBus;
}){
  const base="/api/context/subagents",store=deps.definitions;
  function changed(action:"saved"|"deleted",scope:string,name:string){
    try{
      deps.store.addEventLog({workspaceId:WORKSPACE_ID,source:"ui",eventType:"context.subagent_"+action,payloadJson:JSON.stringify({scope,name})});
      deps.eventBus.publish({type:"logs_changed",payload:{source:"ui",action:"context_subagent_"+action}});
    }catch{/* Source is authoritative; diagnostics are best effort. */}
  }
  async function detail(query:z.infer<typeof entryQuery>,target:{cwd:string;writable:boolean}){
    const found=store.read({cwd:target.cwd,scope:query.scope,name:query.name});
    const {name,scope,origin,editable}=found.entry;
    let definition:SubagentDefinition|null=null;
    try{definition=parseSubagentDefinition(found.content);}catch{/* Readable invalid definitions remain editable. */}
    const conflict=scope!=="repo"&&store.list(target.cwd,["common","user"]).filter(item=>item.name===name).length>1;
    const availability=!conflict&&definition?await observeSubagentAvailability(deps.agent,definition):null;
    // A slow model probe must not return an obsolete source as confirmed current.
    const currentTarget=resolveMarkdownContextTarget(deps,"subagent",query);
    if(currentTarget.cwd!==target.cwd||store.read({cwd:target.cwd,scope,name}).revision!==found.revision)
      throw new MarkdownStoreError("subagent_revision_conflict","Subagent changed while reading");
    return {entry:{name,scope,origin,editable:editable&&currentTarget.writable},revision:found.revision,content:found.content,
      definition,problem:conflict?"conflict":!definition?"invalid":null,availability};
  }
  secured.get(base,async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=listQuery.safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    try{
      const target=resolveMarkdownContextTarget(deps,"subagent",query.data);
      return {items:store.catalog(target.cwd,query.data.scope==="repo"?["repo"]:["common","user"])
        .map(item=>({...item,editable:item.editable&&target.writable})),canCreate:target.writable};
    }catch(error){return fail(reply,error);}
  });
  secured.get(base+"/entry",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=entryQuery.safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    try{return await detail(query.data,resolveMarkdownContextTarget(deps,"subagent",query.data));}catch(error){return fail(reply,error);}
  });
  secured.put(base+"/entry",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=entryQuery.safeParse(request.query),body=saveBody.safeParse(request.body);
    if(!query.success||!body.success)return reply.code(400).send({error:"invalid_subagent_request"});
    let written=false;
    try{
      const target=resolveMarkdownContextTarget(deps,"subagent",query.data,true);
      if(query.data.scope==="common")throw new ContextTargetError("subagent_read_only",403);
      const content=serializeSubagentDefinition({...body.data.metadata,instructions:body.data.instructions});
      store.write({cwd:target.cwd,scope:query.data.scope,name:query.data.name,content,expectedRevision:body.data.expectedRevision});
      written=true;
      // Confirm the source before asynchronous catalog inspection. No publication required.
      const result=await detail(query.data,target);
      if(result.content!==content)throw new Error("Source changed during readback");
      changed("saved",query.data.scope,query.data.name);
      return result;
    }catch(error){return written?reply.code(503).send({error:"subagent_mutation_unconfirmed"}):fail(reply,error);}
  });
  secured.delete(base+"/entry",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const query=entryQuery.safeParse(request.query),body=deleteBody.safeParse(request.body);
    if(!query.success||!body.success)return reply.code(400).send({error:"invalid_subagent_request"});
    try{
      const target=resolveMarkdownContextTarget(deps,"subagent",query.data,true);
      if(query.data.scope==="common")throw new ContextTargetError("subagent_read_only",403);
      if(!store.delete({cwd:target.cwd,scope:query.data.scope,name:query.data.name,expectedRevision:body.data.expectedRevision}))
        throw new MarkdownStoreError("subagent_not_found","Definition not found");
      changed("deleted",query.data.scope,query.data.name);
      return {status:"deleted"};
    }catch(error){return fail(reply,error);}
  });
}
