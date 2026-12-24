import {describe,it,expect} from "vitest";
import type {ProviderManagementState} from "@nexus/client/types";
import {loginAction,providerLabel,workspaceSummary,isRelayCallback} from "../src/utils/integrationStatus";

const en=(_:string,text:string)=>text;
const provider:ProviderManagementState={
  backend:"codex",configured:true,installation:"installed",version:"1",latestVersion:null,
  runtime:"idle",auth:"authenticated",account:null,loginSupported:true,updateSupported:true,busy:false
};
describe("provider and external service status",()=>{
  it("prioritizes required provider login over connector settings",()=>{
    expect(loginAction(undefined)).toBe("unknown");
    expect(loginAction(provider)).toBe("service");
    expect(loginAction({...provider,auth:"required"})).toBe("login");
    expect(loginAction({...provider,auth:"required",loginSupported:false})).toBe("manage");
    expect(loginAction({...provider,updateState:"restart_required"})).toBe("manage");
    expect(loginAction({...provider,installation:"missing"})).toBe("manage");
    expect(providerLabel({...provider,auth:"credential_available"},en)).toContain("unverified");
  });
  it("distinguishes missing observations, disabled Apps and detected plugins",()=>{
    const base={backend:"codex",statusScope:"native_cli",servers:[]} as const;
    const row={...base,servers:[]};
    expect(workspaceSummary(undefined,en)).toBe("Integrations unconfirmed");
    expect(workspaceSummary({...row,appsEnabled:false},en)).toBe("Codex Apps disabled");
    expect(workspaceSummary({...row,workspace:[]},en)).toBe("No Google integrations detected");
    expect(workspaceSummary({...row,backend:"antigravity",workspace:[{service:"gmail",state:"enabled"}]},en)).toBe("Enabled plugins · Gmail");
  });
  it("accepts only local callback URLs containing a code",()=>{
    for(const host of ["127.0.0.1","localhost","[::1]"])
      expect(isRelayCallback("http://"+host+":4567/callback?code=test&state=abc")).toBe(true);
    for(const url of ["https://example.com","http://localhost:80/?code=a","http://localhost.evil:444/?code=a","http://localhost:123/?state=a","http://localhost:123/?code=a\nextra","http://u@localhost:123/?code=a"])
      expect(isRelayCallback(url)).toBe(false);
  });
});
