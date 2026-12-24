import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {describe,expect,it,vi} from "vitest";
import {resolveBrowserScope,browserSessionIdentity} from "../../scripts/cli/browser/browser-scope.mjs";

const thread=(conversationId:string)=>({conversationId,workspaceId:"default",archivedAt:null});
describe("Browser execution ownership",()=>{
  it("requires explicit manual or verified Thread scope, never guesses by cwd",async()=>{
    const lookup=vi.fn();
    await expect(resolveBrowserScope({env:{PWD:"/example",NEXUS_BACKEND_KIND:"codex"},lookup})).rejects.toMatchObject({code:"BROWSER_SCOPE_REQUIRED"});
    expect(await resolveBrowserScope({env:{},manualScope:"work-1",lookup})).toEqual({kind:"manual",name:"work-1"});
    expect(lookup).not.toHaveBeenCalled();
    await expect(resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a"},manualScope:"work",lookup})).rejects.toMatchObject({code:"BROWSER_SCOPE_CONFLICT"});
    await expect(resolveBrowserScope({env:{},manualScope:"../work",lookup})).rejects.toMatchObject({code:"BROWSER_SCOPE_INVALID"});
  });
  it("uses per-invocation shared ACP context and preserves the same Thread across provider switches",async()=>{
    const lookup=vi.fn(async()=>thread("a"));
    const a=await resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a",NEXUS_WORKSPACE_ID:"default",NEXUS_BACKEND_KIND:"antigravity",CODEX_THREAD_ID:"stale"},lookup});
    const b=await resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a",NEXUS_BACKEND_KIND:"claude"},lookup});
    expect(a).toEqual(b);
    expect(lookup.mock.calls).toEqual([["/api/conversations/a"],["/api/conversations/a"]]);
  });
  it("resolves only the exact native mapping and rejects ambiguity",async()=>{
    const lookup=vi.fn(async(endpoint:string)=>endpoint.includes("resolve-native-session")?{conversationId:"a"}:thread("a"));
    for(const env of [{CODEX_THREAD_ID:"native"},{OPENCODE_SESSION_ID:"native",OPENCODE_THREAD_ID:"native"},{NEXUS_THREAD_ID:"native",NEXUS_BACKEND_KIND:"antigravity"}]){
      expect(await resolveBrowserScope({env,lookup})).toEqual({kind:"thread",workspaceId:"default",conversationId:"a"});
    }
    expect(lookup.mock.calls[0]?.[0]).toBe("/api/conversations/resolve-native-session?sessionId=native&backend=codex");
    await expect(resolveBrowserScope({env:{CODEX_THREAD_ID:"one",OPENCODE_SESSION_ID:"two"},lookup})).rejects.toMatchObject({code:"BROWSER_SCOPE_AMBIGUOUS"});
    await expect(resolveBrowserScope({env:{CODEX_THREAD_ID:"same",OPENCODE_SESSION_ID:"same"},lookup})).rejects.toMatchObject({code:"BROWSER_SCOPE_AMBIGUOUS"});
  });
  it("rejects missing, archived and cross-workspace ownership",async()=>{
    await expect(resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a",NEXUS_WORKSPACE_ID:"foreign"}})).rejects.toMatchObject({code:"BROWSER_SCOPE_INVALID"});
    for(const result of [null,thread("b"),{...thread("a"),archivedAt:"now"},{...thread("a"),workspaceId:"foreign"}]){
      await expect(resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a"},lookup:async()=>result})).rejects.toMatchObject({code:"BROWSER_SCOPE_UNVERIFIED"});
    }
  });
  it("gives each managed Task/Subagent its own verified execution scope",async()=>{
    const lookup=async(endpoint:string)=>endpoint.startsWith("/api/tasks/")?{task:{id:endpoint.split("/").at(-1),workspaceId:"default",conversationId:"a",status:"running"}}:thread("a");
    const a=await resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a",NEXUS_EXECUTION_ID:"job-a"},lookup});
    const b=await resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a",NEXUS_EXECUTION_ID:"job-b"},lookup});
    expect(a).toMatchObject({kind:"execution",executionId:"job-a"});
    expect(a).not.toEqual(b);
    await expect(resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:"a",NEXUS_EXECUTION_ID:"job-a"},lookup:async endpoint=>endpoint.startsWith("/api/tasks/")?{task:{id:"job-a",workspaceId:"default",conversationId:"b",status:"running"}}:thread("a")})).rejects.toMatchObject({code:"BROWSER_SCOPE_UNVERIFIED"});
  });
  it("derives bounded installation, mode and owner-specific session identities",()=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-scope-"));
    const other=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-scope-"));
    try{
      const parent={kind:"thread",workspaceId:"default",conversationId:"a"} as const;
      const identity=browserSessionIdentity(home,parent,null);
      expect(identity.session).toMatch(/^s[0-9a-f]{32}$/);
      expect(identity).toEqual(browserSessionIdentity(home,parent,null));
      expect(identity.session).not.toBe(browserSessionIdentity(home,parent,"work").session);
      expect(identity.session).not.toBe(browserSessionIdentity(home,{...parent,conversationId:"fork"},null).session);
      expect(identity.session).not.toBe(browserSessionIdentity(home,{...parent,kind:"execution",executionId:"job"},null).session);
      expect(identity.namespace).not.toBe(browserSessionIdentity(other,parent,null).namespace);
    }finally{fs.rmSync(home,{recursive:true});fs.rmSync(other,{recursive:true});}
  });
});
