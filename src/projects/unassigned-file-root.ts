import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import type {SqliteStore} from "../storage/sqlite.js";
import {isWithinRoot,type RegisteredProjectRoot} from "./workspace-reader.js";
import {projectWorkRoots,WorkTargetError} from "./worktrees.js";

/** The file root is the explicit canonical cwd, never a discovered Git root.
 * Keep its identity separate from registered project checkout IDs.
 */
export function unassignedFileRootId(cwd:string):string{
  return "cwd_"+createHash("sha256").update(cwd).digest("hex").slice(0,24);
}

export function unassignedFileRoot(store:SqliteStore,workspaceId:string,cwd:string,privateRoots:readonly string[]=[]):RegisteredProjectRoot {
  const excluded=new Set<string>();
  let readOnly=false;
  for(const configured of privateRoots){
    if(!configured)continue;
    const lexical=path.resolve(configured);
    let canonical=lexical;
    try{canonical=fs.realpathSync.native(lexical);}catch{/* A missing private root is still reserved. */}
    for(const target of new Set([lexical,canonical])){
      if(isWithinRoot(target,cwd))throw new WorkTargetError("file_scope_unavailable",403);
      if(isWithinRoot(cwd,target))excluded.add(target);
    }
  }
  // Explicit cwd must not become a route around other registered scopes.
  // Restrict nested registered roots, preserve containing read-only grants, and
  // retain checkout exclusions. This does not register or attach any project.
  for(const project of store.listProjects({workspaceId,limit:Number.MAX_SAFE_INTEGER})){
    const registered=[{path:project.primaryRoot,access:"read_write"},...store.listProjectRoots({workspaceId,projectId:project.id})];
    const overlaps=registered.some(root=>isWithinRoot(root.path,cwd)||isWithinRoot(cwd,root.path));
    if(!overlaps)continue;
    for(const root of registered){
      if(root.path!==cwd&&isWithinRoot(cwd,root.path))excluded.add(root.path);
      if(root.access==="read_only"&&isWithinRoot(root.path,cwd))readOnly=true;
    }
    const scope=projectWorkRoots(store,workspaceId,project.id);
    for(const root of scope?.roots??[]){
      if(root.canonicalPath!==cwd&&isWithinRoot(cwd,root.canonicalPath))excluded.add(root.canonicalPath);
      if(root.access==="read_only"&&isWithinRoot(root.canonicalPath,cwd))readOnly=true;
      for(const target of root.excludedPaths??[]){
        if(isWithinRoot(cwd,target)&&target!==cwd)excluded.add(target);
      }
    }
  }
  return {rootId:unassignedFileRootId(cwd),canonicalPath:cwd,label:path.basename(cwd)||"Working directory",
    isPrimary:true,access:readOnly?"read_only":"read_write",denySensitive:true,denyPrivatePaths:true,
    excludedPaths:[...excluded]};
}
