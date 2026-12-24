import fs from "node:fs";
import {execFileSync} from "node:child_process";
import path from "node:path";
import {fileURLToPath} from "node:url";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const version=JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8")).version;
let revision=null;
try{
  const git=(...args)=>execFileSync("git",["-C",root,...args],{encoding:"utf8",timeout:5000,stdio:["ignore","pipe","ignore"]}).trim();
  if(!git("status","--porcelain=v1","--untracked-files=normal")){
    const head=git("rev-parse","HEAD");
    if(/^[0-9a-f]{40}$/.test(head))revision=head;
  }
}catch{/* Build from an archive or dirty checkout is intentionally unverified. */}
const target=path.join(root,"dist","runtime-build.json");
fs.writeFileSync(target,JSON.stringify({version,revision,builtAt:new Date().toISOString()})+"\n");
