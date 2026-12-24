import { skipToken, useQuery, type QueryClient } from "@tanstack/react-query";
import { NexusApiError } from "@nexus/client/client";
import { fileRangeCache } from "../../utils/incrementalContent";

const filesKeys = new Set(["files", "files-search", "file-content-range", "file-image"]);
const gitKeys = new Set(["git-status", "git-diff", "git-diff-page"]);

export function useFilesChange(serverId: string | undefined, deviceId: string | undefined, projectId: string | undefined) {
  return useQuery({
    queryKey: ["files-change", serverId, deviceId, projectId], queryFn: skipToken, initialData: 0,
  }).data;
}

export function invalidateFileMutation(client: QueryClient, serverId: string, deviceId: string, projectId: string) {
  fileRangeCache.deleteMatching(key => {
    const [server, device, kind, project] = JSON.parse(key);
    return server === serverId && device === deviceId &&
      (kind==="thread"||((kind==="project"||kind==="repository-skill")&&project===projectId));
  });
  client.setQueryData<number>(["files-change", serverId, deviceId, projectId], value => (value ?? 0) + 1);
  client.setQueryData<number>(["files-change",serverId,deviceId,"@unassigned"],value=>(value??0)+1);
  return client.invalidateQueries({
    predicate: ({ queryKey: [key, server, first, second, third] }) => {
      if (server !== serverId || typeof key !== "string") return false;
      if (gitKeys.has(key)) return first === projectId;
      if (key === "projects") return first === deviceId;
      if (key === "project-skills") return first === deviceId && second === projectId;
      if (key === "skill-package") return first === deviceId && second === "repository" && third === projectId;
      if (key === "context-prompts" || key === "context-subagents") return first === deviceId && second === "repository" && third === projectId;
      if(key==="composer-completion")return first===deviceId;
      return filesKeys.has(key) && first === deviceId && (second==="thread"||((second === "project" || second === "repository-skill") && third === projectId));
    },
  });
}

/** A directory selected without a Project can overlap a registered checkout.
 * Refresh workspace caches on this host/device rather than guessing which
 * Project owns the modified file. Shared Context is outside this file scope.
 */
export function invalidateUnassignedFileMutation(client:QueryClient,serverId:string,deviceId:string){
  fileRangeCache.deleteMatching(key=>{
    const [server,device,kind]=JSON.parse(key);
    return server===serverId&&device===deviceId&&kind!=="shared-skill";
  });
  client.setQueryData<number>(["files-change",serverId,deviceId,"@unassigned"],value=>(value??0)+1);
  client.setQueriesData<number>({predicate:({queryKey:[key,server,device,scope]})=>
    key==="files-change"&&server===serverId&&device===deviceId&&typeof scope==="string"&&scope!=="@unassigned"
  },value=>(value??0)+1);
  return client.invalidateQueries({predicate:({queryKey:[key,server,device,kind]})=>
    server===serverId&&typeof key==="string"&&(gitKeys.has(key)||(device===deviceId&&(
      key==="projects"||key==="project-skills"||key==="composer-completion"||
      ((key==="skill-package"||key==="context-prompts"||key==="context-subagents")&&kind==="repository")||
      (filesKeys.has(key)&&kind!=="shared-skill")
    )))
  });
}

export function invalidateSharedSkillMutation(client:QueryClient,serverId:string,deviceId:string) {
  fileRangeCache.deleteMatching(key => {
    const [server, device, kind] = JSON.parse(key);
    return server===serverId&&device===deviceId&&kind==="shared-skill";
  });
  client.setQueryData<number>(["files-change",serverId,deviceId,undefined],value=>(value??0)+1);
  return client.invalidateQueries({
    predicate:({queryKey:[key,server,device,kind]})=>
      server===serverId&&device===deviceId&&(
        key==="shared-context"||(key==="skill-package"&&kind==="shared")||
        (typeof key==="string"&&filesKeys.has(key)&&kind==="shared-skill")
      )
  });
}

export function fileMutationOutcome(error: unknown): "uncertain" | "stale" | "rejected" {
  if (!(error instanceof NexusApiError)) return "uncertain";
  if (error.code === "revision_mismatch" || error.code === "root_changed" || error.code === "not_found") return "stale";
  if (error.code === "write_unsupported") return "rejected";
  const status = error.statusCode ?? 0;
  return status >= 400 && status < 500 && status !== 408 && Boolean(error.code) ? "rejected" : "uncertain";
}
