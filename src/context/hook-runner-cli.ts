import path from "node:path";
import { ANTIGRAVITY_HOOK_SCOPE_ENV, executePublishedHook, hookPayloadLimit } from "./hook-runtime.js";

async function main(){
  const [home,file]=process.argv.slice(2);
  if(!home || !file || process.argv.length!==4)throw new Error("Invalid Hook invocation");
  const chunks:Buffer[]=[];let length=0;
  for await(const chunk of process.stdin){
    const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    length+=bytes.length;
    if(length>hookPayloadLimit)throw new Error("Hook input exceeded limit");
    chunks.push(bytes);
  }
  const input:unknown=JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const output=await executePublishedHook(home,file,input);
  if(output)process.stdout.write(JSON.stringify(output));
  else if(process.env[ANTIGRAVITY_HOOK_SCOPE_ENV]===path.resolve(home))process.stdout.write("{}");
}
// Report generic failure only: hook payloads and script output may be private.
main().catch(()=>{process.stderr.write("Nexus Hook could not complete. Check its source, approval and publication.\n");process.exitCode=1;});
