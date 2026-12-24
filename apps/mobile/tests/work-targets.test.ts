import {describe,expect,it,vi} from "vitest";
import {NexusApiClient} from "@nexus/client/client";
import {parseWorktreeOperation,sameWorkTarget,targetForRoot,validTarget,validWorktreeInput,worktreeFolderName,worktreeOperationKey,workTargetsKey} from "../src/features/worktrees/workTarget";
import type {ProjectWorkTargets,WorktreeOperationRequest,WorktreeOperation} from "@nexus/client/types";
import {githubWorkStorageKey,parsePendingGitHubWork,resolvedGitHubWork} from "../src/features/worktrees/githubWorkRequest";

const targets:ProjectWorkTargets={canCreate:true,worktrees:[],roots:[
  {rootId:"primary",label:"Main",access:"read_write",isPrimary:true},
  {rootId:"other",label:"Other",access:"read_write",isPrimary:false}
]};
describe("work targets",()=>{
  it("preserves inherited cwd, resets cwd only when changing roots, and never substitutes a missing root",()=>{
    const target={rootId:"other",workingDirectory:"apps/mobile"};
    expect(targetForRoot(target,"other")).toBe(target);
    expect(targetForRoot(target,"primary")).toEqual({rootId:"primary"});
    expect(sameWorkTarget({rootId:"other"},{rootId:"other",workingDirectory:"."})).toBe(true);
    expect(sameWorkTarget(target,{rootId:"other"})).toBe(false);
    expect(sameWorkTarget(null,{rootId:"primary"})).toBe(false);
    expect(validTarget(target,targets)).toBe(true);
    expect(validTarget({rootId:"gone"},targets)).toBe(false);
    expect(validTarget(target,undefined)).toBe(false);
    for(const workingDirectory of ["../outside","/tmp","a/../b","a\\b","\0"])expect(validTarget({rootId:"other",workingDirectory},targets)).toBe(false);
  });
  it("uses one host-, device- and project-scoped pending operation and cache identity",()=>{
    expect(workTargetsKey("air","one","repo")).not.toEqual(workTargetsKey("mini","one","repo"));
    expect(worktreeOperationKey("air","one","repo")).not.toBe(worktreeOperationKey("air","two","repo"));
    const request:WorktreeOperationRequest={requestId:"stable_request_identifier",action:"remove",rootId:"other",expectedRevision:"a".repeat(64)};
    expect(parseWorktreeOperation(JSON.stringify(request))).toEqual(request);
    expect(parseWorktreeOperation(JSON.stringify({...request,expectedRevision:"stale"}))).toBeNull();
    expect(parseWorktreeOperation("invalid json")).toBeNull();
    expect(worktreeFolderName("feature/a/b")).toBe("feature-a-b");
    expect(validWorktreeInput("feature-a","feature/a")).toBe(true);
    expect(validWorktreeInput("../external","feature/a")).toBe(false);
  });
  it("recovers GitHub work receipts only for the same host/device/project and request",()=>{
    const request={requestId:"stable_request_identifier",kind:"pulls",number:42,title:"Fix"};
    expect(parsePendingGitHubWork(JSON.stringify(request))).toEqual(request);
    expect(parsePendingGitHubWork(JSON.stringify({...request,number:0}))).toBeNull();
    expect(githubWorkStorageKey("air","one","repo")).not.toBe(githubWorkStorageKey("mini","one","repo"));
    expect(githubWorkStorageKey("air","one","repo")).not.toBe(githubWorkStorageKey("air","two","repo"));
    const receipt:WorktreeOperation={requestId:request.requestId,action:"create",status:"succeeded",result:{conversationId:"child",draft:"Read PR"},error:null};
    expect(resolvedGitHubWork(receipt,request.requestId)).toEqual(receipt.result);
    expect(resolvedGitHubWork(receipt,"different_request")).toBeNull();
    expect(resolvedGitHubWork({...receipt,status:"interrupted"},request.requestId)).toBeNull();
  });
  it("submits exact request IDs, checkout revision, and target on the common HTTP API",async()=>{
    const fetch=vi.fn(async(_url:string,_init:RequestInit)=>new Response(JSON.stringify({status:"succeeded"}),{status:200}));
    const client=new NexusApiClient({origin:"https://fixture.example",token:"fixture",fetchImpl:fetch as unknown as typeof globalThis.fetch});
    const request:WorktreeOperationRequest={requestId:"stable_request_identifier",action:"remove",rootId:"other",expectedRevision:"a".repeat(64)};
    await client.submitWorktreeOperation("repo",request);
    await client.getWorktreeOperation("repo",request.requestId);
    await client.createConversation({projectId:"repo",target:{rootId:"other",workingDirectory:"apps/mobile"}});
    await client.createFork("thread",{boundary:{kind:"latest",expectedSeq:2},intent:{kind:"fork"},clientRequestId:"fork",target:{rootId:"other"}});
    expect(fetch.mock.calls[0][0]).toBe("https://fixture.example/api/projects/repo/worktrees/other");
    expect(fetch.mock.calls[0][1].method).toBe("DELETE");
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({requestId:request.requestId,expectedRevision:request.expectedRevision,confirm:true});
    expect(fetch.mock.calls[1][0]).toBe("https://fixture.example/api/projects/repo/worktree-operations/"+request.requestId);
    expect(JSON.parse(String(fetch.mock.calls[2][1].body)).target).toEqual({rootId:"other",workingDirectory:"apps/mobile"});
    expect(JSON.parse(String(fetch.mock.calls[3][1].body)).target).toEqual({rootId:"other"});
    await client.createConversation({cwd:"/allowed/example",title:"No project"});
    await client.createFork("thread",{intent:{kind:"fork"},clientRequestId:"fork-cwd",cwd:"/allowed/other"});
    await client.workOnGitHubItem("repo","pulls",42,request.requestId);
    expect(JSON.parse(String(fetch.mock.calls[4][1].body))).toEqual({cwd:"/allowed/example",title:"No project"});
    expect(JSON.parse(String(fetch.mock.calls[5][1].body)).cwd).toBe("/allowed/other");
    expect(fetch.mock.calls[6][0]).toBe("https://fixture.example/api/projects/repo/github/pulls/42/work");
    expect(JSON.parse(String(fetch.mock.calls[6][1].body))).toEqual({requestId:request.requestId});
  });
});
