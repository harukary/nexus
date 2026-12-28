import fs from "node:fs";
import {parseArgs,CliInputError} from "./cli-common.mjs";

const revisionPattern=/^[a-f0-9]{64}$/;
const MAX_INPUT_BYTES=1024*1024;

function readSaveBody(){
  if(process.stdin.isTTY)throw new CliInputError("Pass the reviewed JSON body on stdin, not in an interactive terminal.");
  const parts=[];
  let bytes=0;
  const chunk=Buffer.alloc(8192);
  for(;;){
    const size=fs.readSync(0,chunk,0,chunk.length,null);
    if(!size)break;
    bytes+=size;
    if(bytes>MAX_INPUT_BYTES)throw new CliInputError("Definition input exceeds 1 MiB");
    parts.push(Buffer.from(chunk.subarray(0,size)));
  }
  let body;
  try{body=JSON.parse(Buffer.concat(parts).toString("utf8"));}
  catch{throw new CliInputError("Definition stdin must contain one JSON object");}
  if(!body||typeof body!=="object"||Array.isArray(body)||
     !(body.expectedRevision===null||typeof body.expectedRevision==="string"&&revisionPattern.test(body.expectedRevision)))
    throw new CliInputError("Definition save requires expectedRevision (null for exclusive creation or the exact revision)");
  return body;
}

/** Prompts and Subagents already share the server's explicit Markdown target
 * contract. Keep the CLI scope/revision handling identical without another
 * source store or implicit project/cwd fallback. */
export function buildDefinitionRequest(kind,action,argv){
  if(!["prompts","subagents"].includes(kind)||!["list","show","save","delete"].includes(action))
    throw new CliInputError("Invalid definition operation");
  const {positional,flags}=parseArgs(argv,{booleans:["pretty","stdin","confirm"]});
  const list=action==="list",mutation=action==="save"||action==="delete";
  if(positional.length!==(list?0:1)||!list&&!positional[0]?.trim())throw new CliInputError("Specify exactly one definition name");
  const allowed=["scope","projectId","rootId","pretty",...(action==="save"?["stdin"]:action==="delete"?["expected-revision","confirm"]:[])];
  for(const key of Object.keys(flags))if(!allowed.includes(key))throw new CliInputError("Unknown flag: --"+key);
  if(flags.pretty!==undefined&&!["true","false"].includes(flags.pretty))throw new CliInputError("Invalid --pretty");
  if(!(list?["shared","repo"]:["common","user","repo"]).includes(flags.scope))throw new CliInputError("Select an explicit scope");
  if(flags.scope==="repo"?(!flags.projectId?.trim()||!flags.rootId?.trim()):flags.projectId!==undefined||flags.rootId!==undefined)
    throw new CliInputError("Project and root IDs are required only for repository scope");
  if(mutation&&flags.scope==="common")throw new CliInputError("Common definitions are read-only through this CLI; edit the product source.");
  const query=new URLSearchParams({scope:flags.scope});
  if(flags.scope==="repo"){query.set("projectId",flags.projectId);query.set("rootId",flags.rootId);}
  if(!list)query.set("name",positional[0]);
  const endpoint="/api/context/"+kind+(list?"":"/entry")+"?"+query;
  const pretty=flags.pretty==="true";
  if(action==="save"){
    if(flags.stdin!=="true")throw new CliInputError("Definition save requires --stdin and a reviewed JSON body");
    return {method:"PUT",endpoint,pretty,body:readSaveBody()};
  }
  if(action==="delete"){
    if(flags.confirm!=="true"||!revisionPattern.test(flags["expected-revision"]??""))
      throw new CliInputError("Definition deletion requires --expected-revision and --confirm true");
    return {method:"DELETE",endpoint,pretty,body:{expectedRevision:flags["expected-revision"],confirm:true}};
  }
  return {method:"GET",endpoint,pretty};
}
