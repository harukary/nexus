import fs from "node:fs";
import {createHash} from "node:crypto";
import {ThreadScopeError,localGatewayReader as readGateway,nativeSessionCandidate,resolveThreadScope,verifyThreadScope} from "../lib/thread-scope.mjs";

export class BrowserError extends Error {
  constructor(code,message){super(message);this.name="BrowserError";this.code=code;}
}
export const browserFail=(code,message)=>{throw new BrowserError(code,message);};
const scopeName=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

function rethrow(error){
  if(error instanceof ThreadScopeError)browserFail("BROWSER_"+error.code,error.message);
  throw error;
}

export function localGatewayReader(dotenv){
  const read=readGateway(dotenv);
  return async endpoint=>{try{return await read(endpoint);}catch(error){rethrow(error);}};
}

export async function resolveBrowserScope({env=process.env,manualScope,lookup}={}){
  try{
    if(manualScope!==undefined){
      if(env.NEXUS_WORKSPACE_ID&&env.NEXUS_WORKSPACE_ID!=="default")browserFail("BROWSER_SCOPE_INVALID","The workspace is not served by this Nexus host.");
      if(env.NEXUS_CONVERSATION_ID||env.NEXUS_EXECUTION_ID||nativeSessionCandidate(env))
        browserFail("BROWSER_SCOPE_CONFLICT","Manual scope cannot override a Thread or managed execution.");
      if(typeof manualScope!=="string"||manualScope.length>48||!scopeName.test(manualScope))
        browserFail("BROWSER_SCOPE_INVALID","Use an explicit lowercase manual scope ID with letters, digits and hyphens.");
      return {kind:"manual",name:manualScope};
    }
    return await resolveThreadScope({env,lookup});
  }catch(error){rethrow(error);}
}

/** Recheck after acquiring the session lock, not only before waiting for it. */
export async function verifyBrowserScope(scope,read){
  if(scope.kind==="manual")return;
  try{await verifyThreadScope(scope,read);}catch(error){rethrow(error);}
}

export function browserSessionIdentity(nexusHome,scope,profile){
  const home=fs.realpathSync(nexusHome);
  const namespace="nx"+digest(home).slice(0,16);
  // Include scope kind and execution owner. Provider and cwd do not affect
  // the identity; a fork's new conversation ID necessarily changes it.
  const session="s"+digest([home,scope,profile??null]).slice(0,32);
  return {home,namespace,session};
}
