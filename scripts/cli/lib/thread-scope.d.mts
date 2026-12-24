export class ThreadScopeError extends Error {
  readonly code:string;
  constructor(code:string,message:string);
}
export type ThreadScope={kind:"thread";workspaceId:string;conversationId:string}|{kind:"execution";workspaceId:string;conversationId:string;executionId:string};
export function localGatewayReader(dotenv:NodeJS.ProcessEnv):(endpoint:string)=>Promise<unknown>;
export function nativeSessionCandidate(env:NodeJS.ProcessEnv):{id:string;backend:string|null}|null;
export function resolveThreadScope(input?:{env?:NodeJS.ProcessEnv;lookup?:(endpoint:string)=>Promise<unknown>;compact?:boolean;onVerified?:(thread:unknown)=>void}):Promise<ThreadScope>;
export function verifyThreadScope(scope:ThreadScope,lookup?:(endpoint:string)=>Promise<unknown>):Promise<void>;
