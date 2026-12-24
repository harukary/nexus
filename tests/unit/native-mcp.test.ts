import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {assertNativeMcpActivation,CLAUDE_CONNECTORS_ID,CODEX_APPS_DEFAULT_ID,planNativeMcpUpdate,readNativeMcpInventory,updateNativeMcpRoute,type NativeMcpRoots} from "../../src/context/native-mcp.js";
import {migrateLegacyMcpRegistry,syncNativeMcp,writeSharedMcpRegistry} from "../../src/context/shared-mcp.js";

let root:string,roots:NativeMcpRoots;
function write(file:string,value:string){
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value,{mode:0o600});
}
const registry=()=>migrateLegacyMcpRegistry({servers:{"stripe-work":{url:"https://stripe.example.test/mcp?token=registry-secret",bearerTokenEnv:"MCP_TOKEN",backends:["codex","claude","opencode","antigravity"],enabled:false}}});
const enable=(before:ReturnType<typeof registry>)=>{
  const next=structuredClone(before);for(const connection of Object.values(next.connections))connection.enabled=true;return next;
};
const opencode=()=>path.join(roots.homes.opencode,"opencode.jsonc");
const agy=()=>path.join(roots.antigravityHome!,".gemini/config/mcp_config.json");
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-native-inventory-"));
  roots={userRoot:path.join(root,"context","user"),homes:{codex:path.join(root,"codex"),claude:path.join(root,"claude"),opencode:path.join(root,"opencode")},antigravityHome:path.join(root,"agy"),configuredBackends:["codex","claude","opencode","antigravity"]};
  for(const folder of [...Object.values(roots.homes),roots.userRoot,roots.antigravityHome!])fs.mkdirSync(folder,{recursive:true});
});
afterEach(()=>fs.rmSync(root,{recursive:true,force:true}));

describe("minimal native MCP route inventory",()=>{
  it("only exposes allowlisted registration metadata, never auth/profile stores or raw definitions",()=>{
    const before=registry();
    write(path.join(roots.homes.codex,"config.toml"),'[mcp_servers.stripe]\nurl = "https://stripe.example.test/mcp?api_key=codex-secret"\n[mcp_servers.stripe.http_headers]\nAuthorization = "Bearer codex-secret"\n');
    write(path.join(roots.homes.claude,".claude.json"),JSON.stringify({oauthAccount:{emailAddress:"private-account@example.test",accountUuid:"private-account-id"},mcpServers:{"unusual-account@example.test":{type:"http",url:"https://stripe.example.test/mcp",headers:{Authorization:"claude-secret"}}}}));
    write(opencode(),JSON.stringify({mcp:{servers:{stripe:{type:"remote",url:"https://stripe.example.test/mcp",disabled:true,oauth:{clientSecret:"oc-secret"}}}}}));
    write(agy(),JSON.stringify({mcpServers:{stripe:{serverUrl:"https://stripe.example.test/mcp",headers:{Authorization:"agy-secret"}}}}));
    write(path.join(roots.antigravityHome!,".gemini/config/plugins/native-plugin/mcp_config.json"),JSON.stringify({mcpServers:{other:{command:"private-command",args:["private-arg"]}}}));
    write(path.join(roots.antigravityHome!,".gemini/config/plugins/nexus-interactive/.nexus-owner"),path.resolve(roots.userRoot)+"\n");
    write(path.join(roots.antigravityHome!,".gemini/config/plugins/nexus-interactive/mcp_config.json"),JSON.stringify({mcpServers:{owned:{command:"owned-command"}}}));
    // Auth-store files are not inventory inputs.
    for(const home of Object.values(roots.homes))write(path.join(home,"auth.json"),"auth-store-secret");
    const reader=vi.spyOn(fs,"readFileSync");
    const result=readNativeMcpInventory({...roots,codexApps:[{id:"app-registration-opaque",name:"Stripe",enabled:true},{id:"app-other-id",name:"private-account@example.test",enabled:true}]},before);
    const paths=reader.mock.calls.map(([file])=>String(file));
    reader.mockRestore();
    expect(paths.every(file=>!file.endsWith("/auth.json"))).toBe(true);
    expect(result.items.map(item=>[item.backend,item.source,item.label,item.enabled])).toEqual(expect.arrayContaining([
      ["codex","configuration","stripe","enabled"],["claude","configuration","Native registration","unknown"],
      ["opencode","configuration","stripe","disabled"],["antigravity","configuration","stripe","enabled"],
      ["antigravity","plugin","other","unknown"],["codex","app","Stripe","enabled"]
    ]));
    expect(result.items.every(item=>item.authentication==="unknown")).toBe(true);
    expect(result.items.some(item=>item.label==="owned")).toBe(false);
    expect(result.overlaps).toHaveLength(5);
    expect(result.overlaps.every(item=>item.kind==="possible_duplicate")).toBe(true);
    expect(Object.values(result.coverage)).toEqual(["partial","partial","partial","partial"]);
    const serialized=JSON.stringify(result);
    for(const secret of ["stripe.example.test","registry-secret","codex-secret","private-account","private-account-id","claude-secret","oc-secret","agy-secret","private-command","private-arg","auth-store-secret","app-registration-opaque","MCP_TOKEN"])expect(serialized).not.toContain(secret);
  });

  it("excludes managed entries even when they have drifted, and refuses native-name collisions",()=>{
    const before=registry(),active=enable(before);
    writeSharedMcpRegistry(roots.userRoot,active);
    syncNativeMcp(roots.userRoot,roots.homes);
    expect(readNativeMcpInventory(roots,active).items).toEqual([]);
    const file=path.join(roots.homes.codex,"config.toml");
    fs.writeFileSync(file,fs.readFileSync(file,"utf8").replace("stripe.example.test","drifted.example.test"));
    expect(readNativeMcpInventory(roots,active).items).toEqual([]);
    const disabled=registry();
    // Simulate an unmanaged same-name entry on a separate backend.
    write(agy(),JSON.stringify({mcpServers:{"stripe-work":{serverUrl:"https://different.example.test/mcp",disabled:true}}}));
    const view=readNativeMcpInventory(roots,disabled);
    expect(view.overlaps).toEqual(expect.arrayContaining([expect.objectContaining({backend:"antigravity",kind:"name_conflict"})]));
    expect(()=>assertNativeMcpActivation(roots,disabled,enable(disabled),{coexistenceRevision:view.revision})).toThrow("native_mcp_name_conflict");
  });

  it("requires an exact reviewed snapshot for newly enabled routes, and never changes native configuration",()=>{
    const before=registry(),next=enable(before);
    const file=opencode();
    const original=JSON.stringify({mcp:{servers:{stripe:{type:"remote",url:"https://stripe.example.test/mcp",disabled:false}}}});
    write(file,original);
    const initial=readNativeMcpInventory(roots,before);
    expect(()=>assertNativeMcpActivation(roots,before,next)).toThrow("native_mcp_overlap_confirmation_required");
    expect(()=>assertNativeMcpActivation(roots,before,next,{coexistenceRevision:initial.revision})).not.toThrow();
    expect(fs.readFileSync(file,"utf8")).toBe(original);
    write(agy(),JSON.stringify({mcpServers:{stripe:{serverUrl:"https://stripe.example.test/mcp"}}}));
    expect(()=>assertNativeMcpActivation(roots,before,next,{coexistenceRevision:initial.revision})).toThrow("native_mcp_overlap_confirmation_required");
    // Re-disabling remains possible without consent.
    expect(()=>assertNativeMcpActivation(roots,next,before)).not.toThrow();
    // Backend gate activation follows the same guard.
    const gate=structuredClone(next);gate.backendMcpEnabled.opencode=false;gate.backendMcpEnabled.antigravity=false;
    expect(()=>assertNativeMcpActivation(roots,gate,next)).toThrow("native_mcp_overlap_confirmation_required");
  });

  it("changes only a supported native disabled flag; refuses stale, unmanaged ambiguity and manual-only controls",()=>{
    const active=enable(registry());
    const contents={model:"unchanged",mcp:{servers:{stripe:{type:"remote",url:"https://stripe.example.test/mcp",headers:{Authorization:"keep-secret"},disabled:false},other:{type:"local",command:["node","keep"]}}}};
    write(opencode(),JSON.stringify(contents,null,2));
    write(path.join(roots.homes.codex,"config.toml"),'[mcp_servers.stripe]\nurl = "https://stripe.example.test/mcp"\n');
    let view=readNativeMcpInventory(roots,active);
    const row=view.items.find(item=>item.backend==="opencode"&&item.label==="stripe")!;
    const codex=view.items.find(item=>item.backend==="codex")!;
    expect(()=>updateNativeMcpRoute(roots,active,{id:codex.id,expectedRevision:view.revision,enabled:false})).toThrow("native_mcp_control_unsupported");
    expect(()=>updateNativeMcpRoute(roots,active,{id:row.id,expectedRevision:"0".repeat(64),enabled:false})).toThrow("native_mcp_revision_conflict");
    expect(updateNativeMcpRoute(roots,active,{id:row.id,expectedRevision:view.revision,enabled:false})).toEqual({backend:"opencode",changed:true});
    const expected=structuredClone(contents);expected.mcp.servers.stripe.disabled=true;
    expect(JSON.parse(fs.readFileSync(opencode(),"utf8"))).toEqual(expected);
    view=readNativeMcpInventory(roots,active);
    expect(view.items.find(item=>item.id===row.id)?.enabled).toBe("disabled");
    expect(()=>updateNativeMcpRoute(roots,active,{id:row.id,expectedRevision:view.revision,enabled:true})).toThrow("native_mcp_overlap_confirmation_required");
    updateNativeMcpRoute(roots,active,{id:row.id,expectedRevision:view.revision,enabled:true,coexistenceRevision:view.revision});
    expect(JSON.parse(fs.readFileSync(opencode(),"utf8"))).toEqual(contents);
  });

  it("detects differently labeled service routes only within the same backend",()=>{
    const before=migrateLegacyMcpRegistry({servers:{"mailbox-work":{command:"private-local-server",backends:["antigravity"],enabled:false}}});
    write(agy(),JSON.stringify({mcpServers:{"mailbox-native-personal":{serverUrl:"https://example.test/mcp"}}}));
    write(path.join(roots.homes.codex,"config.toml"),'[mcp_servers.mailbox-native-personal]\nurl = "https://example.test/mcp"\n');
    const result=readNativeMcpInventory(roots,before);
    expect(result.overlaps).toEqual([expect.objectContaining({backend:"antigravity",kind:"possible_duplicate"})]);
  });

  it("retains a previously observed app as unknown on a failed refresh",()=>{
    const before=registry(),next=enable(before);
    const observed={...roots,codexApps:[{id:"stripe-app",name:"Stripe",enabled:false}]};
    expect(()=>assertNativeMcpActivation(observed,before,next)).not.toThrow();
    const stale={...observed,codexAppsStale:true};
    const view=readNativeMcpInventory(stale,before);
    expect(view.items[0]?.enabled).toBe("unknown");
    expect(()=>assertNativeMcpActivation(stale,before,next)).toThrow("native_mcp_overlap_confirmation_required");
  });

  it("plans safe Codex config.toml toggles for configuration and app entries and honors explicit app overrides",()=>{
    const before=registry(),active=enable(before);
    write(path.join(roots.homes.codex,"config.toml"),[
      "[mcp_servers.stripe]",
      'url = "https://stripe.example.test/mcp"',
      "",
      '[mcp_servers."bad.name"]',
      'url = "https://other.example.test/mcp"',
      "",
      "[apps.asdk_app_safe123]",
      "enabled = false",
    ].join("\n"));
    const codexRoots:NativeMcpRoots={
      ...roots,
      codexConfigEditable:true,
      codexAppsStale:true,
      codexApps:[
        {id:"asdk_app_safe123",name:"Stripe",enabled:true},
        {id:"bad.app.id",name:"Unsafe App",enabled:true},
      ],
    };
    const view=readNativeMcpInventory(codexRoots,active);
    const serialized=JSON.stringify(view);
    expect(serialized).not.toContain("asdk_app_safe123");
    expect(serialized).not.toContain("bad.app.id");

    const cfgRow=view.items.find(item=>item.backend==="codex"&&item.source==="configuration"&&item.label==="stripe")!;
    const badCfgRow=view.items.find(item=>item.backend==="codex"&&item.source==="configuration"&&item.label==="bad.name")!;
    const appRow=view.items.find(item=>item.backend==="codex"&&item.source==="app"&&item.label==="Stripe")!;
    const badAppRow=view.items.find(item=>item.backend==="codex"&&item.source==="app"&&item.label==="Unsafe App")!;

    expect(cfgRow.control).toBe("configuration");
    expect(badCfgRow.control).toBe("manual");
    expect(appRow.control).toBe("configuration");
    // Explicit [apps.asdk_app_safe123].enabled = false overrides stale/enabled app snapshot.
    expect(appRow.enabled).toBe("disabled");
    expect(badAppRow.control).toBe("manual");

    expect(planNativeMcpUpdate(codexRoots,active,{id:cfgRow.id,expectedRevision:view.revision,enabled:false})).toEqual({
      kind:"codex_config",backend:"codex",source:"configuration",section:"mcp_servers",entryKey:"stripe",keyPath:"mcp_servers.stripe.enabled",
    });
    expect(()=>planNativeMcpUpdate(codexRoots,active,{id:appRow.id,expectedRevision:view.revision,enabled:true})).toThrow("native_mcp_overlap_confirmation_required");
    expect(planNativeMcpUpdate(codexRoots,active,{id:appRow.id,expectedRevision:view.revision,enabled:true,coexistenceRevision:view.revision})).toEqual({
      kind:"codex_config",backend:"codex",source:"app",section:"apps",entryKey:"asdk_app_safe123",keyPath:"apps.asdk_app_safe123.enabled",
    });
    expect(()=>updateNativeMcpRoute(codexRoots,active,{id:cfgRow.id,expectedRevision:view.revision,enabled:false})).toThrow("native_mcp_control_unsupported");
  });

  it("applies Codex apps._default.enabled and features.apps=false policy precedence",()=>{
    const before=registry();
    write(path.join(roots.homes.codex,"config.toml"),[
      "[apps._default]",
      "enabled = false",
      "",
      "[apps.asdk_app_keep]",
      "enabled = true",
    ].join("\n"));
    const allowlistRoots:NativeMcpRoots={
      ...roots,
      codexConfigEditable:true,
      codexAppsStale:true,
      codexApps:[
        {id:"asdk_app_keep",name:"Keep App",enabled:false},
        {id:"asdk_app_unlisted",name:"Unlisted App",enabled:true},
      ],
    };
    const view=readNativeMcpInventory(allowlistRoots,before);
    expect(view.codexAppsPolicy).toEqual({
      featuresEnabled:true,
      defaultEnabled:false,
      defaultControl:"configuration",
      defaultRouteId:CODEX_APPS_DEFAULT_ID,
    });
    expect(view.items.find(item=>item.label==="Keep App")?.enabled).toBe("enabled");
    expect(view.items.find(item=>item.label==="Unlisted App")?.enabled).toBe("disabled");
    expect(planNativeMcpUpdate(allowlistRoots,before,{id:CODEX_APPS_DEFAULT_ID,expectedRevision:view.revision,enabled:true})).toEqual({
      kind:"codex_config",backend:"codex",source:"app",section:"apps",entryKey:"_default",keyPath:"apps._default.enabled",
    });
    expect(planNativeMcpUpdate(allowlistRoots,before,{id:CODEX_APPS_DEFAULT_ID,expectedRevision:view.revision,enabled:false})).toEqual({
      kind:"noop",backend:"codex",source:"app",
    });

    // Global features.apps = false forces all apps disabled and locks controls.
    write(path.join(roots.homes.codex,"config.toml"),[
      "[features]",
      "apps = false",
      "",
      "[apps.asdk_app_keep]",
      "enabled = true",
    ].join("\n"));
    const disabledView=readNativeMcpInventory(allowlistRoots,before);
    expect(disabledView.codexAppsPolicy?.featuresEnabled).toBe(false);
    expect(disabledView.codexAppsPolicy?.defaultControl).toBe("manual");
    expect(disabledView.items.find(item=>item.label==="Keep App")?.enabled).toBe("disabled");
    expect(disabledView.items.find(item=>item.label==="Keep App")?.control).toBe("manual");
    expect(()=>planNativeMcpUpdate(allowlistRoots,before,{id:CODEX_APPS_DEFAULT_ID,expectedRevision:disabledView.revision,enabled:true})).toThrow("native_mcp_control_unsupported");
  });

  it("toggles Claude disableClaudeAiConnectors cleanly while preserving unrelated settings",()=>{
    const before=registry();
    const settingsPath=path.join(roots.homes.claude,"settings.json");
    // Missing settings.json defaults to enabled and can be disabled cleanly.
    let view=readNativeMcpInventory(roots,before);
    expect(view.claudeConnectorsPolicy).toEqual({connectorsEnabled:true,control:"configuration",routeId:CLAUDE_CONNECTORS_ID});
    expect(updateNativeMcpRoute(roots,before,{id:CLAUDE_CONNECTORS_ID,expectedRevision:view.revision,enabled:false})).toEqual({backend:"claude",changed:true});
    expect(JSON.parse(fs.readFileSync(settingsPath,"utf8"))).toEqual({disableClaudeAiConnectors:true});

    // Preserves unrelated keys when re-enabling.
    write(settingsPath,JSON.stringify({autoCompactWindow:120000,disableClaudeAiConnectors:true},null,2));
    view=readNativeMcpInventory(roots,before);
    expect(view.claudeConnectorsPolicy?.connectorsEnabled).toBe(false);
    expect(updateNativeMcpRoute(roots,before,{id:CLAUDE_CONNECTORS_ID,expectedRevision:view.revision,enabled:true})).toEqual({backend:"claude",changed:true});
    expect(JSON.parse(fs.readFileSync(settingsPath,"utf8"))).toEqual({autoCompactWindow:120000,disableClaudeAiConnectors:false});

    // Corrupt settings.json degrades safely to manual.
    write(settingsPath,"{bad json");
    view=readNativeMcpInventory(roots,before);
    expect(view.claudeConnectorsPolicy?.control).toBe("manual");
    expect(()=>updateNativeMcpRoute(roots,before,{id:CLAUDE_CONNECTORS_ID,expectedRevision:view.revision,enabled:false})).toThrow("native_mcp_control_unsupported");
  });

  it("never follows config symlinks or claims complete coverage",()=>{
    const outside=path.join(root,"unrelated-auth.json");
    write(outside,JSON.stringify({mcpServers:{private:{url:"https://private.example.test"}}}));
    const file=agy();fs.mkdirSync(path.dirname(file),{recursive:true});fs.symlinkSync(outside,file);
    const view=readNativeMcpInventory(roots,registry());
    expect(view.coverage.antigravity).toBe("unavailable");
    expect(view.items).toEqual([]);
    expect(JSON.stringify(view)).not.toContain("private");
  });
});
