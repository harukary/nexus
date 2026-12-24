import { describe, expect, it, vi } from "vitest";
import { compareVersions, parseInstalledVersion, ProviderVersions } from "../../src/server/provider-versions.js";
describe("provider release channels",()=>{
  it("parses installed output without treating a prerelease as a stable version",()=>{
    expect(parseInstalledVersion("opencode v2.4.1")).toBe("2.4.1");
    expect(parseInstalledVersion("2.1.332 (Claude Code)")).toBe("2.1.332");
    expect(parseInstalledVersion("v2.5.0-beta.1")).toBeNull();
    expect(compareVersions("2.10.0","2.9.9")).toBeGreaterThan(0);
  });
  it("selects the highest matching major even when the default latest is v1",async()=>{
    const request=vi.fn(async()=>Response.json([
      {tag_name:"v1.19.6",draft:false,prerelease:false},
      {tag_name:"v2.4.3",draft:false,prerelease:false},
      {tag_name:"v2.4.4",draft:false,prerelease:false},
      {tag_name:"v2.5.0",draft:false,prerelease:true},
      {tag_name:"v2.5.1",draft:true,prerelease:false},
      {tag_name:"process-daemon-v8.0.0",draft:false,prerelease:false}
    ]));
    const service=new ProviderVersions(request as typeof fetch);
    expect(await service.latest("opencode","opencode v2.4.1")).toBe("2.4.4");
    expect(await service.latest("opencode","v2.4.2")).toBe("2.4.4");
    expect(request).toHaveBeenCalledOnce();
    expect(await service.latest("opencode","v1.19.5")).toBe("1.19.6");
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("returns null on network errors rather than inventing a version",async()=>{
    const service=new ProviderVersions(vi.fn(async()=>{throw Error("offline")}) as typeof fetch);
    expect(await service.latest("codex","v0.1.0")).toBeNull();
  });
});
