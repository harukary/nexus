import type {SessionTurnOverrides,TaskDelegationMode} from "../contract.js";

export type NativeTaskPolicy = {mode:TaskDelegationMode;cwd:string|null};

/** Only the native thread start/resume response establishes a baseline.
 * Turn/start does not report effective permissions. Never widen a baseline
 * based solely on requested overrides or a configuration default.
 */
export function observeNativeTaskPolicy(value:unknown):NativeTaskPolicy {
  const p=value&&typeof value==="object"?value as Record<string,unknown>:{};
  const sandbox=p.sandbox&&typeof p.sandbox==="object"?p.sandbox as Record<string,unknown>:{};
  const cwd=typeof p.cwd==="string"&&p.cwd.startsWith("/")?p.cwd:null;
  if(sandbox.type==="readOnly"||sandbox.type==="workspaceWrite"||sandbox.type==="externalSandbox")
    return {mode:"native_controlled",cwd};
  if(sandbox.type==="dangerFullAccess"&&p.approvalPolicy==="never"&&cwd)
    return {mode:"direct",cwd};
  if(sandbox.type==="dangerFullAccess"&&p.approvalPolicy!=null&&p.approvalPolicy!=="never")
    return {mode:"native_controlled",cwd};
  return {mode:"unverified",cwd};
}

export function policyForTurn(baseline:NativeTaskPolicy|undefined,overrides:SessionTurnOverrides|undefined):NativeTaskPolicy {
  if(overrides?.sandboxMode==="read-only"||overrides?.sandboxMode==="workspace-write"||
     (overrides?.approvalPolicy!==undefined&&overrides.approvalPolicy!=="never"))
    return {mode:"native_controlled",cwd:overrides?.cwd??baseline?.cwd??null};
  if(!baseline)return {mode:"unverified",cwd:null};
  // A matching full-access request cannot widen an observed direct baseline.
  // Other changes need new native evidence; a requested grant is not proof.
  if(baseline.mode==="direct"&&(!overrides?.cwd||overrides.cwd===baseline.cwd))return baseline;
  if(overrides?.sandboxMode||overrides?.approvalPolicy||overrides?.cwd&&overrides.cwd!==baseline.cwd)
    return {mode:"unverified",cwd:overrides?.cwd??baseline.cwd};
  return baseline;
}
