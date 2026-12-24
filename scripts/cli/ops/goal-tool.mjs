#!/usr/bin/env node
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson,CliInputError} from "../lib/cli-common.mjs";
import {localGatewayReader,resolveThreadScope,ThreadScopeError} from "../lib/thread-scope.mjs";

const ordinary=["show","start","pause","resume","complete","block","cancel","tasks"];
const agentActions=["get","create","update"];
const fields=["id","workspaceId","conversationId","generation","objective","status","createdBy","minUsageRemainingPercent","blockedReason","continuationReason","createdAt","updatedAt","completedAt","cancelledAt"];
const pick=(value,keys)=>Object.fromEntries(keys.filter(k=>value[k]!=null).map(k=>[k,value[k]]));
const invalid=message=>{throw new CliInputError(message);};
async function main(){
  if(!["host","agent"].includes(process.argv[2]))invalid("Invalid goal command");
  const agent=process.argv[2]==="agent";
  const {positional,flags}=parseArgs(process.argv.slice(3));
  const action=positional[0]??(agent?"get":"show");
  if(positional.length>1||!(agent?agentActions:ordinary).includes(action))invalid(agent?"See nexus help goal":"See nexusctl help goal");
  const allowed=["full","pretty","objective","reason","min-usage-remaining-percent",...(agent?["goal-id","status"]:[])];
  if(Object.keys(flags).some(k=>!allowed.includes(k)))invalid("Unknown goal option");
  for(const flag of ["full","pretty"])if(flags[flag]!==undefined&&!["true","false"].includes(flags[flag]))invalid("Invalid --"+flag);
  const {objective,reason,status}=flags,goalId=flags["goal-id"],percent=flags["min-usage-remaining-percent"];
  if(["start","create"].includes(action)&&!objective)invalid("goal "+action+" requires --objective");
  if(action==="create"&&goalId)invalid("goal create does not accept --goal-id");
  if(action==="update"&&!["complete","blocked"].includes(status))invalid("goal update --status must be complete or blocked");
  if((action==="block"||status==="blocked")&&!reason)invalid("goal block requires --reason");
  if(percent!==undefined&&(!/^\d+$/.test(percent)||Number(percent)>100))invalid("goal --min-usage-remaining-percent requires an integer from 0 to 100");
  const env=buildGatewayEnv(loadNexusDotenv().dotenv,{localOnly:true});
  const scope=goalId?null:await resolveThreadScope({lookup:localGatewayReader(undefined,()=>env),compact:true});
  const body={action,
    ...(scope?{conversationId:scope.conversationId}:{}),...(goalId?{goalId}:{}),
    ...(objective?{objective}:{}),...(reason?{reason}:{}),...(status?{status}:{}),
    ...(percent!==undefined?{minUsageRemainingPercent:Number(percent)}:{}),
    ...(action==="create"&&process.env.NEXUS_EXECUTION_ID?{parentTaskId:process.env.NEXUS_EXECUTION_ID}:{})};
  const result=await requestJson({method:"POST",endpoint:agent?"/api/goals/agent":"/api/goals/current",body,env});
  let output=result;
  if(flags.full!=="true"&&result&&typeof result==="object"&&!Array.isArray(result)){
    const compact=pick(result,["status","conversationId","goalId","error","actualLength","maxLength"]);
    if(result.goal&&typeof result.goal==="object")compact.goal=pick(result.goal,fields);
    else if(result.message!==undefined)compact.message=String(result.message).slice(0,2000);
    // Tasks are the result of this command, not optional metadata.
    if(action==="tasks"&&result.tasks!==undefined)compact.tasks=result.tasks;
    if(Object.keys(compact).length)output=compact;
  }
  console.log(JSON.stringify(output,null,flags.pretty==="true"?2:undefined));
}
main().catch(error=>{
  console.error(error instanceof ThreadScopeError?JSON.stringify({error:"THREAD_"+error.code,message:error.message}):error instanceof Error?error.message:String(error));
  process.exitCode=error instanceof CliInputError?2:1;
});
