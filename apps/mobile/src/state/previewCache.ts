import { Directory, File, Paths } from "expo-file-system";
import type { AuthenticatedBinary } from "@nexus/client/types";

const CACHE_NAME="nexus-previews";
const MAX_BYTES=64*1024*1024;
const MAX_FILES=16;
export interface PreviewScope {serverId:string;deviceId:string}
const generations=new Map<string,number>();
const hostFolder=(serverId:string)=>"host-"+encodeURIComponent(serverId);
const root=()=>new Directory(Paths.cache,CACHE_NAME);
export function previewGeneration(serverId:string){return generations.get(serverId)??0;}
function prunePreviews(keepUri:string){
  const cache=root();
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
    if(entry.uri===keepUri||(count<MAX_FILES&&bytes+size<=MAX_BYTES)){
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
  prunePreviews(file.uri);
  return file;
}
export function writePreviewBase64(contentBase64:string,fileName:string,scope:PreviewScope,generation=previewGeneration(scope.serverId)):File{
  const file=createPreviewFile(fileName,scope,generation);
  file.write(contentBase64,{encoding:"base64"});
  prunePreviews(file.uri);
  return file;
}
export function clearHostPreviews(serverId:string){
  generations.set(serverId,previewGeneration(serverId)+1);
  try{const dir=new Directory(root(),hostFolder(serverId));if(dir.exists)dir.delete();}catch{/* OS cache cleanup is best effort. */}
  clearLegacyPreviews();
}
export function clearLegacyPreviews(){
  try{for(const entry of Paths.cache.list())if(entry instanceof File&&entry.name.startsWith("nexus-binary-"))entry.delete();}catch{/* Cache directory can be absent. */}
}
export function previewExists(uri:string):boolean{
  try{return new File(uri).exists;}catch{return false;}
}
