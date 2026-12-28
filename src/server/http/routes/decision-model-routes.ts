import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import {DecisionModelConfigError,decisionModelListQuerySchema,decisionModelUpdateSchema,isLoopbackHostname,type DecisionModel} from "../../../runtime/decision-model.js";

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
        return reply.code(error.code==="api_key_required_for_endpoint_change"?409:400).send({error:error.code});
      // File system and parse errors may quote private content.
      return reply.code(503).send({error:"decision_model_unavailable"});
    }
  };
  const root="/api/decision-model";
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
  secured.delete(root+"/api-key",async(_request,reply)=>respond(reply,()=>decisionModel.deleteApiKey()));
  secured.post(root+"/test",async(_request,reply)=>respond(reply,async()=>{
    const outcome=await decisionModel.test();
    if(outcome.status==="unconfigured")return reply.code(409).send({error:"decision_model_not_configured"});
    return outcome.status==="error"?{ok:false,error:outcome.code}:
      {ok:true,trigger:outcome.status==="passed",reason:outcome.reason};
  }));
}
