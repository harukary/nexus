import fs from "node:fs";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { getRequestActor } from "../device-auth.js";
import { projectWorkRoots } from "../../../projects/worktrees.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import { hookBackendSchema, hookDefinitionSchema, hookDigestSchema, hookPackageIdSchema, listHookPackages, readHookPackage, type HookScope } from "../../../context/hook-packages.js";
import { HookApprovalError, HookApprovalStore, hookApprovalRevision, hookApprovalStatus } from "../../../context/hook-approvals.js";
import { HookPublisher, type HookPublicationDeps } from "../../../context/hook-publication.js";
import { HookManagementAccess,type HookAccessStatus } from "../../../context/hook-management-access.js";
import { createHookPackage,hookCatalogRoot,hookCreationToken,hookSourceView,saveHookFile } from "../../../context/hook-package-management.js";
import { WorkspaceReadError } from "../../../projects/workspace-reader.js";

const scopeSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  rootId: z.string().min(1).max(128).optional(),
}).strict().refine(value => Boolean(value.projectId) === Boolean(value.rootId));
const approveSchema = z.object({
  expectedRevision: hookDigestSchema, expectedDigest: hookDigestSchema,
  backends: z.array(hookBackendSchema).min(1).max(4), confirm: z.literal(true),
}).strict();
const revokeSchema = z.object({ expectedRevision: hookDigestSchema, confirm: z.literal(true) }).strict();
const enableSchema = z.object({expectedRevision:hookDigestSchema,backend:hookBackendSchema,enabled:z.boolean(),confirm:z.literal(true)}).strict();
const publishSchema = z.object({
  expectedRevision:hookDigestSchema,confirm:z.literal(true),
  onlyBackends:z.array(hookBackendSchema).min(1).max(4).refine(rows=>new Set(rows).size===rows.length).optional(),
}).strict();
const confirmationSchema=z.object({confirm:z.literal(true)}).strict();
const createSchema=z.object({rootToken:hookDigestSchema,definition:hookDefinitionSchema,script:z.string().max(128*1024)}).strict();
const saveSchema=z.object({rootToken:hookDigestSchema,expectedDigest:hookDigestSchema,name:z.string().min(1).max(4096),revision:hookDigestSchema,text:z.string().max(128*1024)}).strict();

export function registerHookPackageRoutes(secured: FastifyInstance, deps: {
  nexusHome: string; commonRoot: string; userRoot: string; store: SqliteStore;
  publication?: Omit<HookPublicationDeps,"nexusHome">;
  access?:HookManagementAccess;
}): void {
  const approvals = new HookApprovalStore(deps.nexusHome);
  const access=deps.access??new HookManagementAccess();
  const publisher=deps.publication?new HookPublisher({...deps.publication,nexusHome:deps.nexusHome}):null;

  function requireAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
    reply.header("Cache-Control", "private, no-store");
    if (getRequestActor(request)?.kind !== "admin") {
      reply.code(403).send({ error: "administrator_required" });
      return false;
    }
    return true;
  }

  function scopes(request: FastifyRequest, reply: FastifyReply): HookScope[] | null {
    const parsed = scopeSchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_hook_scope" });
      return null;
    }
    const { projectId, rootId } = parsed.data;
    if (!projectId || !rootId) return [
      { origin: "common", root: deps.commonRoot },
      { origin: "user", root: deps.userRoot },
    ];
    const project = projectWorkRoots(deps.store, "default", projectId);
    const root = project?.roots.find(candidate => candidate.rootId === rootId);
    if (!root || !project?.worktrees.some(tree => tree.path === root.canonicalPath && !tree.prunable)) {
      reply.code(404).send({ error: "hook_checkout_unavailable" });
      return null;
    }
    return [{ origin: "project", root: root.canonicalPath, projectId, rootId }];
  }

  function accessKey(selected:HookScope[]):string{
    return JSON.stringify(selected.map(scope=>{
      if(scope.origin!=="project")return [scope.origin,scope.root];
      const stat=fs.lstatSync(scope.root);
      return [scope.origin,scope.projectId,scope.rootId,scope.root,stat.dev,stat.ino,stat.birthtimeMs];
    }));
  }
  function accessState(request:FastifyRequest,selected:HookScope[]):HookAccessStatus{
    const actor=getRequestActor(request);
    return actor?.kind==="device"?access.status(actor.deviceId,accessKey(selected)):{status:"locked"};
  }
  function canManage(request:FastifyRequest,selected:HookScope[]){
    return getRequestActor(request)?.kind==="admin"||accessState(request,selected).status==="granted";
  }
  function requireManage(request:FastifyRequest,reply:FastifyReply):HookScope[]|null{
    reply.header("Cache-Control","private, no-store");
    const selected=scopes(request,reply);
    if(!selected)return null;
    if(!canManage(request,selected)){reply.code(403).send({error:"administrator_required"});return null;}
    return selected;
  }
  function catalogFor(scope:HookScope){
    const root=scope.origin==="project"?projectWorkRoots(deps.store,"default",scope.projectId)?.roots.find(row=>row.rootId===scope.rootId):undefined;
    return hookCatalogRoot(scope,root);
  }
  function viewFor(request:FastifyRequest,selected:HookScope[]){
    return view(selected,canManage(request,selected),accessState(request,selected));
  }
  function view(selected: HookScope[], admin=true,accessStatus:HookAccessStatus={status:"locked"}) {
    const registry = approvals.read();
    const items=publisher?publisher.inspect(selected,registry):selected.flatMap(scope=>listHookPackages(scope)).map(item=>({...item,backends:[]}));
    return {
      revision: admin?hookApprovalRevision(registry):null,
      canManage:admin,
      access:accessStatus,
      creationToken:admin?hookCreationToken(catalogFor(selected.find(scope=>scope.origin!=="common")!)):null,
      items:items.map(item=>{
        const approval=hookApprovalStatus(registry,item);
        const approvedBackends=approval==="approved"?registry.approvals[item.id]!.backends:[];
        const definition=item.definition?(admin?item.definition:{
          name:item.definition.name,description:item.definition.description,event:item.definition.event,
          backends:item.definition.backends,timeoutSeconds:item.definition.timeoutSeconds,
        }):null;
        return {...item,definition,approval,approvedBackends,
          digest:admin?item.digest:null,
          publication:item.backends.some(row=>row.state==="published")?"published":"unverified",
          activationAvailable:admin&&item.backends.some(row=>row.state!=="unsupported")};
      }),
    };
  }

  function selectedPackage(selected:HookScope[],id:string) {
    for(const scope of selected){
      const item=listHookPackages(scope).find(candidate=>candidate.id===id);
      if(item)return {scope,item};
    }
    return null;
  }

  function failure(reply: FastifyReply, error: unknown) {
    if (error instanceof HookApprovalError)
      return reply.code(error.code === "invalid_hook_backend" ? 400 : 409).send({ error: error.code });
    if(error instanceof WorkspaceReadError){
      const code=error.code;
      const status=["root_changed","revision_mismatch","destination_exists"].includes(code)?409:
        ["forbidden_path","symlink_blocked"].includes(code)?403:code==="not_found"?404:
        code==="write_uncertain"?503:400;
      return reply.code(status).send({error:code});
    }
    return reply.code(503).send({ error: "hook_context_unavailable" });
  }

  secured.get("/api/context/hooks/check",(request,reply)=>{
    if(!requireAdmin(request,reply))return;
    try{
      const selected=scopes(request,reply);if(!selected)return;
      if(!publisher)return reply.code(409).send({error:"native_hook_unsupported"});
      return publisher.check(selected,approvals.read());
    }catch(error){return failure(reply,error);}
  });

  secured.get("/api/context/hooks", (request, reply) => {
    reply.header("Cache-Control","private, no-store");
    const actor=getRequestActor(request);
    if(!actor)return reply.code(403).send({error:"operator_required"});
    try {
      const selected=scopes(request,reply);
      if(selected)return viewFor(request,selected);
    }catch(error){return failure(reply,error);}
  });

  secured.post("/api/context/hooks/access/request",(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const actor=getRequestActor(request);
    if(actor?.kind!=="device")return reply.code(403).send({error:"device_token_required"});
    if(!confirmationSchema.safeParse(request.body).success)return reply.code(400).send({error:"confirmation_required"});
    try{
      const selected=scopes(request,reply);if(!selected)return;
      const project=selected.find(scope=>scope.origin==="project");
      return access.request({deviceId:actor.deviceId,deviceName:actor.deviceName,scopeKey:accessKey(selected),
        location:project?{projectId:project.projectId,rootId:project.rootId}:null});
    }catch(error){return failure(reply,error);}
  });
  secured.delete("/api/context/hooks/access/request",(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const actor=getRequestActor(request);
    if(actor?.kind!=="device")return reply.code(403).send({error:"device_token_required"});
    try{
      const selected=scopes(request,reply);if(!selected)return;
      return access.close(actor.deviceId,accessKey(selected));
    }catch(error){return failure(reply,error);}
  });
  secured.get("/api/context/hooks/access/requests",(request,reply)=>{
    if(!requireAdmin(request,reply))return;
    return {requests:access.list()};
  });
  for(const action of ["approve","revoke"] as const)secured.post("/api/context/hooks/access/requests/:id/"+action,(request,reply)=>{
    if(!requireAdmin(request,reply))return;
    const id=z.string().uuid().safeParse((request.params as {id?:unknown}).id);
    if(!id.success||!confirmationSchema.safeParse(request.body).success)return reply.code(400).send({error:"invalid_hook_access"});
    if(action==="revoke")return {revoked:access.revoke(id.data)};
    const granted=access.approve(id.data);
    return granted??reply.code(409).send({error:"hook_access_expired"});
  });

  secured.get("/api/context/hooks/:id/source",(request,reply)=>{
    const id=hookPackageIdSchema.safeParse((request.params as {id?:unknown}).id);
    if(!id.success)return reply.code(400).send({error:"invalid_hook_id"});
    try{
      const selected=requireManage(request,reply);if(!selected)return;
      const row=selectedPackage(selected,id.data);
      if(!row)return reply.code(404).send({error:"hook_package_not_found"});
      return hookSourceView(readHookPackage(row.scope,row.item.name),catalogFor(row.scope));
    }catch(error){return failure(reply,error);}
  });
  secured.post("/api/context/hooks",(request,reply)=>{
    const body=createSchema.safeParse(request.body);
    if(!body.success)return reply.code(400).send({error:"invalid_hook_source"});
    try{
      const selected=requireManage(request,reply);if(!selected)return;
      const scope=selected.find(row=>row.origin!=="common")!;
      const item=createHookPackage(catalogFor(scope),body.data);
      return reply.code(201).send({id:item.id,current:viewFor(request,selected)});
    }catch(error){return failure(reply,error);}
  });
  secured.put("/api/context/hooks/:id/source",(request,reply)=>{
    const id=hookPackageIdSchema.safeParse((request.params as {id?:unknown}).id),body=saveSchema.safeParse(request.body);
    if(!id.success||!body.success)return reply.code(400).send({error:"invalid_hook_source"});
    try{
      const selected=requireManage(request,reply);if(!selected)return;
      const row=selectedPackage(selected,id.data);
      if(!row)return reply.code(404).send({error:"hook_package_not_found"});
      const item=saveHookFile(catalogFor(row.scope),readHookPackage(row.scope,row.item.name),body.data);
      return {id:item.id,current:viewFor(request,selected)};
    }catch(error){return failure(reply,error);}
  });

  secured.post("/api/context/hooks/:id/enablement",(request,reply)=>{
    const id=hookPackageIdSchema.safeParse((request.params as {id?:unknown}).id);
    const body=enableSchema.safeParse(request.body);
    if(!id.success||!body.success)return reply.code(400).send({error:"invalid_hook_enablement"});
    try{
      const selected=requireManage(request,reply);if(!selected)return;
      const row=selectedPackage(selected,id.data);
      if(!row)return reply.code(404).send({error:"hook_package_not_found"});
      if(body.data.enabled&&row.scope.origin==="project"&&catalogFor(row.scope)?.root.access!=="read_write")
        return reply.code(403).send({error:"hook_checkout_read_only"});
      if(body.data.enabled&&(!row.item.definition||!publisher?.canEnable(body.data.backend,row.item.definition.event)))
        return reply.code(409).send({error:"native_hook_unsupported"});
      approvals.setEnabled({...body.data,id:id.data,readCurrentPackage:()=>{
        try{return readHookPackage(row.scope,row.item.name).summary;}catch{throw new HookApprovalError("hook_source_changed");}
      }});
      return viewFor(request,selected);
    }catch(error){return failure(reply,error);}
  });

  secured.post("/api/context/hooks/publish",(request,reply)=>{
    const body=publishSchema.safeParse(request.body);
    if(!body.success)return reply.code(400).send({error:"invalid_hook_publication"});
    try{
      const selected=requireManage(request,reply);if(!selected)return;
      if(!publisher)return reply.code(409).send({error:"native_hook_unsupported"});
      if(hookApprovalRevision(approvals.read())!==body.data.expectedRevision)
        return reply.code(409).send({error:"hook_revision_conflict"});
      const outcomes=publisher.publish(selected,body.data.expectedRevision,body.data.onlyBackends);
      return {outcomes,current:viewFor(request,selected),supportsTargetedPublish:true};
    }catch(error){return failure(reply,error);}
  });

  secured.post("/api/context/hooks/:id/approve", (request, reply) => {
    const id = hookPackageIdSchema.safeParse((request.params as { id?: unknown }).id);
    const body = approveSchema.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send({ error: "invalid_hook_approval" });
    try {
      const selected = requireManage(request, reply);
      if (!selected) return;
      for (const scope of selected) {
        const item = listHookPackages(scope).find(candidate => candidate.id === id.data);
        if (!item) continue;
        if (item.problem || !item.digest || item.digest !== body.data.expectedDigest)
          return reply.code(409).send({ error: "hook_source_changed" });
        approvals.approve({
          ...body.data,
          readCurrentPackage: () => {
            try { return readHookPackage(scope, item.name).summary; }
            catch { throw new HookApprovalError("hook_source_changed"); }
          },
        });
        return viewFor(request,selected);
      }
      return reply.code(404).send({ error: "hook_package_not_found" });
    } catch (error) { return failure(reply, error); }
  });

  // Revocation also works when a package has been deleted or moved.
  secured.post("/api/context/hooks/:id/revoke", (request, reply) => {
    reply.header("Cache-Control","private, no-store");
    const id = hookPackageIdSchema.safeParse((request.params as { id?: unknown }).id);
    const body = revokeSchema.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send({ error: "invalid_hook_revocation" });
    try {
      if(getRequestActor(request)?.kind!=="admin"){
        const selected=requireManage(request,reply);if(!selected)return;
        if(!selectedPackage(selected,id.data))return reply.code(404).send({error:"hook_package_not_found"});
      }
      const registry = approvals.revoke(id.data, body.data.expectedRevision);
      return { revision: hookApprovalRevision(registry), revoked: true };
    } catch (error) { return failure(reply, error); }
  });
}
