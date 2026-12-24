import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { BACKEND_KINDS } from "../../../backends/contract.js";
import { ProviderManagementError, type ProviderManagement } from "../../provider-management.js";
import { actorIdFromRequest } from "../device-auth.js";
import {permissionUpdateSchema} from "../../provider-permissions.js";

export function registerProviderManagementRoutes(secured: FastifyInstance, service: ProviderManagement | undefined): void {
  const unavailable = (reply: FastifyReply) => reply.code(501).send({ error: "provider_management_unavailable" });
  const respond = async (reply: FastifyReply, work: () => unknown | Promise<unknown>) => {
    reply.header("Cache-Control", "no-store");
    try { return await work(); }
    catch (error) {
      if (error instanceof ProviderManagementError) return reply.code(error.status).send({ error: error.code });
      return reply.code(503).send({ error: "provider_management_failed" });
    }
  };
  secured.get("/api/provider-management", async (_request, reply) => service ? respond(reply, () => service.status()) : unavailable(reply));
  secured.get("/api/provider-management/:backend/permissions",async(request,reply)=>{
    if(!service)return unavailable(reply);
    const params=z.object({backend:z.enum(BACKEND_KINDS)}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_provider"});
    return respond(reply,()=>service.permissions(params.data.backend));
  });
  secured.put("/api/provider-management/:backend/permissions",async(request,reply)=>{
    if(!service)return unavailable(reply);
    const params=z.object({backend:z.enum(BACKEND_KINDS)}).safeParse(request.params);
    const body=permissionUpdateSchema.safeParse(request.body);
    if(!params.success||!body.success)return reply.code(400).send({error:"invalid_provider_permissions"});
    return respond(reply,()=>service.updatePermissions(params.data.backend,body.data));
  });
  secured.get("/api/provider-management/opencode/login-options",async(_request,reply)=>service?respond(reply,()=>service.opencodeLoginOptions()):unavailable(reply));
  secured.post("/api/provider-management/:backend/operations", async (request, reply) => {
    if (!service) return unavailable(reply);
    const params = z.object({backend:z.enum(BACKEND_KINDS)}).safeParse(request.params);
    const body = z.object({action:z.enum(["login","update","install","enable"]),selection:z.object({integrationId:z.string().min(1).max(200),methodId:z.string().min(1).max(200)}).strict().optional(),apiKey:z.string().trim().min(1).max(4096).regex(/^[^\r\n\0]+$/).optional()}).strict().safeParse(request.body);
    if (!params.success || !body.success || ((body.data.selection||body.data.apiKey!==undefined)&&(body.data.action!=="login"||params.data.backend!=="opencode")) || (body.data.apiKey!==undefined&&body.data.selection?.methodId!=="key")) return reply.code(400).send({error:"invalid_provider_operation"});
    return respond(reply, () => { const result=service.start(actorIdFromRequest(request),params.data.backend,body.data.action,body.data.selection,body.data.apiKey);reply.code(202);return result; });
  });
  secured.get("/api/provider-management/operations",async(request,reply)=>service?respond(reply,()=>service.list(actorIdFromRequest(request))):unavailable(reply));
  const idSchema=z.object({id:z.string().uuid()});
  secured.get("/api/provider-management/operations/:id",async(request,reply)=>{
    if(!service)return unavailable(reply);
    const params=idSchema.safeParse(request.params);if(!params.success)return reply.code(400).send({error:"invalid_operation_id"});
    return respond(reply,()=>service.get(actorIdFromRequest(request),params.data.id));
  });
  secured.post("/api/provider-management/operations/:id/code",async(request,reply)=>{
    if(!service)return unavailable(reply);
    const params=idSchema.safeParse(request.params),body=z.object({code:z.string().min(1).max(4096)}).strict().safeParse(request.body);
    if(!params.success||!body.success)return reply.code(400).send({error:"invalid_provider_code"});
    return respond(reply,()=>service.submit(actorIdFromRequest(request),params.data.id,body.data.code));
  });
  secured.delete("/api/provider-management/operations/:id",async(request,reply)=>{
    if(!service)return unavailable(reply);
    const params=idSchema.safeParse(request.params);if(!params.success)return reply.code(400).send({error:"invalid_operation_id"});
    return respond(reply,()=>service.cancel(actorIdFromRequest(request),params.data.id));
  });
}
