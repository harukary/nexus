import path from "node:path";
import {findRepoRoot} from "../codex/path-utils.js";
import type {DefinitionKind,DefinitionScope} from "./markdown-store.js";
import {APP_WORKSPACE_ID as WORKSPACE_ID} from "../config/workspace.js";
import {assertRootPath,isWithinRoot} from "../projects/workspace-reader.js";
import {projectWorkRoots} from "../projects/worktrees.js";
import type {SqliteStore} from "../storage/sqlite.js";

export class ContextTargetError extends Error {
  constructor(readonly code:string,readonly statusCode:number){super(code);}
}

/** Resolve an exact authorized checkout. Publication destinations participate in
 * Prompt write authorization; Subagents have no generated project destination.
 */
export function resolveMarkdownContextTarget(
  deps:{store:SqliteStore;repoRoot:string},
  kind:DefinitionKind,
  input:{scope:DefinitionScope|"shared";projectId?:string|undefined;rootId?:string|undefined},
  write=false
):{cwd:string;writable:boolean}{
  const fail=(code:string,status:number):never=>{throw new ContextTargetError(kind+"_"+code,status);};
  if(input.scope!=="repo"){
    if(input.projectId!==undefined||input.rootId!==undefined)fail("target_invalid",400);
    if(write&&input.scope!=="user")fail("read_only",403);
    return {cwd:deps.repoRoot,writable:input.scope!=="common"};
  }
  if(!input.projectId||!input.rootId)throw new ContextTargetError(kind+"_target_invalid",400);
  const root=projectWorkRoots(deps.store,WORKSPACE_ID,input.projectId)?.roots.find(root=>root.rootId===input.rootId);
  if(!root)throw new ContextTargetError(kind+"_target_unavailable",404);
  if(findRepoRoot(root.canonicalPath)!==root.canonicalPath)fail("repository_required",409);
  const source=kind==="prompt"?".agents/commands":".agents/subagents";
  const paths=[source,...(kind==="prompt"?[".codex/prompts",".opencode/commands",".codex/.nexus-project-commands-manifest",".opencode/.nexus-project-commands-manifest"]:[])]
    .map(relative=>path.join(root.canonicalPath,relative));
  const overlaps=(a:string,b:string)=>isWithinRoot(a,b)||isWithinRoot(b,a);
  const writable=root.access==="read_write"&&![...(root.readOnlyPaths??[]),...(root.excludedPaths??[])]
    .some(locked=>paths.some(target=>overlaps(locked,target)));
  if(root.excludedPaths?.some(locked=>overlaps(locked,paths[0]!)))fail("target_unavailable",404);
  assertRootPath(root,source);
  if(write&&!writable)fail("read_only",403);
  return {cwd:root.canonicalPath,writable};
}
