import type {FastifyInstance} from "fastify";
import {z} from "zod";
import {RestartDrainFailure,type createHostRestart} from "../../../runtime/host-restart.js";

const gracefulRestartDrainSchema=z.object({
  timeoutMs:z.coerce.number().int().min(1_000).max(30*60*1_000).optional()
});

export function registerSystemRestartRoutes(secured:FastifyInstance,deps:Pick<ReturnType<typeof createHostRestart>,"directDrain">):void{
  secured.post("/api/system/drain-for-restart",async(request,reply)=>{
    const body=gracefulRestartDrainSchema.parse(request.body??{});
    try{return await deps.directDrain(body.timeoutMs);}
    catch(error){
      if(error instanceof RestartDrainFailure)return reply.code(error.statusCode).send(error.responseBody);
      throw error;
    }
  });
}
