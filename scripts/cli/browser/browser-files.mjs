import fs from "node:fs";
import path from "node:path";
import { browserFail, localGatewayReader } from "./browser-scope.mjs";
import { loadNexusDotenv } from "../lib/cli-common.mjs";
import { classifyWorkspacePath, isProtectedProjectPath } from "../../../src/projects/workspace-path-policy.mjs";

const within=(root,file)=>{
  const rel=path.relative(root,file);
  return rel!==""&&rel!==".."&&!rel.startsWith(".."+path.sep)&&!path.isAbsolute(rel);
};
const denied=()=>browserFail("BROWSER_FILE_SCOPE","The source is not a regular file inside the authorized work target or this session's artifacts.");

export async function browserFileScope(scope,env=process.env,lookup){
  if(scope.kind==="manual"){
    const cwd=env.NEXUS_CALLER_CWD||process.cwd();
    const root=fs.realpathSync(cwd);
    return {canonicalPath:root,workingDir:root,excludedPaths:[],denySensitive:false,denyPrivatePaths:false};
  }
  const read=lookup??localGatewayReader(loadNexusDotenv().dotenv);
  const result=await read("/api/conversations/"+encodeURIComponent(scope.conversationId)+"/local-file-scope");
  if(!result||typeof result.canonicalPath!=="string"||typeof result.workingDir!=="string"||!Array.isArray(result.excludedPaths)||
      !path.isAbsolute(result.canonicalPath)||!path.isAbsolute(result.workingDir)||
      !(result.canonicalPath===result.workingDir||within(result.canonicalPath,result.workingDir))||
      result.excludedPaths.some(p=>typeof p!=="string"||!path.isAbsolute(p))||
      typeof result.denySensitive!=="boolean"||typeof result.denyPrivatePaths!=="boolean")denied();
  if(scope.kind==="execution"){
    const task=(await read("/api/tasks/"+encodeURIComponent(scope.executionId)))?.task;
    if(task?.id!==scope.executionId||task?.conversationId!==scope.conversationId||
        task?.workspaceId!==scope.workspaceId||!["queued","running"].includes(task?.status)||
        typeof task.cwd!=="string"||!path.isAbsolute(task.cwd)||
        !(task.cwd===result.canonicalPath||within(result.canonicalPath,task.cwd)))denied();
    result.workingDir=task.cwd;
  }
  return result;
}

/** Local same-user files, never browser-provided paths, directories or symlinks.
 * Keep the verified original path: Chrome may read file inputs on form submit,
 * not at setFileInputFiles time. No secret bytes are copied into logs or state. */
export function resolveUploadFile(raw,{scope,home,artifactDir,allowSensitive=false}){
  if(typeof raw!=="string"||!raw||raw.includes("\\")||raw.split("/").includes("..")||/[\x00-\x1f]/.test(raw))denied();
  const absolute=path.resolve(scope?.workingDir??artifactDir,raw);
  const owned=within(artifactDir,absolute);
  const root=owned?artifactDir:scope?.canonicalPath;
  if(!root||!within(root,absolute))denied();
  if(!owned&&(within(home,absolute)||absolute===home||scope.excludedPaths.some(p=>absolute===p||within(p,absolute))))denied();
  const relative=path.relative(root,absolute);
  const policy=classifyWorkspacePath(absolute,false);
  const privateStore=/(?:^|\/)(?:\.git|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.nexus|\.agent-browser|keychains|keyrings)(?:\/|$)/i;
  if(privateStore.test(owned?relative:absolute)||relative.split("/").includes(".worktree")||
      /(?:^|\/)\.config\/(?:gh|gcloud|op|1password)(?:\/|$)/i.test(absolute)||
      /(?:^|\/)Google\/Chrome(?:\/|$)/i.test(absolute)||policy.normallyHidden)denied();
  const sensitive=isProtectedProjectPath(owned?relative:absolute);
  if(sensitive&&!owned&&(scope.denySensitive||scope.denyPrivatePaths))denied();
  if(sensitive&&!allowSensitive)browserFail("SENSITIVE_UPLOAD_BLOCKED","Upload of a sensitive file requires explicit user authorization and --allow-sensitive-file true.");
  let stat;
  try{
    if(fs.realpathSync(root)!==root||!fs.lstatSync(root).isDirectory())denied();
    let current=root;
    for(const [i,segment] of relative.split(path.sep).entries()){
      current=path.join(current,segment);stat=fs.lstatSync(current);
      if(stat.isSymbolicLink()||(i<relative.split(path.sep).length-1?!stat.isDirectory():!stat.isFile()))denied();
    }
    if(fs.realpathSync(absolute)!==absolute||stat.nlink!==1||!Number.isSafeInteger(stat.size))denied();
    fs.accessSync(absolute,fs.constants.R_OK);
  }catch(error){if(error?.code==="BROWSER_FILE_SCOPE")throw error;denied();}
  return {path:absolute,dev:stat.dev,ino:stat.ino,bytes:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs};
}
export function verifyUploadFile(file){
  try{
    const stat=fs.lstatSync(file.path);
    if(stat.isFile()&&stat.nlink===1&&fs.realpathSync(file.path)===file.path&&stat.dev===file.dev&&stat.ino===file.ino&&
        stat.size===file.bytes&&stat.mtimeMs===file.mtime&&stat.ctimeMs===file.ctime)return;
  }catch{}
  browserFail("BROWSER_FILE_CHANGED","The selected source file changed during the operation. Inspect the page before submitting.");
}

export function artifactDestination(dir,name){
  const file=path.join(dir,name);
  if(path.dirname(file)!==dir||fs.lstatSync(file,{throwIfNoEntry:false}))browserFail("BROWSER_ARTIFACT_EXISTS","Choose a fresh artifact name inside this session.");
  return file;
}
export function confirmArtifact(file){
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat?.isFile()||stat.nlink!==1||stat.size===0||stat.uid!==process.getuid()||fs.realpathSync(file)!==file)
    browserFail("BROWSER_ARTIFACT_UNVERIFIED","The saved artifact was not confirmed.");
  fs.chmodSync(file,0o600);
  return {path:file,bytes:stat.size};
}
