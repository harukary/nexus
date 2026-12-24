import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseToml } from "smol-toml";
import { parse as parseJsonc } from "jsonc-parser";
import { ensureMcpGatewayConfig, mcpGatewayConfigPath } from "../../src/context/mcp-gateway-config.js";
import { migrateLegacyMcpRegistry, setMcpBindingEnabled, checkNativeMcp, listSharedMcp, newMcpConnectionId, projectSharedMcp, readSharedMcpRegistry, shareMcpWithAllBackends, sharedMcpRegistryPath, sharedMcpRevision, syncNativeMcp, writeSharedMcpRegistry, type McpHomes } from "../../src/context/shared-mcp.js";

function writeLegacy(userRoot:string,value:unknown,expectedRevision?:string) {
  writeSharedMcpRegistry(userRoot,migrateLegacyMcpRegistry(value),expectedRevision);
}
let root: string;
let userRoot: string;
let homes: McpHomes;
const nativeToml = '# retained native comment\nmodel = "gpt-example"\n[mcp_servers.native]\ncommand = "node"\nargs = ["native.js"]\n';
const nativeClaude = { account: { unrelated: "state" }, mcpServers: { native: { type: "stdio", command: "node" } } };
const nativeOpenCode = '{\n  // retained native comment\n  "model": "example/model",\n  "mcp": { "timeout": {"startup": 1000}, "servers": {"native": {"type":"local","command":["node"]}} }\n}\n';
function readNative() {
  return {
    codex: parseToml(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8")),
    claude: JSON.parse(fs.readFileSync(path.join(homes.claude, ".claude.json"), "utf8")),
    opencode: parseJsonc(fs.readFileSync(path.join(homes.opencode, "opencode.jsonc"), "utf8")),
  };
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-shared-mcp-"));
  userRoot = path.join(root, "user");
  homes = { codex: path.join(root, "codex"), claude: path.join(root, "claude"), opencode: path.join(root, "opencode") };
  for (const home of Object.values(homes)) fs.mkdirSync(home);
  fs.writeFileSync(path.join(homes.codex, "config.toml"), nativeToml);
  fs.writeFileSync(path.join(homes.claude, ".claude.json"), JSON.stringify(nativeClaude));
  fs.writeFileSync(path.join(homes.opencode, "opencode.jsonc"), nativeOpenCode);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("shared MCP publication", () => {
  it.each(["before config", "after config"])("can retry when interrupted %s replacement", (stage) => {
    const config = path.join(homes.claude, ".claude.json");
    const manifest = path.join(homes.claude, ".nexus-mcp-ownership.json");
    writeLegacy(userRoot, { servers: { example: { url: "https://example.com/mcp", backends: ["claude"] } } });
    syncNativeMcp(userRoot, homes);
    writeLegacy(userRoot, { servers: { example: { url: "https://example.com/updated", backends: ["claude"] } } });
    const rename = fs.renameSync;
    const hook = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if ((stage === "before config" && target === config) ||
          (stage === "after config" && target === manifest && JSON.parse(fs.readFileSync(manifest, "utf8")).pending)) {
        throw new Error("interrupted");
      }
      rename(source, target);
    });
    try {
      expect(() => syncNativeMcp(userRoot, homes)).toThrow("interrupted");
    } finally {
      hook.mockRestore();
    }
    const interruptedConfig = fs.readFileSync(config, "utf8");
    const externalEdit = JSON.stringify({ ...JSON.parse(interruptedConfig), account: { changed: true } });
    fs.writeFileSync(config, externalEdit);
    expect(() => syncNativeMcp(userRoot, homes)).toThrow("changed during an interrupted publication");
    expect(fs.readFileSync(config, "utf8")).toBe(externalEdit);
    fs.writeFileSync(config, interruptedConfig);
    syncNativeMcp(userRoot, homes);
    expect(readNative().claude.mcpServers).toMatchObject({
      native: nativeClaude.mcpServers.native,
      example: { url: "https://example.com/updated" },
    });
    expect(JSON.parse(fs.readFileSync(manifest, "utf8"))).not.toHaveProperty("pending");
    expect(checkNativeMcp(userRoot, homes)).toHaveLength(1);
    expect(syncNativeMcp(userRoot, homes).every(result => !result.changed)).toBe(true);
  });

  it("does nothing when there is no registry and preserves all native configuration", () => {
    expect(syncNativeMcp(userRoot, homes)).toEqual([]);
    expect(checkNativeMcp(userRoot, homes)).toEqual([]);
    expect(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8")).toBe(nativeToml);
    expect(listSharedMcp({ userRoot, homes, antigravityEnabled: false })).toEqual([]);
  });
  it("projects remote OAuth and environment credentials and local stdio consistently", () => {
    const registry = { servers: {
      remote: { url: "https://example.com/mcp" },
      token: { url: "https://token.example.com/mcp", bearerTokenEnv: "MCP_TOKEN" },
      local: { command: "node", args: ["server.js"], envVars: ["LOCAL_TOKEN"], backends: ["codex", "claude", "opencode"] as const as ["codex", "claude", "opencode"] },
      disabled: { url: "https://disabled.example.com/mcp", enabled: false },
    } };
    writeLegacy(userRoot, registry);
    expect(syncNativeMcp(userRoot, homes)).toEqual([
      { backend: "codex", count: 3, changed: true },
      { backend: "claude", count: 3, changed: true },
      { backend: "opencode", count: 3, changed: true },
    ]);
    const native = readNative();
    expect(native.codex.mcp_servers).toMatchObject({
      native: { command: "node" }, remote: { url: registry.servers.remote.url },
      token: { bearer_token_env_var: "MCP_TOKEN" },
      local: { command: "node", args: ["server.js"], env_vars: ["LOCAL_TOKEN"] },
    });
    expect(native.claude).toMatchObject({
      account: nativeClaude.account, mcpServers: {
        native: nativeClaude.mcpServers.native,
        remote: { type: "http", url: registry.servers.remote.url },
        token: { headers: { Authorization: "Bearer ${MCP_TOKEN}" } },
        local: { type: "stdio", env: { LOCAL_TOKEN: "${LOCAL_TOKEN}" } },
      },
    });
    expect(native.opencode).toMatchObject({ model: "example/model", mcp: { timeout: { startup: 1000 }, servers: {
      remote: { type: "remote", url: registry.servers.remote.url },
      token: { oauth: false, headers: { Authorization: "Bearer {env:MCP_TOKEN}" } },
      local: { type: "local", command: ["node", "server.js"], environment: { LOCAL_TOKEN: "{env:LOCAL_TOKEN}" } },
    } } });
    expect(projectSharedMcp(readSharedMcpRegistry(userRoot), "antigravity")).toEqual({
      remote: { serverUrl: registry.servers.remote.url },
      token: { serverUrl: registry.servers.token.url, headers: { Authorization: "Bearer ${MCP_TOKEN}" }, variables: [{ name: "MCP_TOKEN", title: "MCP_TOKEN" }] },
    });
    expect(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8")).toContain(nativeToml);
    expect(fs.readFileSync(path.join(homes.opencode, "opencode.jsonc"), "utf8")).toContain("// retained native comment");
    expect(checkNativeMcp(userRoot, homes)).toHaveLength(3);
    expect(syncNativeMcp(userRoot, homes).every(x => !x.changed)).toBe(true);
    const rows=listSharedMcp({userRoot,homes,antigravityEnabled:true}).filter(s=>s.serviceId==="remote");
    expect(rows).toHaveLength(4);
    for(const backend of ["codex","claude","antigravity","opencode"] as const){
      const row=rows.find(s=>s.bindings[backend]);
      expect(row?.backends[backend]).toBe(backend==="antigravity"?"pending":"configured");
      expect(Object.keys(row?.bindings??{})).toEqual([backend]);
    }
    writeLegacy(userRoot, { servers: { remote: { ...registry.servers.remote, enabled: false } } });
    expect(() => checkNativeMcp(userRoot, homes)).toThrow(/not in sync/);
    syncNativeMcp(userRoot, homes);
    const updated = readNative();
    expect(updated.codex.mcp_servers).toEqual({ native: { command: "node", args: ["native.js"] } });
    expect(updated.claude).toEqual(nativeClaude);
    expect(updated.opencode.mcp.servers).toEqual({ native: { type: "local", command: ["node"] } });
    expect(checkNativeMcp(userRoot, homes)).toHaveLength(3);
    expect(syncNativeMcp(userRoot, homes).every(x => !x.changed)).toBe(true);
  });
  it("migrates old configuration losslessly and preserves separate account identities and backend gates",()=>{
    const legacy={servers:{one:{url:"https://example.com/mcp",backends:["codex","claude"]},two:{url:"https://example.com/mcp",bearerTokenEnv:"ACCOUNT_TWO",backends:["codex","antigravity"]}}};
    const file=sharedMcpRegistryPath(userRoot);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const original=JSON.stringify(legacy);
    fs.writeFileSync(file,original,{mode:0o600});
    const initial=readSharedMcpRegistry(userRoot);
    expect(Object.keys(initial.connections)).toHaveLength(3);
    expect(readSharedMcpRegistry(userRoot)).toEqual(initial);
    expect(fs.readFileSync(file,"utf8")).toBe(original);
    syncNativeMcp(userRoot,homes);
    expect(JSON.parse(fs.readFileSync(file,"utf8"))).toMatchObject({connections:Object.fromEntries(Object.keys(initial.connections).map(id=>[id,expect.any(Object)]))});
    expect(fs.readFileSync(file+".legacy-recovery","utf8")).toBe(original);
    expect(fs.statSync(file+".legacy-recovery").mode&0o777).toBe(0o600);
    const registry=readSharedMcpRegistry(userRoot);
    const oneId=Object.keys(registry.connections).find(id=>registry.connections[id]!.serviceId==="one"&&registry.connections[id]!.bindings.codex)!;
    registry.services.example={label:"Example"};
    for(const connection of Object.values(registry.connections))connection.serviceId="example";
    registry.backendMcpEnabled.codex=false;
    writeSharedMcpRegistry(userRoot,registry,sharedMcpRevision(initial));
    expect(projectSharedMcp(registry,"codex")).toEqual({});
    expect(projectSharedMcp(registry,"claude")).toHaveProperty("one");
    expect(projectSharedMcp(registry,"antigravity")).toHaveProperty("two");
    syncNativeMcp(userRoot,homes);
    expect(readNative().codex.mcp_servers).toEqual({native:{command:"node",args:["native.js"]}});
    expect(listSharedMcp({userRoot,homes,antigravityEnabled:true}).filter(s=>s.serviceId==="example")).toHaveLength(3);
    const current=sharedMcpRevision(registry);
    registry.backendMcpEnabled.codex=true;
    registry.connections[oneId]=setMcpBindingEnabled(registry.connections[oneId]!,"codex",false);
    writeSharedMcpRegistry(userRoot,registry,current);
    syncNativeMcp(userRoot,homes);
    expect(projectSharedMcp(registry,"codex")).toEqual({two:{url:"https://example.com/mcp",bearer_token_env_var:"ACCOUNT_TWO"}});
    expect(projectSharedMcp(registry,"claude")).toHaveProperty("one");
    expect(()=>setMcpBindingEnabled(registry.connections[oneId]!,"opencode",true)).toThrow(/outside/);
    expect(syncNativeMcp(userRoot,homes).every(x=>!x.changed)).toBe(true);
  });
  it("reports shared binding conflicts before changing the registry", () => {
    const registry = migrateLegacyMcpRegistry({ servers: {
      stripe: { url: "https://example.com/mcp", bearerTokenEnv: "STRIPE_TOKEN", backends: ["codex"] },
    } });
    const [first] = Object.values(registry.connections);
    registry.connections[newMcpConnectionId()] = {
      ...first!,
      label: "Second account",
      bindings: { antigravity: { nativeName: "stripe", enabled: true } },
    };
    writeSharedMcpRegistry(userRoot, registry);
    const before = structuredClone(registry);
    expect(() => shareMcpWithAllBackends(registry)).toThrow("stripe is already registered for antigravity");
    expect(registry).toEqual(before);
  });

  it("skips Workspace aliases and wrapper names during bulk sharing", () => {
    const names = ["gmail_team", "google_drive", "googledrive-work", "google-cloud"];
    const registry = migrateLegacyMcpRegistry({ servers: Object.fromEntries(names.map(name => [name, {
      url: "https://example.com/mcp", bearerTokenEnv: "MCP_TOKEN", backends: ["codex"],
    }])) });
    registry.services.wrapper = { label: "Wrapper" };
    Object.values(registry.connections).find(row => row.serviceId === "gmail_team")!.serviceId = "wrapper";
    const shared = shareMcpWithAllBackends(registry);
    expect(shared.map(id => registry.connections[id]!.serviceId)).toEqual(["google-cloud"]);
  });

  it("defers only Antigravity relay entries until startup provisions the gateway", () => {
    const registry = migrateLegacyMcpRegistry({ servers: {
      bearer: { url: "https://example.com/remote", bearerTokenEnv: "MCP_TOKEN", backends: ["codex", "antigravity"] },
      local: { command: "/bin/echo", backends: ["antigravity"] },
    } });
    const file = mcpGatewayConfigPath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacyGateway = JSON.stringify({ version: 1, port: 18999, token: "test-token".repeat(4) });
    fs.writeFileSync(file, legacyGateway);

    expect(projectSharedMcp(registry, "antigravity", root)).toEqual({ local: { command: "/bin/echo", args: [] } });
    const rows = listSharedMcp({ userRoot, homes, registry, antigravityEnabled: true, nexusHome: root });
    expect(rows.find(row => row.serviceId === "bearer")?.backends).toMatchObject({ antigravity: "unavailable", codex: "pending" });
    expect(rows.find(row => row.serviceId === "local")?.backends.antigravity).toBe("pending");
    expect(fs.readFileSync(file, "utf8")).toBe(legacyGateway);

    ensureMcpGatewayConfig(root, 18999);
    expect(projectSharedMcp(registry, "antigravity", root)).toHaveProperty("bearer.serverUrl", expect.stringMatching(/^http:\/\/127\.0\.0\.1:18999\/mcp\/up\//));
  });

  it("rejects native name conflicts before writing any backend", () => {
    writeLegacy(userRoot, { servers: { native: { url: "https://example.com", backends: ["claude"] }, other: { url: "https://example.com" } } });
    expect(() => syncNativeMcp(userRoot, homes)).toThrow(/claude MCP name conflicts/);
    expect(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8")).toBe(nativeToml);
  });
  it("refuses to overwrite an externally changed owned entry", () => {
    writeLegacy(userRoot, { servers: { remote: { url: "https://example.com/mcp" } } });
    syncNativeMcp(userRoot, homes);
    const filename = path.join(homes.claude, ".claude.json");
    const value = JSON.parse(fs.readFileSync(filename, "utf8"));
    value.mcpServers.remote.url = "https://other.example.com/mcp";
    fs.writeFileSync(filename, JSON.stringify(value));
    expect(() => syncNativeMcp(userRoot, homes)).toThrow(/changed outside Nexus/);
    const registry=readSharedMcpRegistry(userRoot);
    const revision=sharedMcpRevision(registry);
    registry.backendMcpEnabled.claude=false;
    writeSharedMcpRegistry(userRoot,registry,revision);
    expect(listSharedMcp({userRoot,homes,antigravityEnabled:true}).find(row=>row.bindings.claude)?.backends.claude).toBe("conflict");
  });
  it("rejects stale writers and a held source lock without losing an entry",()=>{
    const initial={servers:{one:{url:"https://example.com/one"}}};
    writeLegacy(userRoot,initial);
    const revision=sharedMcpRevision(readSharedMcpRegistry(userRoot));
    const next={servers:{...initial.servers,two:{url:"https://example.com/two"}}};
    writeLegacy(userRoot,next,revision);
    const current=sharedMcpRevision(readSharedMcpRegistry(userRoot));
    expect(()=>writeLegacy(userRoot,initial,revision)).toThrow(expect.objectContaining({code:"shared_context_revision_conflict",currentRevision:current}));
    const lock=sharedMcpRegistryPath(userRoot)+".lock";
    expect(fs.existsSync(lock)).toBe(false);
    fs.writeFileSync(lock,"fixture\n",{flag:"wx",mode:0o600});
    expect(()=>writeLegacy(userRoot,initial,current)).toThrow(expect.objectContaining({code:"shared_mcp_registry_busy"}));
    expect(readSharedMcpRegistry(userRoot)).toEqual(migrateLegacyMcpRegistry(next));
    expect(fs.readFileSync(lock,"utf8")).toBe("fixture\n");
    fs.unlinkSync(lock);
    writeLegacy(userRoot,initial,current);
    expect(readSharedMcpRegistry(userRoot)).toEqual(migrateLegacyMcpRegistry(initial));
    expect(fs.existsSync(lock)).toBe(false);
  });
  it("rejects credentials in URL userinfo, plaintext auth fields, and unsafe registry names", () => {
    expect(() => writeLegacy(userRoot, { servers: { remote: { url: "https://user:password@example.com/mcp" } } })).toThrow(/Invalid legacy shared MCP/);
    expect(() => writeLegacy(userRoot, { servers: { remote: { url: "https://example.com", bearerToken: "value" } } } as never)).toThrow(/Invalid legacy shared MCP/);
    expect(() => writeLegacy(userRoot, { servers: { "bad.name": { url: "https://example.com" } } })).toThrow(/Invalid legacy shared MCP/);
  });
});
