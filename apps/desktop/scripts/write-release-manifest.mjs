// Build metadata for a versioned, signed and notarized stable release ZIP.
import { createReadStream } from "node:fs";
import { stat, writeFile, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";

const [version,archive]=process.argv.slice(2);
if(!version||!archive||!/^\d+\.\d+\.\d+$/.test(version)||basename(archive)!=="Nexus-Desktop-mac-arm64-"+version+".zip"){
  throw new Error("Expected a stable version and the corresponding versioned Desktop archive.");
}
const {size}=await stat(archive);
if(!size)throw new Error("Empty release archive.");
const hash=createHash("sha256");
for await(const bytes of createReadStream(archive))hash.update(bytes);
const sha256=hash.digest("hex");
const manifest={currentRelease:version,releases:[{version,updateTo:{
  version,name:"Nexus Desktop "+version,
  pub_date:new Date().toISOString(),notes:"",
  url:"https://github.com/harukary/nexus/releases/download/v"+version+"/"+basename(archive),
  sha256,size
}}]};
const path=join(dirname(archive),"Nexus-Desktop-darwin-arm64-releases.json");
await writeFile(path+".tmp",JSON.stringify(manifest,null,2)+"\n");
await rename(path+".tmp",path);
console.log(path);
