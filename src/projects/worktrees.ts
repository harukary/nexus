import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeChildEnvironment } from "../config/secret-resolver.mjs";
import type { SqliteStore } from "../storage/sqlite.js";
import { buildRegisteredProjectRoots, computeRootId, isWithinRoot, isSensitiveRelativePath, normalizeSafeRelPath, type RegisteredProjectRoot } from "./workspace-reader.js";

export const MANAGED_WORKTREE_DIRECTORY = ".worktree";
const pendingCreations = new Set<string>();
const runGit = promisify(execFile);
export interface ProjectWorktree {
  path: string;
  branch: string | null;
  head: string | null;
  locked: boolean;
  prunable: boolean;
}
export class WorkTargetError extends Error {
  constructor(public readonly code: string, public readonly statusCode = 409) {
    super(code);
    this.name = "WorkTargetError";
  }
}

const gitArgs=(args:string[])=>["-c","core.hooksPath="+os.devNull,"-c","submodule.recurse=false",...args];
const gitEnv=()=>({...safeChildEnvironment(),GIT_TERMINAL_PROMPT:"0",GIT_OPTIONAL_LOCKS:"0"});
function git(cwd:string,args:string[],timeout=2000):string {
  return execFileSync("git",gitArgs(args),{
    cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout,maxBuffer:1024*1024,env:gitEnv()
  });
}
function canonicalDirectory(value: string): string | null {
  try {
    return path.isAbsolute(value) && fs.realpathSync.native(value) === value && fs.lstatSync(value).isDirectory() ? value : null;
  } catch { return null; }
}
function gitCommonDir(root: string): string {
  return fs.realpathSync.native(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trimEnd());
}

/** Git is the checkout registry. Never infer an external filesystem grant from its output. */
export function readProjectWorktrees(roots: RegisteredProjectRoot[]): ProjectWorktree[] {
  const primary = roots.find(root => root.isPrimary);
  if (!primary || !fs.existsSync(path.join(primary.canonicalPath, ".git"))) return [];
  let common: string, output: string;
  try {
    common = gitCommonDir(primary.canonicalPath);
    output = git(primary.canonicalPath, ["worktree", "list", "--porcelain", "-z"]);
  } catch { return []; }
  const result: ProjectWorktree[] = [];
  let entry: ProjectWorktree | undefined;
  const flush = () => {
    if (!entry) return;
    const target = entry;
    entry = undefined;
    if (target.prunable || pendingCreations.has(target.path) || !canonicalDirectory(target.path) || isSensitiveRelativePath(target.path) ||
        !roots.some(root => isWithinRoot(root.canonicalPath, target.path))) return;
    try {
      if (target.path!==primary.canonicalPath) {
        const [top,gitdir]=git(target.path,["rev-parse","--path-format=absolute","--show-toplevel","--git-common-dir"]).trimEnd().split("\n");
        if(top!==target.path || !gitdir || fs.realpathSync.native(gitdir)!==common)return;
      }
    } catch { return; }
    if (!result.some(row => row.path === target.path)) result.push(target);
  };
  for (const field of output.split("\0")) {
    if (!field) { flush(); continue; }
    if (field.startsWith("worktree ")) {
      flush();
      entry = {path:field.slice(9),branch:null,head:null,locked:false,prunable:false};
    } else if (entry) {
      if (field.startsWith("branch refs/heads/")) entry.branch=field.slice(18);
      if (field.startsWith("HEAD ")) entry.head=field.slice(5);
      if (field==="locked" || field.startsWith("locked ")) entry.locked=true;
      if (field==="prunable" || field.startsWith("prunable ")) entry.prunable=true;
    }
  }
  flush();
  return result;
}

export function projectWorkRoots(store: Pick<SqliteStore, "getProject" | "listProjectRoots">, workspaceId: string, projectId: string) {
  const project=store.getProject({workspaceId,projectId});
  if (!project) return null;
  const secondaryRoots=store.listProjectRoots({workspaceId,projectId});
  const registered=buildRegisteredProjectRoots({primaryRoot:project.primaryRoot,secondaryRoots});
  const worktrees=readProjectWorktrees(registered);
  const extra=worktrees.filter(tree=>!registered.some(root=>root.canonicalPath===tree.path)).map(tree=>({
    path:tree.path,access:registered.some(root=>root.access==="read_only" && isWithinRoot(root.canonicalPath,tree.path))?"read_only" as const:"read_write" as const
  }));
  const roots=buildRegisteredProjectRoots({primaryRoot:project.primaryRoot,secondaryRoots:[...secondaryRoots,...extra]});
  // A checkout has its own root ID. It cannot be browsed or mutated through an
  // enclosing root, including through the reserved managed-worktree directory.
  const protectedPaths=[path.join(project.primaryRoot,MANAGED_WORKTREE_DIRECTORY),...worktrees.filter(tree=>tree.path!==project.primaryRoot).map(tree=>tree.path)];
  for (const root of roots) {
    root.excludedPaths=protectedPaths.filter(target=>target!==root.canonicalPath &&
      isWithinRoot(root.canonicalPath,target));
  }
  return {project,roots,worktrees};
}

export type WorkTargetSelection = { rootId: string; workingDirectory?: string };
export type ResolvedWorkTarget = { projectId: string; workingDir: string; checkoutRoot: string };

export function resolveWorkTarget(store: SqliteStore, input: {workspaceId:string;projectId:string;workingDir?:string;selection?:WorkTargetSelection;expectedCheckoutRoot?:string|null}): ResolvedWorkTarget {
  const scope=projectWorkRoots(store,input.workspaceId,input.projectId);
  if (!scope) throw new WorkTargetError("project_not_found",404);
  let requested: string;
  if (input.selection) {
    const root=scope.roots.find(row=>row.rootId===input.selection!.rootId);
    if (!root) throw new WorkTargetError("work_target_unavailable",404);
    try {
      requested=path.join(root.canonicalPath,normalizeSafeRelPath(input.selection.workingDirectory));
    } catch { throw new WorkTargetError("work_target_invalid",400); }
  } else requested=input.workingDir??scope.project.primaryRoot;
  let cwd: string;
  try {
    cwd=fs.realpathSync.native(requested);
    if (!fs.statSync(cwd).isDirectory() || ((input.selection || input.expectedCheckoutRoot) && cwd!==path.resolve(requested))) throw new Error();
  } catch { throw new WorkTargetError("work_target_unavailable",409); }
  const root=scope.roots.filter(candidate=>isWithinRoot(candidate.canonicalPath,cwd))
    .sort((a,b)=>b.canonicalPath.length-a.canonicalPath.length)[0];
  if (!root || isSensitiveRelativePath(cwd)) throw new WorkTargetError("project_working_dir_outside_roots",403);
  if (root.excludedPaths?.some(excluded=>isWithinRoot(excluded,cwd)) ||
      (input.selection && root.rootId!==input.selection.rootId) ||
      (input.expectedCheckoutRoot && root.canonicalPath!==input.expectedCheckoutRoot)) {
    throw new WorkTargetError("work_target_unavailable");
  }
  return {projectId:input.projectId,workingDir:cwd,checkoutRoot:root.canonicalPath};
}

/** Persisted provenance can be rendered without reading a mutable Git checkout. */
export function workTargetDto(projectId:string, primaryRoot:string, workingDir:string, checkoutRoot:string) {
  return {projectId,rootId:computeRootId(checkoutRoot,checkoutRoot===primaryRoot),
    workingDirectory:isWithinRoot(checkoutRoot,workingDir)?path.relative(checkoutRoot,workingDir)||".":null};
}

function requireGitProject(scope: NonNullable<ReturnType<typeof projectWorkRoots>>) {
  if (!scope.worktrees.some(tree=>tree.path===scope.project.primaryRoot)) {
    throw new WorkTargetError("worktree_repository_unavailable",400);
  }
}

export async function createProjectWorktree(store:SqliteStore,input:{workspaceId:string;projectId:string;folderName:string}&(
  {branch:string;createBranch:boolean}|{detachedCommit:string}
)) {
  const scope=projectWorkRoots(store,input.workspaceId,input.projectId);
  if(!scope)throw new WorkTargetError("project_not_found",404);
  requireGitProject(scope);
  // Narrow, relative managed destinations; never adopt an arbitrary existing directory.
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input.folderName) || isSensitiveRelativePath(input.folderName)) {
    throw new WorkTargetError("worktree_input_invalid",400);
  }
  const root=scope.project.primaryRoot;
  let args:string[];
  if("detachedCommit" in input){
    if(!/^[a-f0-9]{40}$/i.test(input.detachedCommit))throw new WorkTargetError("worktree_commit_invalid",400);
    try{
      if(git(root,["rev-parse","--verify",input.detachedCommit+"^{commit}"]).trimEnd()!==input.detachedCommit.toLowerCase())throw new Error();
    }catch{throw new WorkTargetError("worktree_commit_unavailable",409);}
    args=["--detach"];
  }else{
    if(!input.branch||input.branch.length>200||/^[-@]/.test(input.branch)||/[\x00-\x20\x7f]/.test(input.branch))throw new WorkTargetError("worktree_input_invalid",400);
    try{
      if(git(root,["check-ref-format","--branch",input.branch]).trimEnd()!==input.branch)throw new Error();
      if(!input.createBranch)git(root,["show-ref","--verify","refs/heads/"+input.branch]);
    }catch{throw new WorkTargetError("worktree_branch_invalid",400);}
    args=input.createBranch?["-b",input.branch]:[];
  }
  const parent=path.join(root,MANAGED_WORKTREE_DIRECTORY);
  try {fs.mkdirSync(parent);}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw new WorkTargetError("worktree_destination_unavailable");}
  if(!canonicalDirectory(parent))throw new WorkTargetError("worktree_destination_unavailable");
  const destination=path.join(parent,input.folderName);
  if(scope.roots.some(candidate=>candidate.access==="read_only"&&isWithinRoot(candidate.canonicalPath,destination)))throw new WorkTargetError("worktree_destination_unavailable",403);
  try {fs.mkdirSync(destination);}catch(error){throw new WorkTargetError((error as NodeJS.ErrnoException).code==="EEXIST"?"worktree_destination_exists":"worktree_destination_unavailable");}
  const owned=fs.lstatSync(destination);
  pendingCreations.add(destination);
  try {
    if(!canonicalDirectory(destination))throw new Error();
    const ref="detachedCommit" in input?input.detachedCommit:input.createBranch?"HEAD":input.branch;
    await runGit("git",gitArgs(["worktree","add",...args,"--",destination,ref]),{cwd:root,timeout:30000,maxBuffer:1024*1024,env:gitEnv()});
  } catch {
    pendingCreations.delete(destination);
    // Keep failed/partial checkouts for explicit recovery. Remove only an
    // empty directory still owned by this operation, never an adopted path.
    const after=projectWorkRoots(store,input.workspaceId,input.projectId);
    const current=fs.lstatSync(destination,{throwIfNoEntry:false});
    if(!after?.worktrees.some(tree=>tree.path===destination) && current?.dev===owned.dev &&
        current.ino===owned.ino && canonicalDirectory(destination)) {
      try {fs.rmdirSync(destination);}catch{/* preserve partial checkout */}
    }
    throw new WorkTargetError("worktree_creation_failed");
  } finally {pendingCreations.delete(destination);}
  const after=projectWorkRoots(store,input.workspaceId,input.projectId);
  const created=after?.worktrees.find(tree=>tree.path===destination);
  if(!created||("detachedCommit" in input&&(created.branch!==null||created.head!==input.detachedCommit.toLowerCase())))throw new WorkTargetError("worktree_creation_unconfirmed");
  return {...created,rootId:computeRootId(created.path,false)};
}

export function worktreeDirtyCount(tree:ProjectWorktree,excludedPaths:readonly string[]=[]):number|null {
  try {
    const exclusions=excludedPaths.map(excluded=>`:(exclude,literal)${path.relative(tree.path,excluded)}`);
    const fields=git(tree.path,["status","--porcelain=v1","-z","-uall","--",".",...exclusions]).split("\0");
    let count=0;
    for(let i=0;i<fields.length;i++){
      const field=fields[i]!;
      if(!field)continue;
      count++;
      if(/[RC]/.test(field.slice(0,2)))i++;
    }
    return count;
  } catch {return null;}
}

type WorktreeScope=NonNullable<ReturnType<typeof projectWorkRoots>>;

/** Bind destructive confirmation to the displayed checkout and revision, not just its path. */
export function worktreeRevision(tree:ProjectWorktree):string|null {
  try {
    const stat=fs.lstatSync(tree.path);
    if(!canonicalDirectory(tree.path))return null;
    return createHash("sha256").update(JSON.stringify([tree.path,stat.dev,stat.ino,stat.birthtimeMs,tree.branch,tree.head])).digest("hex");
  }catch{return null;}
}

export function worktreeRemovalBlocker(scope:WorktreeScope,tree:ProjectWorktree,referencedPaths:readonly string[]):string|null {
  const root=scope.roots.find(candidate=>candidate.canonicalPath===tree.path);
  if(!root || root.isPrimary || root.access!=="read_write" || root.readOnlyPaths?.some(locked=>isWithinRoot(locked,tree.path)) ||
      path.dirname(tree.path)!==path.join(scope.project.primaryRoot,MANAGED_WORKTREE_DIRECTORY) || tree.locked) {
    return "worktree_removal_not_allowed";
  }
  if(referencedPaths.some(referenced=>isWithinRoot(tree.path,referenced)))return "worktree_referenced";
  return null;
}

/** Removing a checkout never deletes a branch or discards changes. */
export function removeProjectWorktree(store:SqliteStore,input:{workspaceId:string;projectId:string;rootId:string;expectedRevision:string}) {
  const scope=projectWorkRoots(store,input.workspaceId,input.projectId);
  if(!scope)throw new WorkTargetError("project_not_found",404);
  requireGitProject(scope);
  const root=scope.roots.find(candidate=>candidate.rootId===input.rootId);
  const tree=root&&scope.worktrees.find(row=>row.path===root.canonicalPath);
  if(!tree)throw new WorkTargetError("work_target_unavailable",404);
  const blocker=worktreeRemovalBlocker(scope,tree,store.listReferencedWorkPaths());
  if(blocker)throw new WorkTargetError(blocker,blocker==="worktree_removal_not_allowed"?403:409);
  if(worktreeRevision(tree)!==input.expectedRevision)throw new WorkTargetError("worktree_revision_conflict");
  try {
    // Include ignored files: even an ignored local file must not be destroyed.
    if(git(tree.path,["status","--porcelain=v1","-z","-uall","--ignored=matching"]).length) {
      throw new WorkTargetError("worktree_dirty");
    }
    git(scope.project.primaryRoot,["worktree","remove","--",tree.path],30000);
  } catch(error) {
    if(error instanceof WorkTargetError)throw error;
    throw new WorkTargetError("worktree_removal_unconfirmed");
  }
  if(fs.existsSync(tree.path) || projectWorkRoots(store,input.workspaceId,input.projectId)?.worktrees.some(row=>row.path===tree.path)) {
    throw new WorkTargetError("worktree_removal_unconfirmed");
  }
  return {deleted:true};
}
