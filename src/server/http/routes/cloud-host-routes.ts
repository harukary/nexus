import type {FastifyInstance} from "fastify";
import {z} from "zod";
import {CloudLinkError,type CloudHostLink} from "../../../runtime/cloud-host-link.js";
const accountId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const linkSchema=z.object({origin:z.string().max(512),accountId,ticket:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict();
const unlinkSchema=z.object({accountId}).strict();
const contextSchema=z.object({accountId,includeNotificationContext:z.boolean()}).strict();

export function registerCloudHostRoutes(app:FastifyInstance,link:CloudHostLink){
  app.get("/api/system/host/cloud-notifications",async(_request,reply)=>reply.header("Cache-Control","no-store").send(link.status()));
  app.post("/api/system/host/cloud-notifications",async(request,reply)=>{
    reply.header("Cache-Control","no-store");
    const input=linkSchema.safeParse(request.body);
    if(!input.success)return reply.code(400).send({error:"invalid_cloud_link"});
    try{return await link.link(input.data);}
    catch(e){return reply.code(e instanceof CloudLinkError?e.status:503).send({error:e instanceof CloudLinkError?e.code:"cloud_link_failed"});}
  });
  app.patch("/api/system/host/cloud-notifications",async(request,reply)=>{
    reply.header("Cache-Control","no-store");
    const input=contextSchema.safeParse(request.body);
    if(!input.success)return reply.code(400).send({error:"invalid_cloud_context"});
    try{return await link.setNotificationContext(input.data.accountId,input.data.includeNotificationContext);}
    catch(e){return reply.code(e instanceof CloudLinkError?e.status:503).send({error:e instanceof CloudLinkError?e.code:"cloud_context_store_failed"});}
  });
  app.delete("/api/system/host/cloud-notifications",async(request,reply)=>{
    reply.header("Cache-Control","no-store");
    const input=unlinkSchema.safeParse(request.body);
    if(!input.success)return reply.code(400).send({error:"invalid_cloud_link"});
    try{return await link.unlink(input.data.accountId);}
    catch(e){return reply.code(e instanceof CloudLinkError?e.status:503).send({error:e instanceof CloudLinkError?e.code:"cloud_unlink_failed"});}
  });
}
