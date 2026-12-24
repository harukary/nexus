import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,describe,expect,it} from "vitest";
import {artifactDestination,browserFileScope,confirmArtifact,resolveUploadFile,verifyUploadFile,type FileScope} from "../../scripts/cli/browser/browser-files.mjs";

const roots:string[]=[];
function fixture(){
  const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-browser-file-")));
  roots.push(temp);
  const home=path.join(temp,"nexus"),root=path.join(temp,"project"),work=path.join(root,"sub"),artifacts=path.join(home,"browser","sessions","owner","artifacts");
  const excluded=path.join(root,".worktree"),foreign=path.join(home,"browser","sessions","foreign","artifacts");
  for(const d of [work,artifacts,excluded,foreign])fs.mkdirSync(d,{recursive:true,mode:0o700});
  const scope:FileScope={canonicalPath:root,workingDir:work,excludedPaths:[excluded],denySensitive:false,denyPrivatePaths:false};
  const file=(dir:string,name:string)=>{const p=path.join(dir,name);fs.writeFileSync(p,"fixture",{mode:0o600});return p;};
  return {temp,home,root,work,artifacts,excluded,foreign,scope,file,options:{scope,home,artifactDir:artifacts}};
}
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});

describe("Browser file scope",()=>{
  it("resolves relative inputs within the exact work target and owned artifacts",()=>{
    const f=fixture(),source=f.file(f.work,"image.png"),artifact=f.file(f.artifacts,"result.png");
    expect(resolveUploadFile("image.png",f.options)).toMatchObject({path:source,bytes:7});
    expect(resolveUploadFile(artifact,{...f.options,scope:null})).toMatchObject({path:artifact,bytes:7});
    expect(resolveUploadFile(f.file(f.root,"ordinary.txt"),f.options)).toMatchObject({bytes:7});
  });
  it("rejects traversal, foreign artifacts, protected stores, symlinks and hardlinks",()=>{
    const f=fixture(),source=f.file(f.work,"image.png");
    const outside=f.file(f.temp,"outside.txt");
    const foreign=f.file(f.foreign,"foreign.png");
    const excluded=f.file(f.excluded,"file.txt");
    fs.symlinkSync(outside,path.join(f.work,"link"));
    fs.linkSync(source,path.join(f.work,"hard"));
    const privateDir=path.join(f.root,".ssh");fs.mkdirSync(privateDir);
    const privateFile=f.file(privateDir,"fixture.txt");
    for(const raw of ["../ordinary.txt","link","hard",outside,foreign,excluded,privateFile,f.work]){
      expect(()=>resolveUploadFile(raw,{...f.options,allowSensitive:true}),raw).toThrow(expect.objectContaining({code:"BROWSER_FILE_SCOPE"}));
    }
  });
  it("requires explicit opt-in for sensitive files and never overrides denySensitive roots",()=>{
    const f=fixture(),secret=f.file(f.work,"service-account.json");
    expect(()=>resolveUploadFile(secret,f.options)).toThrow(expect.objectContaining({code:"SENSITIVE_UPLOAD_BLOCKED"}));
    expect(resolveUploadFile(secret,{...f.options,allowSensitive:true})).toMatchObject({bytes:7});
    expect(()=>resolveUploadFile(secret,{...f.options,scope:{...f.scope,denySensitive:true},allowSensitive:true})).toThrow(expect.objectContaining({code:"BROWSER_FILE_SCOPE"}));
    const artifact=f.file(f.artifacts,"credentials.json");
    expect(()=>resolveUploadFile(artifact,{...f.options,scope:null})).toThrow(expect.objectContaining({code:"SENSITIVE_UPLOAD_BLOCKED"}));
  });
  it("detects source changes and refuses artifact clobbering",()=>{
    const f=fixture(),source=f.file(f.work,"input.txt");
    const input=resolveUploadFile(source,f.options);
    verifyUploadFile(input);
    fs.writeFileSync(source,"changed");
    expect(()=>verifyUploadFile(input)).toThrow(expect.objectContaining({code:"BROWSER_FILE_CHANGED"}));
    const dest=artifactDestination(f.artifacts,"output.png");
    fs.writeFileSync(dest,"fixture");
    expect(confirmArtifact(dest)).toEqual({path:dest,bytes:7});
    expect(fs.statSync(dest).mode&0o777).toBe(0o600);
    expect(()=>artifactDestination(f.artifacts,"output.png")).toThrow();
    expect(()=>artifactDestination(f.artifacts,"../outside.png")).toThrow();
  });
  it("verifies Task cwd within the parent's actual canonical scope",async()=>{
    const f=fixture();
    const scope={kind:"execution",conversationId:"parent",workspaceId:"default",executionId:"job"} as const;
    const lookup=async(url:string)=>url.startsWith("/api/tasks/")?{task:{id:"job",conversationId:"parent",workspaceId:"default",cwd:f.work,status:"running"}}:f.scope;
    expect(await browserFileScope(scope,{},lookup)).toEqual(f.scope);
    await expect(browserFileScope(scope,{},async url=>url.startsWith("/api/tasks/")?{task:{id:"job",conversationId:"parent",workspaceId:"default",cwd:f.temp,status:"running"}}:f.scope)).rejects.toMatchObject({code:"BROWSER_FILE_SCOPE"});
    expect((await browserFileScope({kind:"manual",name:"work"},{NEXUS_CALLER_CWD:f.work})).canonicalPath).toBe(f.work);
  });
});
