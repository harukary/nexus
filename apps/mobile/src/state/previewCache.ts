import { Directory, File, Paths } from "expo-file-system";
import type { AuthenticatedBinary } from "@nexus/client/types";

const CACHE_NAME="nexus-previews";
const ICON_CACHE_NAME="nexus-project-icons";
const MAX_BYTES=64*1024*1024;
const MAX_FILES=16;
const MAX_ICON_BYTES=16*1024*1024;
const MAX_ICON_FILES=64;
const ICON_MAX_AGE_MS=24*60*60*1000;
export interface PreviewScope {serverId:string;deviceId:string}
const generations=new Map<string,number>();
const hostFolder=(serverId:string)=>"host-"+encodeURIComponent(serverId);
const root=()=>new Directory(Paths.cache,CACHE_NAME);
const iconRoot=()=>new Directory(Paths.cache,ICON_CACHE_NAME);
export function previewGeneration(serverId:string){return generations.get(serverId)??0;}
function hashKey(input:string):string{
  let h1=0x811c9dc5,h2=0x01000193;
  for(let i=0;i<input.length;i++){
    const c=input.charCodeAt(i);
    h1=Math.imul(h1^c,0x01000193)>>>0;
    h2=Math.imul(h2^c,0x85ebca6b)>>>0;
  }
  return h1.toString(16).padStart(8,"0")+h2.toString(16).padStart(8,"0");
}
function iconExtension(iconPath:string,mimeType?:string):string{
  const mime=(mimeType??"").split(";",1)[0]?.trim().toLowerCase();
  if(mime==="image/png")return ".png";
  if(mime==="image/jpeg")return ".jpg";
  if(mime==="image/webp")return ".webp";
  if(mime==="image/gif")return ".gif";
  const dot=iconPath.lastIndexOf(".");
  const ext=dot>=0?iconPath.slice(dot).toLowerCase():"";
  return ext===".png"||ext===".jpg"||ext===".jpeg"||ext===".webp"||ext===".gif"?ext:".png";
}
function iconFileBase(scope:PreviewScope,projectId:string,rootId:string,iconPath:string):string{
  return `icon-${hashKey(`${scope.serverId}:${scope.deviceId}:${projectId}:${rootId}:${iconPath}`)}`;
}
function pruneDirectory(cache:Directory,keepUri:string,maxFiles:number,maxBytes:number){
  const entries:File[]=[];
  if(!cache.exists)return;
  for(const host of cache.list()){
    if(!(host instanceof Directory))continue;
    for(const entry of host.list())if(entry instanceof File)entries.push(entry);
  }
  entries.sort((a,b)=>a.uri===keepUri?-1:b.uri===keepUri?1:(b.modificationTime??0)-(a.modificationTime??0));
  let bytes=0,count=0;
  for(const entry of entries){
    const size=entry.size??0;
    if(entry.uri===keepUri||(count<maxFiles&&bytes+size<=maxBytes)){
      bytes+=size;count++;
    }else{try{entry.delete();}catch{/* OS cache cleanup is best effort. */}}
  }
}
function createPreviewFile(fileName:string,scope:PreviewScope,generation:number):File{
  if(generation!==previewGeneration(scope.serverId))throw new Error("Host connection changed");
  const dir=new Directory(root(),hostFolder(scope.serverId));
  dir.create({intermediates:true,idempotent:true});
  const safeName=fileName.replace(/[^a-zA-Z0-9._-]/g,"_").slice(-120)||"download";
  const file=new File(dir,`device-${encodeURIComponent(scope.deviceId)}-${Date.now()}-${Math.random().toString(36).slice(2,10)}-${safeName}`);
  file.create();
  return file;
}
export function writePreview(binary:AuthenticatedBinary,fileName:string,scope:PreviewScope,generation=previewGeneration(scope.serverId)):File{
  const file=createPreviewFile(fileName,scope,generation);
  file.write(binary.bytes);
  pruneDirectory(root(),file.uri,MAX_FILES,MAX_BYTES);
  return file;
}
export function writePreviewBase64(contentBase64:string,fileName:string,scope:PreviewScope,generation=previewGeneration(scope.serverId)):File{
  const file=createPreviewFile(fileName,scope,generation);
  file.write(contentBase64,{encoding:"base64"});
  pruneDirectory(root(),file.uri,MAX_FILES,MAX_BYTES);
  return file;
}
export function readProjectIconPreview(scope:PreviewScope,projectId:string,rootId:string,iconPath:string):string|null{
  try{
    const dir=new Directory(iconRoot(),hostFolder(scope.serverId));
    if(!dir.exists)return null;
    const prefix=iconFileBase(scope,projectId,rootId,iconPath)+".";
    const now=Date.now();
    for(const entry of dir.list()){
      if(!(entry instanceof File)||!entry.name.startsWith(prefix))continue;
      const age=now-(entry.modificationTime??now);
      if((entry.size??0)>0&&age<ICON_MAX_AGE_MS)return entry.uri;
    }
    return null;
  }catch{return null;}
}
export function writeProjectIconPreview(
  binary:AuthenticatedBinary,
  scope:PreviewScope,
  projectId:string,
  rootId:string,
  iconPath:string,
  generation=previewGeneration(scope.serverId)
):File{
  if(generation!==previewGeneration(scope.serverId))throw new Error("Host connection changed");
  const dir=new Directory(iconRoot(),hostFolder(scope.serverId));
  dir.create({intermediates:true,idempotent:true});
  const prefix=iconFileBase(scope,projectId,rootId,iconPath)+".";
  const fileName=prefix+iconExtension(iconPath,binary.mimeType).slice(1);
  // Remove any stale extension variant for the same icon key.
  for(const entry of dir.list()){
    if(entry instanceof File&&entry.name.startsWith(prefix)&&entry.name!==fileName){
      try{entry.delete();}catch{/* OS cache cleanup is best effort. */}
    }
  }
  const file=new File(dir,fileName);
  file.create({overwrite:true});
  file.write(binary.bytes);
  pruneDirectory(iconRoot(),file.uri,MAX_ICON_FILES,MAX_ICON_BYTES);
  return file;
}
export function clearHostPreviews(serverId:string){
  generations.set(serverId,previewGeneration(serverId)+1);
  for(const base of [root(),iconRoot()]){
    try{const dir=new Directory(base,hostFolder(serverId));if(dir.exists)dir.delete();}catch{/* OS cache cleanup is best effort. */}
  }
  clearLegacyPreviews();
}
export function clearLegacyPreviews(){
  try{for(const entry of Paths.cache.list())if(entry instanceof File&&entry.name.startsWith("nexus-binary-"))entry.delete();}catch{/* Cache directory can be absent. */}
}
export function previewExists(uri:string):boolean{
  try{return new File(uri).exists;}catch{return false;}
}
