import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nexusConfigSchema } from "../../src/config/product-config.js";
import { migrateLegacyMcpRegistry, readSharedMcpRegistry, writeSharedMcpRegistry, sharedMcpRevision } from "../../src/context/shared-mcp.js";
import { checkAntigravityContext, readPublishedAntigravityAcpMcp } from "../../src/context/antigravity-context.js";
import { ensureMcpGatewayConfig, mcpGatewayBackendToken, mcpGatewayUpstreamUrl } from "../../src/context/mcp-gateway-config.js";
import { prepareContextComposition } from "../../src/context/context-composer.js";
import { SharedContextSync } from "../../src/context/shared-context-sync.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function write(file: string, content: string, mode?: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? {} : { mode });
}
function skill(root: string, name: string) {
  write(path.join(root, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Test customization\n---\nInstructions\n`);
}
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-context-"));
  roots.push(root);
  const common = path.join(root, "common");
  const runtime = path.join(root, "runtime");
  const user = path.join(runtime, "user");
  const home = path.join(root, "home");
  const codex = path.join(root, "codex");
  const plugin = path.join(home, ".gemini", "config", "plugins", "nexus-interactive");
  const otherPlugin = path.join(path.dirname(plugin), "unmanaged", "plugin.json");
  const configPath = path.join(runtime, "config.jsonc");
  const mcp = path.join(user, "config", "antigravity", "mcp_config.json");
  fs.mkdirSync(home);
  write(path.join(common, "AGENTS.md"), "Shared instructions");
  write(path.join(common, "prompts", "workflow.md"), "Harness prompt");
  write(path.join(user, "USER.md"), "User instructions");
  skill(common, "browser");
  skill(common, "pro-workflow");
  skill(user, "my-interactive");
  skill(user, "unselected");
  write(path.join(common, "skills", "browser", "scripts", "run.sh"), "#!/bin/sh\n", 0o755);
  write(otherPlugin, "unmanaged");
  const config = (enabled = true, overrides: Record<string, boolean> = {}) => {
    const value = nexusConfigSchema.parse({ backends: { antigravity: { enabled, permissions:{approvalPolicy:"on-request",terminalSandbox:true} } }, skills: { overrides } });
    write(configPath, JSON.stringify(value));
    return value;
  };
  const sync = new SharedContextSync({ commonContextRoot: common, nexusContextHome: runtime,
    codexHome: codex, antigravityHome: home });
  const check = (value: ReturnType<typeof config>) => {
    const prepared = prepareContextComposition({ commonRoot: common, nexusContextHome: runtime, codexHome: codex, config: value });
    try { return checkAntigravityContext({ home, userRoot: user, skillsDir: prepared.skillsFor("antigravity"), agentsPath: prepared.agentsPath, promptsDir: prepared.promptsDir, config: value }); }
    finally { prepared.finalize(); }
  };
  return { root, common, runtime, user, home, plugin, otherPlugin, mcp, config, sync, check };
}

describe("Antigravity native Context publication", () => {
  it("loads managed HTTP servers after gateway setup and Antigravity Context publication", () => {
    const s = setup();
    s.config();
    const mcpConfig = { mcpServers: { native: { command: "example-server" } } };
    write(s.mcp, JSON.stringify(mcpConfig), 0o600);
    const registry = migrateLegacyMcpRegistry({ servers: {
      stripe: { url: "https://example.com/mcp", bearerTokenEnv: "STRIPE_TOKEN" },
    } });
    const [id] = Object.keys(registry.connections);
    writeSharedMcpRegistry(s.user, registry);
    expect(s.sync.sync().antigravity?.mcpServerCount).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(s.plugin, "mcp_config.json"), "utf8"))).toEqual(mcpConfig);
    const gateway = ensureMcpGatewayConfig(s.runtime, 18889);
    expect(readPublishedAntigravityAcpMcp(s.user, s.runtime, s.home)).toEqual([]);
    s.sync.sync();
    expect(readPublishedAntigravityAcpMcp(s.user, s.runtime, s.home)).toEqual([{
      type: "http",
      name: "stripe",
      url: mcpGatewayUpstreamUrl(gateway.port, id!),
      headers: [{ name: "Authorization", value: `Bearer ${mcpGatewayBackendToken(gateway, "antigravity")}` }],
    }]);
    expect(readPublishedAntigravityAcpMcp(path.join(s.root, "other"), s.runtime, s.home)).toEqual([]);
  });

  it("publishes all enabled Skills and explicit native MCP definitions, preserves ownership and detects drift", () => {
    const s = setup();
    const config = s.config();
    const mcpConfig = { mcpServers: { example: { command: "example-server", args: ["--interactive"] } } };
    write(s.mcp, JSON.stringify(mcpConfig), 0o600);
    const first = s.sync.sync();
    expect(fs.existsSync(path.join(s.user, "promotion-candidates.md"))).toBe(false);
    expect(first.antigravity).toMatchObject({ skills: ["browser", "my-interactive", "pro-workflow", "unselected"], mcpServerCount: 1 });
    expect(JSON.parse(fs.readFileSync(path.join(s.plugin, "mcp_config.json"), "utf8"))).toEqual(mcpConfig);
    expect(fs.statSync(path.join(s.plugin, "mcp_config.json")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(s.plugin, "skills", "browser", "scripts", "run.sh")).mode & 0o777).toBe(0o755);
    expect(fs.existsSync(path.join(s.plugin, "skills", "my-interactive", "SKILL.md"))).toBe(true);
    expect(fs.readFileSync(path.join(s.plugin, "rules", "AGENTS.md"), "utf8")).toContain("Shared instructions");
    expect(fs.readFileSync(path.join(s.plugin, "rules", "AGENTS.md"), "utf8")).toContain("User instructions");
    expect(fs.readFileSync(path.join(s.plugin, "prompts", "workflow.md"), "utf8")).toBe("Harness prompt");
    for (const relative of ["hooks.json", "agents"]) {
      expect(fs.existsSync(path.join(s.plugin, relative))).toBe(false);
    }
    expect(s.sync.sync().antigravity).toMatchObject({ filesSynced: 0, filesDeleted: 0 });
    expect(s.check(config)).toBe("Antigravity native plugin");
    write(path.join(s.plugin, "skills", "browser", "SKILL.md"), "drift");
    expect(() => s.check(config)).toThrow(/not in sync/);
    s.sync.sync();
    expect(s.check(config)).toBe("Antigravity native plugin");
    const changed = s.config(true, { browser: false });
    fs.rmSync(s.mcp);
    expect(s.sync.sync().antigravity).toMatchObject({ skills: ["my-interactive", "pro-workflow", "unselected"], mcpServerCount: 0 });
    expect(fs.existsSync(path.join(s.plugin, "skills", "browser"))).toBe(false);
    expect(fs.existsSync(path.join(s.plugin, "mcp_config.json"))).toBe(false);
    expect(s.check(changed)).toBe("Antigravity native plugin");
    const disabled = s.config(false);
    s.sync.sync();
    expect(fs.existsSync(s.plugin)).toBe(false);
    expect(fs.readFileSync(s.otherPlugin, "utf8")).toBe("unmanaged");
    expect(s.check(disabled)).toBeUndefined();
  });

  it("turns off only managed MCP, including the private Antigravity definitions",()=>{
    const s=setup();
    const config=s.config();
    write(s.mcp,JSON.stringify({mcpServers:{private:{command:"native-private"}}}));
    const registry=migrateLegacyMcpRegistry({servers:{shared:{url:"https://example.com/mcp"}}});
    writeSharedMcpRegistry(s.user,registry);
    expect(s.sync.sync().antigravity?.mcpServerCount).toBe(2);
    const before=readSharedMcpRegistry(s.user);
    writeSharedMcpRegistry(s.user,{...before,backendMcpEnabled:{...before.backendMcpEnabled,antigravity:false}},sharedMcpRevision(before));
    expect(s.sync.sync().antigravity?.mcpServerCount).toBe(0);
    expect(fs.existsSync(path.join(s.plugin,"mcp_config.json"))).toBe(false);
    expect(fs.existsSync(path.join(s.plugin,"rules","AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(s.plugin,"skills","browser","SKILL.md"))).toBe(true);
    expect(fs.existsSync(s.mcp)).toBe(true);
    expect(fs.readFileSync(s.otherPlugin,"utf8")).toBe("unmanaged");
    expect(s.check(config)).toBe("Antigravity native plugin");
  });

  it("publishes all enabled skills including automation skills under the shared policy", () => {
    const s = setup();
    const config = s.config();
    expect(s.sync.sync().antigravity?.skills).toEqual(["browser", "my-interactive", "pro-workflow", "unselected"]);
    expect(s.check(config)).toBe("Antigravity native plugin");
    expect(fs.existsSync(path.join(s.plugin, "skills/pro-workflow/SKILL.md"))).toBe(true);
  });

  it("refuses to overwrite a pre-existing native plugin or remove files not owned by the publisher", () => {
    const s = setup();
    s.config();
    write(path.join(s.plugin, "plugin.json"), "native-owner");
    expect(() => s.sync.sync()).toThrow(/not owned/);
    expect(fs.readFileSync(path.join(s.plugin, "plugin.json"), "utf8")).toBe("native-owner");
    fs.rmSync(s.plugin, { recursive: true });
    s.sync.sync();
    write(path.join(s.plugin, "custom.md"), "unmanaged");
    s.config(false);
    expect(() => s.sync.sync()).toThrow(/unmanaged files/);
    expect(fs.readFileSync(path.join(s.plugin, "custom.md"), "utf8")).toBe("unmanaged");
  });

  it("does not follow symlinks into another native plugin or private MCP configuration", () => {
    const s = setup();
    s.config();
    const outside = path.join(s.root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, s.plugin);
    expect(() => s.sync.sync()).toThrow(/symlink/);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(s.plugin);
    fs.mkdirSync(path.dirname(s.mcp), { recursive: true });
    write(path.join(outside, "mcp.json"), "{}");
    fs.symlinkSync(path.join(outside, "mcp.json"), s.mcp);
    expect(() => s.sync.sync()).toThrow(/symlink/);
    expect(fs.existsSync(s.plugin)).toBe(false);
  });
});
