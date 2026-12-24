import fs from "node:fs";
import path from "node:path";
import {buildRegisteredProjectRoots,WorkspaceReadError,resolveWorkspaceEntry,type RegisteredProjectRoot} from "../projects/workspace-reader.js";
import {mutateWorkspace,readWorkspaceEditableText} from "../projects/workspace-writer.js";
import {skillCreationToken} from "./skill-package-management.js";
import {hookDefinitionSchema,readHookPackage,validateHookFiles,type HookDefinition,type HookPackage,type HookScope} from "./hook-packages.js";

export type HookCatalogRoot={root:RegisteredProjectRoot;directory:string;scope:HookScope};
export function hookCatalogRoot(scope:HookScope,projectRoot?:RegisteredProjectRoot):HookCatalogRoot|null{
  if(scope.origin==="common")return null;
  if(scope.origin==="project")return projectRoot&&projectRoot.canonicalPath===scope.root?{scope,root:projectRoot,directory:".agents/hooks"}:null;
  const root=buildRegisteredProjectRoots({primaryRoot:path.dirname(scope.root),secondaryRoots:[]})[0];
  return root?{scope,root,directory:path.basename(scope.root)+"/hooks"}:null;
}
export function hookCreationToken(catalog:HookCatalogRoot|null){return skillCreationToken(catalog);}
function writable(catalog:HookCatalogRoot|null,token:string):HookCatalogRoot{
  if(!catalog||catalog.root.access!=="read_write")throw new WorkspaceReadError("forbidden_path","Hook source is read-only");
  if(hookCreationToken(catalog)!==token)throw new WorkspaceReadError("root_changed","Hook root changed");
  return catalog;
}
function textBytes(text:string){
  const bytes=Buffer.from(text,"utf8");
  if(bytes.length>128*1024||bytes.includes(0)||bytes.toString("utf8")!==text)throw new WorkspaceReadError("invalid_path","Hook source must be bounded UTF-8 text");
  return bytes;
}
function validate(name:string,files:Map<string,Buffer>){
  try{validateHookFiles(name,files);}catch{throw new WorkspaceReadError("invalid_path","Invalid Hook manifest or resources");}
}
export function createHookPackage(catalog:HookCatalogRoot|null,input:{rootToken:string;definition:HookDefinition;script:string}){
  const {root,directory,scope}=writable(catalog,input.rootToken);
  const definition=hookDefinitionSchema.parse(input.definition);
  const script=definition.args[0]!;
  // The initial package consists of a manifest and one local script.
  if(!/^\.\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(script)||script==="./hook.json")
    throw new WorkspaceReadError("invalid_path","New Hook requires one local script");
  const files=new Map([["hook.json",textBytes(JSON.stringify(definition,null,2)+"\n")],[script.slice(2),textBytes(input.script)]]);
  validate(definition.name,files);
  const segments:string[]=[];
  for(const part of directory.split("/")){
    segments.push(part);const relative=segments.join("/");
    const existing=fs.lstatSync(path.join(root.canonicalPath,relative),{throwIfNoEntry:false});
    if(!existing)mutateWorkspace(root,input.rootToken,{action:"create-directory",path:relative});
    else if(!resolveWorkspaceEntry(root.canonicalPath,relative).stat.isDirectory())throw new WorkspaceReadError("not_directory","Hook container is not a directory");
  }
  const relative=directory+"/"+definition.name;
  mutateWorkspace(root,input.rootToken,{action:"create-directory",path:relative});
  // Write manifest last: a partially created package is never activatable.
  try{
    for(const name of [script.slice(2),"hook.json"])mutateWorkspace(root,input.rootToken,{action:"upload",path:relative+"/"+name,contentBase64:files.get(name)!.toString("base64")});
  }catch{throw new WorkspaceReadError("write_uncertain","Hook creation may have left source; inspect before retrying");}
  return readHookPackage(scope,definition.name).summary;
}
export function hookSourceView(pkg:HookPackage,catalog:HookCatalogRoot|null){
  const rootToken=hookCreationToken(catalog);
  return {digest:pkg.summary.digest,rootToken,files:[...pkg.files].map(([name,bytes])=>{
    const raw=bytes.toString("utf8"),text=bytes.length<=128*1024&&!bytes.includes(0)&&Buffer.from(raw).equals(bytes)?raw:null;
    let revision:string|null=null;
    if(catalog&&rootToken&&text!==null){
      try{
        const editable=readWorkspaceEditableText(catalog.root,rootToken,catalog.directory+"/"+pkg.summary.name+"/"+name);
        if(editable.text===text)revision=editable.revision;
      }catch{/* read-only resource */}
    }
    return {name,bytes:bytes.length,text,revision};
  })};
}
export function saveHookFile(catalog:HookCatalogRoot|null,pkg:HookPackage,input:{expectedDigest:string;rootToken:string;name:string;revision:string;text:string}){
  const {root,directory,scope}=writable(catalog,input.rootToken);
  if(pkg.summary.digest!==input.expectedDigest)throw new WorkspaceReadError("revision_mismatch","Hook source changed");
  if(!pkg.files.has(input.name))throw new WorkspaceReadError("not_found","Hook resource not found");
  const files=new Map(pkg.files);files.set(input.name,textBytes(input.text));validate(pkg.summary.name,files);
  if(readHookPackage(scope,pkg.summary.name).summary.digest!==input.expectedDigest)throw new WorkspaceReadError("revision_mismatch","Hook source changed");
  mutateWorkspace(root,input.rootToken,{action:"save",path:directory+"/"+pkg.summary.name+"/"+input.name,revision:input.revision,text:input.text});
  return readHookPackage(scope,pkg.summary.name).summary;
}
