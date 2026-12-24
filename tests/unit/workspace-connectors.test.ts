import {describe, expect, it, vi, afterEach} from "vitest";
import {workspaceInventory, claudeInventory} from "../../src/context/workspace-connectors.js";
import {workspaceRoutes} from "../../apps/packages/client/src/mcpRoutes.js";

describe("Workspace observations",()=>{
  it("keeps configuration separate from access and drops other app fields",()=>{
    expect(workspaceInventory("codex",[
      {name:"Gmail",isEnabled:false,isAccessible:true},
      {name:"Google Drive",isEnabled:true,isAccessible:false},
      {name:"Google Calendar",isEnabled:true,isAccessible:true,installUrl:"untrusted"},
      {name:"Gmail backup",isEnabled:true},
    ])).toEqual([{service:"gmail",state:"disabled"},{service:"google-drive",state:"inaccessible"},{service:"google-calendar",state:"available"}]);
  });
  it("accepts only named Claude connectors and preserves ambiguous observations",()=>{
    expect(claudeInventory(["gmail: ✓ Connected","claude.ai Gmail: https://example.org - ✓ Connected","claude.ai Gmail: Needs authentication","claude.ai Google Calendar: disconnected"]))
      .toEqual([{service:"gmail",state:"connected"},{service:"gmail",state:"sign_in"},{service:"google-calendar",state:"unknown"}]);
  });
  it("does not infer authentication from a plugin, failed probe or old Host",()=>{
    const rows=workspaceRoutes("gmail",["antigravity","codex","claude","opencode"],[
      {backend:"antigravity",servers:[],statusScope:"plugin_registration",workspace:workspaceInventory("antigravity",[{name:"gmail",enabled:true}])},
      {backend:"claude",servers:[],statusScope:"native_cli",workspace:[]}
    ]);
    expect(rows.map(row=>row.status)).toEqual(["Plugin enabled","Unknown","Not detected","Use shared MCP"]);
    expect(rows[3]?.url).toBeNull();
  });
});

it("warns only for selected backends with a matching active route",async()=>{
  const {workspaceOverlap}=await import("../../apps/packages/client/src/mcpRoutes.js");
  expect(workspaceOverlap({preset:"gmail",backends:["claude","codex"]},[
    {backend:"claude",servers:[],statusScope:"native_cli",workspace:[{service:"gmail",state:"connected"}]},
    {backend:"codex",servers:[],statusScope:"native_cli",workspace:[{service:"gmail",state:"disabled"}]},
  ])).toEqual(["claude"]);
});

import {discoverWorkspaceApps} from "../../src/context/workspace-connectors.js";
import {serviceDirectory} from "../../apps/packages/client/src/mcpRoutes.js";
import {NativeMcpLoginService} from "../../src/context/native-mcp-login.js";

it("stops at all three services even when the catalogue continues",async()=>{
  let reads=0;
  const apps=await discoverWorkspaceApps(async()=>{
    reads++;
    return {data:["Gmail","Google Drive","Google Calendar"].map(name=>({name,isAccessible:true,isEnabled:true})),nextCursor:"more"};
  });
  expect(reads).toBe(1);
  expect(apps.map(a=>a.state)).toEqual(["available","available","available"]);
});
it("keeps earlier results and distinguishes partial from absent",async()=>{
  const apps=await discoverWorkspaceApps(async cursor=>{
    if(cursor)throw Error("timeout");
    return {data:[{name:"Gmail",isEnabled:false}],nextCursor:"more"};
  });
  expect(apps.map(a=>a.state)).toEqual(["disabled","unknown","unknown"]);
  expect(apps.map(a=>a.reason)).toEqual([undefined,"catalog_timeout","catalog_timeout"]);
});
it("offers setup only after explicit evidence",()=>{
  const rows=workspaceRoutes("gmail",["codex","antigravity"],[
    {backend:"codex",appsEnabled:false,servers:[],statusScope:"native_cli"},
    {backend:"antigravity",workspace:[],servers:[],statusScope:"plugin_registration"}
  ]);
  expect(rows.map(row=>row.setup)).toEqual(["codex","antigravity"]);
  expect(workspaceRoutes("gmail",["codex","antigravity"],undefined).every(r=>!r.setup)).toBe(true);
});
it("groups account labels without modifying their identities",()=>{
  const rows=["gmail-work","gmail_personal","gmail","other"].map(serviceId=>({serviceId,serviceLabel:serviceId}));
  const directory=serviceDirectory(rows);
  expect(directory[0]?.connections).toEqual(rows.slice(0,3));
  expect(directory.length).toBe(4);
  expect(rows[0]?.serviceId).toBe("gmail-work");
});
it("requires setup readback and rejects repeated activation",async()=>{
  let enabled=false;
  const service=new NativeMcpLoginService({repoRoot:".",userRoot:".",nexusHome:".",
    readAppsEnabled:async()=>enabled,enableApps:async()=>{enabled=true;}});
  await service.setupWorkspace("codex");
  expect(enabled).toBe(true);
  await expect(service.setupWorkspace("codex")).rejects.toThrow("refresh_required");
});

import {appsPollInterval,codexOverlap,managedMcpState,managedMcpStateLabel,managedMcpNeedsAttention,connectionHasOverlap} from "../../apps/packages/client/src/mcpRoutes.js";
import type {McpConnectionView,McpOAuthStatusView,NativeMcpBackendStatus,NativeMcpInventoryView} from "../../apps/packages/client/src/types.js";

describe("MCP presentation",()=>{
  const connection:McpConnectionView={id:"test",label:"Work",serviceId:"gmail-work",serviceLabel:"Mail",enabled:true,auth:"native",
    bindings:{codex:{nativeName:"work",enabled:true},claude:{nativeName:"work",enabled:true}},
    backends:{codex:"configured",claude:"configured",opencode:"disabled",antigravity:"disabled"}};
  const enabled={codex:true,claude:true,opencode:true,antigravity:true};
  const native:NativeMcpBackendStatus[]=[{backend:"codex",statusScope:"native_cli",servers:[{id:"test",name:"work",status:"connected"}]}];
  const oauth:McpOAuthStatusView[]=[{connectionId:"test",state:"signed_in",pending:false,expiresAt:null,hasClientId:true,hasClientSecretEnv:false,hasScopes:true}];
  it("prioritizes all three levels of enablement over cached observations",()=>{
    expect(managedMcpState({...connection,enabled:false},"codex",enabled,native,oauth)).toBe("off");
    expect(managedMcpState({...connection,bindings:{codex:{nativeName:"work",enabled:false}}},"codex",enabled,native,oauth)).toBe("off");
    expect(managedMcpState(connection,"codex",{...enabled,codex:false},native,oauth)).toBe("off");
    expect(managedMcpState(connection,"opencode",enabled,native,oauth)).toBe("off");
  });
  it("does not mask configuration errors or pending publication with authentication",()=>{
    for(const status of ["pending","unavailable","conflict","disabled"] as const){
      expect(managedMcpState({...connection,backends:{...connection.backends,codex:status}},"codex",enabled,native,oauth)).toBe(status);
    }
  });
  it("distinguishes host sign-in, native connection, known configuration and missing observations",()=>{
    expect(managedMcpState(connection,"codex",enabled,native,oauth)).toBe("connected");
    expect(managedMcpState(connection,"claude",enabled,native,oauth)).toBe("unknown");
    expect(managedMcpState(connection,"codex",enabled,undefined,oauth)).toBe("unknown");
    expect(managedMcpState({...connection,auth:"oauth"},"codex",enabled,native,oauth)).toBe("signed_in");
    expect(managedMcpState({...connection,auth:"oauth"},"codex",enabled,native,undefined)).toBe("unknown");
    expect(managedMcpState({...connection,auth:"bearer"},"codex",enabled,native,oauth)).toBe("configured");
    expect(managedMcpState({...connection,auth:"local"},"codex",enabled,native,oauth)).toBe("configured");
    expect(managedMcpState(connection,"codex",enabled,[{...native[0]!,servers:[{id:"test",name:"work",status:"not_reported"}]}],oauth)).toBe("unknown");
    expect(managedMcpStateLabel("signed_in")).not.toBe(managedMcpStateLabel("connected"));
    expect(managedMcpStateLabel("pending")).not.toBe(managedMcpStateLabel("unknown"));
    expect(managedMcpNeedsAttention("needs_sign_in")).toBe(true);
    expect(managedMcpNeedsAttention("unknown")).toBe(false);
    expect(managedMcpNeedsAttention("off")).toBe(false);
  });
  it("warns about actionable overlaps without inferring account equality",()=>{
    const overlap:NativeMcpInventoryView["overlaps"][number]={connectionId:"test",backend:"claude",nativeId:"native",kind:"possible_duplicate",managedEnabled:true,nativeEnabled:"unknown"};
    const inventory:NativeMcpInventoryView={revision:"1",coverage:{codex:"partial",claude:"partial",opencode:"not_configured",antigravity:"not_configured"},items:[],overlaps:[overlap]};
    expect(connectionHasOverlap(connection,inventory)).toBe(true);
    expect(connectionHasOverlap(connection,{...inventory,overlaps:[{...overlap,nativeEnabled:"disabled"}]})).toBe(false);
    expect(connectionHasOverlap(connection,{...inventory,overlaps:[{...overlap,managedEnabled:false}]})).toBe(false);
    expect(connectionHasOverlap(connection,{...inventory,overlaps:[{...overlap,managedEnabled:false,kind:"name_conflict"}]})).toBe(true);
  });
});

describe("Codex Apps deferred activation",()=>{
  afterEach(()=>{vi.useRealTimers();});
  function fixture(){
    vi.useFakeTimers();
    const state={busy:true,enabled:false};
    const write=vi.fn(async()=>{state.enabled=true;});
    const service=new NativeMcpLoginService({repoRoot:".",userRoot:".",nexusHome:".",
      readAppsEnabled:async()=>state.enabled,appsBusy:()=>state.busy,enableApps:write});
    return {service,state,write};
  }
  it("coalesces requests, waits for idle and writes once",async()=>{
    const {service,state,write}=fixture();
    for(let i=0;i<2;i++)expect(await service.setupWorkspace("codex",true)).toEqual({verified:false,queued:true});
    await vi.advanceTimersByTimeAsync(9000);
    expect(write).not.toHaveBeenCalled();
    state.busy=false;
    await vi.advanceTimersByTimeAsync(9000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(state.enabled).toBe(true);
  });
  it.each(["cancel","close","expire","external"] as const)("does not write after %s",async reason=>{
    const {service,state,write}=fixture();
    await service.setupWorkspace("codex",true);
    if(reason==="cancel")service.cancelAppsSetup();
    if(reason==="close")await service.close();
    if(reason==="expire")await vi.advanceTimersByTimeAsync(1800000);
    if(reason==="external")state.enabled=true;
    state.busy=false;
    await vi.advanceTimersByTimeAsync(6000);
    expect(write).not.toHaveBeenCalled();
  });
  it("warns only about enabled Codex paths, without changing other bindings",()=>{
    const row:NativeMcpBackendStatus={backend:"codex",statusScope:"native_cli",servers:[],appsEnabled:true,workspace:[{service:"gmail",state:"available"}]};
    const connection:McpConnectionView={id:"test",label:"Work",serviceId:"gmail-work",serviceLabel:"Mail",enabled:true,auth:"native",
      bindings:{codex:{nativeName:"work",enabled:true},claude:{nativeName:"work",enabled:true}},
      backends:{codex:"configured",claude:"configured",opencode:"disabled",antigravity:"disabled"}};
    expect(codexOverlap(row,connection)).toBe(true);
    expect(codexOverlap({...row,appsEnabled:false},connection)).toBe(false);
    expect(codexOverlap(row,{...connection,bindings:{claude:connection.bindings.claude!}})).toBe(false);
    expect(connection.bindings.claude?.enabled).toBe(true);
    expect(appsPollInterval([{...row,appsSetup:"waiting"}])).toBe(10000);
    expect(appsPollInterval([{...row,appsSetup:"failed"}])).toBe(false);
  });
});
