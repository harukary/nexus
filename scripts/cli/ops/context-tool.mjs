#!/usr/bin/env node
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson,CliInputError} from "../lib/cli-common.mjs";
import {buildDefinitionRequest} from "../lib/definition-request.mjs";

const usage=`Usage:
  nexusctl context shared [--pretty]
  nexusctl context prompts --scope <shared|repo> [--projectId ID --rootId ID]
  nexusctl context prompt NAME --scope <common|user|repo> [--projectId ID --rootId ID]
  nexusctl context prompt-save NAME --scope <user|repo> [--projectId ID --rootId ID] --stdin
  nexusctl context prompt-delete NAME --scope <user|repo> [--projectId ID --rootId ID] --expected-revision REV --confirm true
Save JSON body: {"content":"...","expectedRevision":null} for creation; use the exact source revision for editing.
Common Context is edited in the product repository, not through these endpoints.`;

async function main(){
  const [command,...args]=process.argv.slice(2);
  if(!command||["help","--help","-h"].includes(command)){console.log(usage);return;}
  let request;
  if(command==="shared"){
    const {positional,flags}=parseArgs(args,{booleans:["pretty"]});
    if(positional.length||Object.keys(flags).some(key=>key!=="pretty")||
       flags.pretty!==undefined&&!["true","false"].includes(flags.pretty))throw new CliInputError(usage);
    request={method:"GET",endpoint:"/api/context/shared",pretty:flags.pretty==="true"};
  }else{
    const action={prompts:"list",prompt:"show","prompt-save":"save","prompt-delete":"delete"}[command];
    if(!action)throw new CliInputError(usage);
    request=buildDefinitionRequest("prompts",action,args);
  }
  const {pretty,...params}=request;
  const data=await requestJson({...params,env:buildGatewayEnv(loadNexusDotenv().dotenv),timeoutMs:60000});
  console.log(JSON.stringify(data,null,pretty?2:0));
}
main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=error instanceof CliInputError?2:1;});
