import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import {DecisionModelConfigError,decisionActiveSchema,decisionModelListQuerySchema,decisionModelUpdateSchema,decisionProfileCreateSchema,
  decisionProfileUpdateSchema,decisionTestSchema,isLoopbackHostname,type DecisionModel} from "../../../runtime/decision-model.js";

/** The Host speaks plain HTTP itself, so a key is only accepted directly over
 * loopback or through a local TLS-terminating proxy. */
export function isSecureKeyTransport(request:FastifyRequest):boolean{
  const peer=request.socket.remoteAddress??"";
  if(!(peer==="::1"||/^(::ffff:)?127\./.test(peer)))return false;
  const forwarded=request.headers["x-forwarded-proto"];
  if(forwarded!==undefined)return String(forwarded).split(",").every(value=>value.trim().toLowerCase()==="https");
  // A forwarder that does not declare its scheme keeps the public Host name.
  try{return [request.headers.host,request.headers["x-forwarded-host"]].every(host=>
    host===undefined||isLoopbackHostname(new URL("http://"+String(host)).hostname));}
  catch{return false;}
}

export function registerDecisionModelRoutes(secured:FastifyInstance,decisionModel:DecisionModel):void{
  const respond=async(reply:FastifyReply,work:()=>unknown)=>{
    reply.header("Cache-Control","private, no-store");
    try{return await work();}
    catch(error){
      if(error instanceof DecisionModelConfigError)
        return reply.code(error.code==="api_key_required_for_endpoint_change"?409:error.code==="profile_not_found"?404:400)
          .send({error:error.code});
      // File system and parse errors may quote private content.
      return reply.code(503).send({error:"decision_model_unavailable"});
    }
  };
  const root="/api/decision-model";
  const invalid=(reply:FastifyReply)=>reply.code(400).send({error:"invalid_decision_model"});
  const insecure=(reply:FastifyReply)=>reply.code(400).send({error:"secure_connection_required"});
  secured.get(root,async(_request,reply)=>respond(reply,()=>decisionModel.view()));
  secured.put(root,async(request,reply)=>{
    const parsed=decisionModelUpdateSchema.safeParse(request.body);
    // Never echo the body: it can carry the key.
    if(!parsed.success)return reply.code(400).send({error:"invalid_decision_model"});
    if(parsed.data.apiKey!==undefined&&!isSecureKeyTransport(request))
      return reply.code(400).send({error:"secure_connection_required"});
    return respond(reply,()=>decisionModel.save(parsed.data));
  });
  secured.get(root+"/models",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const parsed=decisionModelListQuerySchema.safeParse(request.query??{});
    if(!parsed.success)return reply.code(400).send({error:"invalid_decision_model"});
    return respond(reply,async()=>{
      const outcome=await decisionModel.listModels(parsed.data);
      if(outcome.status==="unconfigured")return reply.code(409).send({error:"decision_model_not_configured"});
      return outcome.status==="error"?{ok:false,error:outcome.code}:
        {ok:true,models:outcome.models,source:outcome.source};
    });
  });
  // Storing or removing a key needs the same transport as registering one.
  secured.delete(root+"/api-key",async(request,reply)=>isSecureKeyTransport(request)
    ?respond(reply,()=>decisionModel.deleteApiKey()):insecure(reply));
  secured.post(root+"/profiles",async(request,reply)=>{
    const parsed=decisionProfileCreateSchema.safeParse(request.body);
    if(!parsed.success)return invalid(reply);
    if(parsed.data.apiKey!==undefined&&!isSecureKeyTransport(request))return insecure(reply);
    return respond(reply,()=>decisionModel.createProfile(parsed.data));
  });
  secured.patch<{Params:{profileId:string}}>(root+"/profiles/:profileId",async(request,reply)=>{
    const parsed=decisionProfileUpdateSchema.safeParse(request.body);
    if(!parsed.success)return invalid(reply);
    if(parsed.data.apiKey!==undefined&&!isSecureKeyTransport(request))return insecure(reply);
    return respond(reply,()=>decisionModel.updateProfile(request.params.profileId,parsed.data));
  });
  secured.delete<{Params:{profileId:string}}>(root+"/profiles/:profileId",async(request,reply)=>respond(reply,()=>
    !isSecureKeyTransport(request)&&decisionModel.hasApiKey(request.params.profileId)
      ?insecure(reply):decisionModel.deleteProfile(request.params.profileId)));
  secured.put(root+"/active",async(request,reply)=>{
    const parsed=decisionActiveSchema.safeParse(request.body);
    if(!parsed.success)return invalid(reply);
    return respond(reply,()=>decisionModel.setActive(parsed.data));
  });
  secured.post(root+"/test",async(request,reply)=>respond(reply,async()=>{
    const parsed=decisionTestSchema.safeParse(request.body??{});
    if(!parsed.success)return invalid(reply);
    const outcome=await decisionModel.test(parsed.data.profileId);
    if(outcome.status==="unconfigured")return reply.code(409).send({error:"decision_model_not_configured"});
    return outcome.status==="error"?{ok:false,error:outcome.code}:
      {ok:true,trigger:outcome.status==="passed",reason:outcome.reason};
  }));
}
