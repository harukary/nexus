import path from "node:path";

export class ContextCwdPolicyError extends Error {
  constructor() {
    super("context cwd is not allowed");
    this.name = "ContextCwdPolicyError";
  }
}

function isPathWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveRestrictedPath(input: {
  requestedPath: string | undefined;
  fallbackPath: string;
  allowedRoots: string[];
  cwdPolicy: "restricted" | "unrestricted";
}): string {
  const resolved =
    input.requestedPath && input.requestedPath.trim().length > 0
      ? path.resolve(input.requestedPath)
      : path.resolve(input.fallbackPath);
  if (input.cwdPolicy === "unrestricted") {
    return resolved;
  }
  const allowedRoots = [...new Set(input.allowedRoots.map((root) => path.resolve(root)))];
  if (allowedRoots.some((root) => isPathWithin(root, resolved))) {
    return resolved;
  }
  throw new ContextCwdPolicyError();
}

function resolveRestrictedCwd(input: {
  requestedCwd: string | undefined;
  fallback: "repo" | "workspace";
  cwdPolicy: "restricted" | "unrestricted";
  repoRoot: string;
  workspaceRoot: string;
}): string {
  return resolveRestrictedPath({
    requestedPath: input.requestedCwd,
    fallbackPath: input.fallback === "repo" ? input.repoRoot : input.workspaceRoot,
    allowedRoots: [input.repoRoot, input.workspaceRoot],
    cwdPolicy: input.cwdPolicy
  });
}


export function createContextScope(deps:{
  repoRoot:string;workspaceRoot:string;
  getCwdPolicy:()=>"restricted"|"unrestricted";
  resolveSessionDefaultCwd:(id:string)=>string|undefined;
}){
  return (input:{requestedCwd?:string|undefined;conversationId?:string|undefined;fallback:"repo"|"workspace"})=>{
    const sessionCwd = !input.requestedCwd&&input.conversationId
      ? deps.resolveSessionDefaultCwd(input.conversationId) : undefined;
    return resolveRestrictedCwd({
      requestedCwd:input.requestedCwd??sessionCwd,
      fallback:input.fallback,cwdPolicy:deps.getCwdPolicy(),
      repoRoot:deps.repoRoot,workspaceRoot:deps.workspaceRoot
    });
  };
}
