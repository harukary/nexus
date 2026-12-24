import {buildGatewayEnv,loadNexusDotenv} from "./cli-common.mjs";

export class ThreadScopeError extends Error {
  constructor(code,message){super(message);this.name="ThreadScopeError";this.code=code;}
}
const fail=(code,message)=>{throw new ThreadScopeError(code,message);};
const backends=new Set(["codex","claude","antigravity","opencode"]);
const validIdentity=value=>typeof value==="string"&&value.length>0&&value.length<=200&&!/[\s\x00-\x1f]/.test(value);

/** Resolve against the installation's local gateway, never a guessed cwd or
 * a second reader of the runtime database. Do not forward host credentials. */
export function localGatewayReader(dotenv,resolveGateway=()=>buildGatewayEnv(dotenv)){
  let gateway;
  return async endpoint=>{
    if(!gateway){
      try{
        const {token,baseUrl}=resolveGateway();
        const url=new URL(baseUrl);
        if(url.protocol!=="http:"||!["127.0.0.1","[::1]","localhost"].includes(url.hostname)||
           url.username||url.password||url.pathname!=="/"||url.search||url.hash||!token)
          fail("HOST_UNRESOLVED","A local Nexus gateway and host credential are required for Thread scope.");
        gateway={token,origin:url.origin};
      }catch(error){
        if(error instanceof ThreadScopeError)throw error;
        fail("HOST_UNRESOLVED","The local Nexus gateway credential could not be resolved.");
      }
    }
    let response;
    try{
      response=await fetch(gateway.origin+endpoint,{signal:AbortSignal.timeout(5000),redirect:"error",
        headers:{authorization:"Bearer "+gateway.token}});
    }catch{fail("HOST_UNAVAILABLE","Could not verify the Thread owner against the local Nexus gateway.");}
    if(response.status===409)fail("SCOPE_AMBIGUOUS","The native session or execution has ambiguous ownership.");
    if(response.status===404)fail("SCOPE_UNKNOWN","The Thread or execution was not found on this Nexus host.");
    if(!response.ok)fail("SCOPE_UNVERIFIED","The local gateway rejected the ownership check.");
    try{return await response.json();}
    catch{fail("SCOPE_UNVERIFIED","The local gateway returned an invalid ownership response.");}
  };
}

export function nativeSessionCandidate(env){
  const candidates=[];
  const add=(id,backend)=>{
    if(id===undefined||id==="")return;
    if(!validIdentity(id)||(backend&&!backends.has(backend)))fail("SCOPE_INVALID","Invalid native session identity.");
    candidates.push({id,backend:backend||null});
  };
  add(env.NEXUS_THREAD_ID,env.NEXUS_BACKEND_KIND);
  add(env.CODEX_THREAD_ID,"codex");
  add(env.OPENCODE_SESSION_ID,"opencode");
  add(env.OPENCODE_THREAD_ID,"opencode");
  add(env.CLAUDE_SESSION_ID,"claude");
  const distinct=[...new Set(candidates.map(c=>c.id))];
  const kinds=[...new Set(candidates.map(c=>c.backend).filter(Boolean))];
  if(distinct.length>1||kinds.length>1)fail("SCOPE_AMBIGUOUS","Multiple native session identities are present; use the exact Nexus conversation context.");
  return distinct.length?{id:distinct[0],backend:kinds[0]??null}:null;
}

export async function resolveThreadScope({env=process.env,lookup,compact=false,onVerified}={}){
  const workspaceId=env.NEXUS_WORKSPACE_ID||"default";
  let conversationId=env.NEXUS_CONVERSATION_ID;
  const executionId=env.NEXUS_EXECUTION_ID;
  if(workspaceId!=="default")fail("SCOPE_INVALID","The workspace is not served by this Nexus host.");
  if(conversationId!==undefined&&!validIdentity(conversationId))fail("SCOPE_INVALID","Invalid Nexus conversation identity.");
  if(executionId!==undefined&&(!validIdentity(executionId)||!conversationId))
    fail("SCOPE_INVALID","Managed execution requires its exact parent conversation.");
  const read=lookup??localGatewayReader(loadNexusDotenv().dotenv);
  let verifiedThread;
  if(!conversationId){
    const candidate=nativeSessionCandidate(env);
    if(!candidate)fail("SCOPE_REQUIRED","Run inside a Nexus Thread or supply its exact conversation identity.");
    const query=new URLSearchParams({sessionId:candidate.id,...(candidate.backend?{backend:candidate.backend}:{})});
    if(compact)query.set("view","summary");
    const resolved=await read("/api/conversations/resolve-native-session?"+query);
    conversationId=resolved?.conversationId;
    if(compact)verifiedThread=resolved;
    if(!validIdentity(conversationId))fail("SCOPE_UNVERIFIED","The native session did not resolve to a unique Thread.");
  }
  const result=executionId?{kind:"execution",workspaceId,conversationId,executionId}:{kind:"thread",workspaceId,conversationId};
  const thread=await verifyScope(result,read,{compact,verifiedThread});
  onVerified?.(thread);
  return result;
}

export async function verifyThreadScope(scope,read=localGatewayReader(loadNexusDotenv().dotenv)){
  await verifyScope(scope,read,{});
}
async function verifyScope(scope,read,{compact=false,verifiedThread}){
  const {workspaceId,conversationId}=scope;
  const thread=verifiedThread??await read("/api/conversations/"+encodeURIComponent(conversationId)+(compact?"?view=summary":""));
  if(thread?.conversationId!==conversationId||thread?.workspaceId!==workspaceId||thread?.archivedAt)
    fail("SCOPE_UNVERIFIED","The conversation is not an active Thread of this host and workspace.");
  if(scope.kind==="execution"){
    const {executionId}=scope;
    const task=(await read("/api/tasks/"+encodeURIComponent(executionId)))?.task;
    if(task?.id!==executionId||task?.conversationId!==conversationId||task?.workspaceId!==workspaceId||
      !["queued","running"].includes(task?.status))
      fail("SCOPE_UNVERIFIED","The managed execution is not active in this Thread.");
  }
  return thread;
}
