import {QueryClient} from "@tanstack/react-query";
import {describe,expect,it,vi} from "vitest";
import {NexusApiClient} from "@nexus/client/client";
import {invalidateSharedSkillMutation} from "../src/features/files/fileMutationState";
describe("canonical Skill package client",()=>{
  it("uses the explicit checkout and deletion revision, and distinguishes saved source from publication",async()=>{
    const context={published:false,runtime:{}};
    const fetchImpl=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
      const endpoint=new URL(String(url)).pathname;
      if(endpoint.endsWith("/mutate"))return Response.json({path:"references/guide.md",context});
      if(init?.method==="GET")return Response.json({deleteRevision:"a".repeat(64)});
      if(endpoint.endsWith("/publish"))return Response.json({context});
      return Response.json({name:"demo",...(endpoint.includes("/shared/")?{context}:{})});
    });
    const client=new NexusApiClient({origin:"https://host.test",fetchImpl});
    const shared={kind:"shared"} as const;
    const repo={kind:"repository",projectId:"p/id",rootId:"root_feature"} as const;
    const draft={name:"demo",description:"Description",instructions:"Body",rootToken:"b".repeat(64)};
    const revision="a".repeat(64);
    expect(await client.createSkill(shared,draft)).toEqual({name:"demo",context});
    expect(await client.createSkill(repo,draft)).toEqual({name:"demo"});
    expect(await client.getSkillPackage(repo,"demo")).toEqual({deleteRevision:revision});
    expect(await client.deleteSkill(repo,"demo",revision)).toEqual({name:"demo"});
    expect(await client.publishSharedSkills()).toEqual({context});
    expect(await client.mutateFile({kind:"shared-skill",packageId:"skill_demo"},draft.rootToken,{action:"create-file",path:"references/guide.md"})).toEqual({path:"references/guide.md",context});
    const calls=fetchImpl.mock.calls.map(([url,init])=>({url:new URL(String(url)).pathname,method:init?.method,body:init?.body?JSON.parse(String(init.body)):null}));
    expect(calls[0]).toMatchObject({url:"/api/context/shared/skills",method:"POST",body:draft});
    expect(calls[1]).toMatchObject({url:"/api/projects/p%2Fid/context/root_feature/skills",method:"POST",body:draft});
    expect(calls[2]?.url).toBe("/api/projects/p%2Fid/context/root_feature/skills/demo/package");
    expect(calls[3]).toMatchObject({method:"DELETE",body:{expectedRevision:revision,confirm:true}});
    expect(calls[4]?.url).toBe("/api/context/shared/skills/publish");
    expect(calls[5]).toMatchObject({url:"/api/context/shared/skills/skill_demo/files/mutate",method:"POST"});
  });
  it("addresses conflicting shared packages by ID, never by their display name",async()=>{
    const publication={codex:"current",claude:"out_of_sync"};
    const fetchImpl=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
      if(init?.method==="DELETE")return Response.json({name:"demo",packageId:"skill_user",context:{published:true,runtime:{}}});
      return Response.json({deleteRevision:"a".repeat(64),publication});
    });
    const client=new NexusApiClient({origin:"https://host.test",fetchImpl});
    const location={kind:"shared"} as const;
    expect(await client.getSkillPackage(location,"skill_common")).toMatchObject({publication});
    expect(await client.getSkillPackage(location,"skill_user")).toMatchObject({publication});
    expect(await client.deleteSkill(location,"skill_user","a".repeat(64))).toMatchObject({packageId:"skill_user",name:"demo"});
    await expect(client.deleteSkill(location,"skill_common","a".repeat(64))).rejects.toMatchObject({kind:"uncertain"});
    expect(fetchImpl.mock.calls.map(([url])=>new URL(String(url)).pathname)).toEqual([
      "/api/context/shared/skills/skill_common/package","/api/context/shared/skills/skill_user/package",
      "/api/context/shared/skills/skill_user/package","/api/context/shared/skills/skill_common/package"
    ]);
  });
  it("requires a publication receipt for a shared mutation",async()=>{
    const client=new NexusApiClient({origin:"https://host.test",fetchImpl:vi.fn(async()=>Response.json({name:"demo",path:"file.md"}))});
    await expect(client.createSkill({kind:"shared"},{name:"demo",description:"x",instructions:"y",rootToken:"a".repeat(64)})).rejects.toMatchObject({kind:"uncertain"});
    await expect(client.mutateFile({kind:"shared-skill",packageId:"skill_demo"},"a".repeat(64),{action:"create-file",path:"file.md"})).rejects.toMatchObject({kind:"uncertain"});
  });
  it("refreshes only the edited host's shared Context and file cache",async()=>{
    const cache=new QueryClient();
    const affected=[["shared-context","host","device"],["files","host","device","shared-skill","demo"],["skill-package","host","device","shared","demo"]];
    const untouched=[["shared-context","other","device"],["files","host","other-device","shared-skill","demo"],["files","host","device","project","p","primary"],["context-prompts","host","device","shared"]];
    for(const key of [...affected,...untouched])cache.setQueryData(key,{});
    await invalidateSharedSkillMutation(cache,"host","device");
    for(const key of affected)expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
    for(const key of untouched)expect(cache.getQueryState(key)?.isInvalidated).toBe(false);
    expect(cache.getQueryData(["files-change","host","device",undefined])).toBe(1);
    cache.clear();
  });
});
