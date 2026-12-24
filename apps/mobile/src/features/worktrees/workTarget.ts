import type {ProjectWorkTargets,WorkTargetSelection,WorktreeOperationRequest} from "@nexus/client/types";

/** Root IDs only identify a target on one authenticated host/project. */
export function workTargetsKey(serverId:string|undefined,deviceId:string|undefined,projectId:string|null) {
  return ["worktrees",serverId,deviceId,projectId] as const;
}

export function validTarget(target:WorkTargetSelection,data:ProjectWorkTargets|undefined):boolean {
  if(!data?.roots.some(root=>root.rootId===target.rootId))return false;
  const cwd=target.workingDirectory??"";
  return !cwd.startsWith("/") && !cwd.includes("\\") && !/[\x00-\x1f\x7f]/.test(cwd) &&
    !cwd.split("/").includes("..") && cwd.length<=1024;
}

export function targetForRoot(current:WorkTargetSelection,rootId:string):WorkTargetSelection {
  return current.rootId===rootId?current:{rootId};
}

export function sameWorkTarget(a:WorkTargetSelection|null,b:WorkTargetSelection):boolean {
  return a!==null && a.rootId===b.rootId && (a.workingDirectory||".")===(b.workingDirectory||".");
}

export const worktreeFolderName=(branch:string)=>branch.trim().replace(/[^A-Za-z0-9._-]+/g,"-").replace(/^[^A-Za-z0-9]+/,"").slice(0,100);
export function validWorktreeInput(folderName:string,branch:string):boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(folderName) &&
    branch.length>0 && branch.length<=200 && !/^[-@]/.test(branch) && !/[\x00-\x20\x7f]/.test(branch);
}

export function worktreeOperationKey(serverId:string,deviceId:string,projectId:string) {
  return "nexus.worktree.operation:"+JSON.stringify([serverId,deviceId,projectId]);
}

export function parseWorktreeOperation(raw:string|null):WorktreeOperationRequest|null {
  if(!raw)return null;
  try {
    const value=JSON.parse(raw);
    if(!value||typeof value.requestId!=="string"||!/^[A-Za-z0-9_-]{20,100}$/.test(value.requestId))return null;
    if(value.action==="create"&&typeof value.folderName==="string"&&typeof value.branch==="string"&&
       typeof value.createBranch==="boolean"&&validWorktreeInput(value.folderName,value.branch)){
      return {requestId:value.requestId,action:"create",folderName:value.folderName,branch:value.branch,createBranch:value.createBranch};
    }
    if(value.action==="remove"&&typeof value.rootId==="string"&&typeof value.expectedRevision==="string"&&/^[a-f0-9]{64}$/.test(value.expectedRevision)){
      return {requestId:value.requestId,action:"remove",rootId:value.rootId,expectedRevision:value.expectedRevision};
    }
  }catch{/* Malformed storage cannot authorize a mutation. */}
  return null;
}
