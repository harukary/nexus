import { describe, expect, it, vi } from "vitest";
import { externalHttpUrl } from "../src/main/external-link";
import { attachmentInput, MAX_ATTACHMENT_BYTES } from "../src/main/attachment-input";
import { workspaceSource } from "../src/main/operations";
import type { NexusApiClient } from "@nexus/client/client";
import { completionToken, consumeCompletion } from "@nexus/client/composerCompletion";

describe("workspace boundaries",()=>{
  it("accepts only bounded attachment bytes and safe names, not filesystem paths",()=>{
    expect(attachmentInput("日本語.png",new Uint8Array([1,2,3]))).toEqual({fileName:"日本語.png",contentBase64:"AQID"});
    for(const name of ["/etc/passwd","../sample","..","a\\b","", "a\n.txt"])expect(()=>attachmentInput(name,new Uint8Array([1]))).toThrow();
    for(const bytes of ["/etc/passwd",new Uint8Array(),new Uint8Array(MAX_ATTACHMENT_BYTES+1),{0:1,length:1}])expect(()=>attachmentInput("sample.txt",bytes)).toThrow();
  });
  it("opens only ordinary HTTP(S) links",()=>{
    expect(externalHttpUrl("https://example.com/path")).toBe("https://example.com/path");
    for(const url of ["file:///tmp/test","javascript:alert(1)","https://user:pass@example.com","https://example.com/\nfoo",null])expect(()=>externalHttpUrl(url)).toThrow();
  });
  it("uses an explicit registered root without a thread and rejects a different root",async()=>{
    const listProjectRoots=vi.fn().mockResolvedValue({projectId:"project",roots:[{rootId:"primary"}]});
    const client={listProjectRoots} as unknown as NexusApiClient;
    expect(await workspaceSource(client,{kind:"project",projectId:"project",rootId:"primary"})).toEqual({kind:"project",projectId:"project",rootId:"primary"});
    expect(await workspaceSource(client,{kind:"repository-skill",projectId:"project",rootId:"primary",skillName:"review"})).toEqual({kind:"repository-skill",projectId:"project",checkoutRootId:"primary",skillName:"review"});
    await expect(workspaceSource(client,{kind:"project",projectId:"project",rootId:"other"})).rejects.toThrow("Project root unavailable");
    await expect(workspaceSource(client,{kind:"project",projectId:"other",rootId:"primary"})).rejects.toThrow("Project root unavailable");
  });
  it("preserves literal input and rejects stale completion tokens",()=>{
    const token=completionToken("Check @README",{start:13,end:13});
    expect(token?.kind).toBe("file");
    expect(consumeCompletion("Check @README",{start:13,end:13},token!)).toBe("Check ");
    expect(consumeCompletion("Check @CHANGE",{start:13,end:13},token!)).toBeNull();
    expect(completionToken("` @README",{start:9,end:9})).toBeNull();
    expect(completionToken("user@example.com",{start:16,end:16})).toBeNull();
  });
});
