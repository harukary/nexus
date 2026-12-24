import { createHash } from "node:crypto";
import path from "node:path";
import { assertRootPath, normalizeSafeRelPath, readTextRange, resolveWorkspaceEntry, searchFiles,
  WorkspaceReadError, type RegisteredProjectRoot } from "../projects/workspace-reader.js";
import type { FileRef } from "../storage/conversation-repository.js";

export interface VerifiedFileRef {
  ref: FileRef;
  revision: string;
  relativeToCwd: string;
  startLine: number;
  endLine: number;
  isBinary: boolean;
  lines: string[];
}

/** References authorize a path in the selected checkout, not any other registered root. */
export function verifyFileReference(root:RegisteredProjectRoot, workingDir:string, ref:FileRef):VerifiedFileRef {
  try {
    if(ref.rootId!==root.rootId || (ref.startLine!==undefined&&ref.endLine!==undefined&&ref.endLine<ref.startLine))
      throw new Error("file_ref_invalid");
    const relative=normalizeSafeRelPath(ref.path);
    if(!relative)throw new Error("file_ref_invalid");
    assertRootPath(root,relative);
    const entry=resolveWorkspaceEntry(root.canonicalPath,relative);
    const relativeToCwd=path.relative(workingDir,entry.fullPath).split(path.sep).join("/")||".";
    if(ref.kind==="directory") {
      if(!entry.stat.isDirectory()||ref.startLine!==undefined||ref.endLine!==undefined)throw new Error("file_ref_invalid");
      // Directory references identify the directory itself; contents are not recursively attached.
      const revision=createHash("sha256").update(JSON.stringify([entry.stat.dev,entry.stat.ino,entry.stat.birthtimeMs])).digest("hex").slice(0,16);
      if(ref.revision!==undefined&&ref.revision!==revision)throw new Error("file_ref_revision_mismatch");
      return {ref:{kind:"directory",rootId:root.rootId,path:relative,revision},revision,relativeToCwd,startLine:0,endLine:0,isBinary:false,lines:[]};
    }
    if(!entry.stat.isFile())throw new Error("file_ref_invalid");
    const range=readTextRange({roots:[root],rootId:root.rootId,relPath:relative,
      ...(ref.startLine!==undefined?{startLine:ref.startLine}:{}),...(ref.endLine!==undefined?{endLine:ref.endLine}:{})});
    if(ref.revision!==undefined&&ref.revision!==range.revision)throw new Error("file_ref_revision_mismatch");
    return {ref:{...ref,kind:"file",path:relative,revision:range.revision},relativeToCwd,
      revision:range.revision,startLine:range.startLine,endLine:range.endLine,isBinary:range.isBinary,lines:range.lines};
  } catch(error) {
    if(error instanceof WorkspaceReadError)throw new Error("file_ref_invalid",{cause:error});
    throw error;
  }
}

export function completeFileReferences(root:RegisteredProjectRoot, query:string) {
  const found=searchFiles({roots:[root],rootId:root.rootId,query,mode:"name",includeDirectories:true,limit:30});
  return {
    items:found.matches.map(match=>({kind:match.kind??"file",label:match.path.split("/").at(-1)??match.path,
      detail:match.path,reference:{kind:match.kind??"file",rootId:root.rootId,path:match.path}})),
    truncated:found.truncated,
  };
}
