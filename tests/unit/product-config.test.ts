import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  configToEnvOverrides,
  discoverManagedSkillNames,
  nexusConfigSchema,
  loadNexusConfig,
  parseJsonc,
  resolveDeviceProjectRoots,
  resolveSkillEnabled,
  restoreNexusConfigBackup,
  validateFeatureDependencies,
  writeNexusConfig,
} from "../../src/config/product-config.js";

const cleanup: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-"));
  cleanup.push(dir);
  return dir;
}

function writeSkill(root: string, dirName: string, name = dirName): void {
  const file = path.join(root, "skills", dirName, "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: test\n---\n`, "utf8");
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("nexus product config", () => {
  it("loads existing configuration with the retired Todo feature without retaining it", () => {
    const home = tempDir();
    const file = path.join(home, "config.jsonc");
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      features: { todo: true, browser: false },
      backends: { codex: { sandboxMode: "workspace-write", approvalPolicy: "never" } },
    }));
    const config = loadNexusConfig({ nexusHome: home }).config!;
    expect(config.features).not.toHaveProperty("todo");
    expect(config.features.browser).toBe(false);
    writeNexusConfig(file, config);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).features).not.toHaveProperty("todo");
  });
  it("discards the retired Antigravity allowlist only when loading persisted config", () => {
    const home = tempDir();
    const file = path.join(home, "config.jsonc");
    const raw = {backends:{antigravity:{enabled:true,skills:["browser"],permissions:{approvalPolicy:"never",terminalSandbox:false}}}};
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(nexusConfigSchema.safeParse(raw).success).toBe(false);
    const config = loadNexusConfig({nexusHome:home}).config!;
    expect(config.backends.antigravity).toEqual({enabled:true,command:"agy",permissions:{approvalPolicy:"never",terminalSandbox:false}});
    writeNexusConfig(file,config);
    expect(JSON.parse(fs.readFileSync(file,"utf8")).backends.antigravity).not.toHaveProperty("skills");
  });
  it("opens only ~/workspace to device project registration by default", () => {
    expect(resolveDeviceProjectRoots(null)).toEqual(["~/workspace"]);
    expect(nexusConfigSchema.parse({}).security.deviceProjectRoots).toEqual(["~/workspace"]);
    expect(nexusConfigSchema.safeParse({ security: { deviceProjectRoots: [] } }).success).toBe(true);
    expect(nexusConfigSchema.safeParse({ security: { deviceProjectRoots: ["relative"] } }).success).toBe(false);
  });

  it("applies restrictive permissions to a config that omits them", () => {
    const home=tempDir();
    fs.writeFileSync(path.join(home,"config.jsonc"),"{}");
    const loaded=loadNexusConfig({nexusHome:home});
    expect(loaded.legacyPermissions).toBeUndefined();
    expect(loaded.config!.security.cwdPolicy).toBe("restricted");
    expect(loaded.config!.backends.codex).toMatchObject({sandboxMode:"workspace-write",approvalPolicy:"on-request"});
  });

  it("declares every key of the shipped template in the JSON schema", () => {
    const read=(file:string)=>fs.readFileSync(path.resolve(import.meta.dirname,"../..",file),"utf8");
    const template=JSON.parse(read("templates/config.jsonc").replace(/^\s*\/\/.*$/gm,""));
    const unknown:string[]=[];
    const walk=(value:Record<string,unknown>,schema:{properties?:Record<string,unknown>;additionalProperties?:unknown},at:string)=>{
      if(schema.additionalProperties!==false)return;
      for(const [key,child] of Object.entries(value)){
        const next=schema.properties?.[key] as typeof schema|undefined;
        if(!next){unknown.push(at+key);continue;}
        if(child&&typeof child==="object"&&!Array.isArray(child))walk(child as Record<string,unknown>,next,at+key+".");
      }
    };
    walk(template,JSON.parse(read("schemas/config.schema.json")),"");
    expect(unknown).toEqual([]);
  });

  it("requires independent ACP permissions before enabling Antigravity", () => {
    const defaults = nexusConfigSchema.parse({});
    expect(defaults.backends.antigravity).toEqual({ enabled: false, command: "agy", permissions:null });
    expect(nexusConfigSchema.safeParse({ backends: { antigravity: { skills: ["../outside"] } } }).success).toBe(false);
    expect(configToEnvOverrides(defaults)).toMatchObject({ ANTIGRAVITY_ENABLED: "false", ANTIGRAVITY_COMMAND: "agy" });
    const config = nexusConfigSchema.parse({backends:{default:"antigravity",
      codex:{sandboxMode:"workspace-write",approvalPolicy:"on-failure"},
      antigravity:{enabled:true,permissions:{approvalPolicy:"on-request",terminalSandbox:true}}}});
    expect(validateFeatureDependencies(config)).toEqual([]);
    expect(configToEnvOverrides(config)).toMatchObject({
      AGENT_BACKEND:"antigravity",ANTIGRAVITY_ENABLED:"true",CODEX_SANDBOX_MODE:"workspace-write",
      CODEX_APPROVAL_POLICY:"on-failure",ANTIGRAVITY_APPROVAL_POLICY:"on-request",ANTIGRAVITY_TERMINAL_SANDBOX:"true"
    });
    config.backends.antigravity.permissions=null;
    expect(validateFeatureDependencies(config)).not.toEqual([]);
  });

  it.each([["danger-full-access","never",true],["danger-full-access","on-request",true],
    ["workspace-write","on-request",false]] as const)("migrates %s / %s without granting an inactive provider new authority", (sandboxMode,approvalPolicy,enabled)=>{
    const home=tempDir(),file=path.join(home,"config.jsonc");
    fs.writeFileSync(file,JSON.stringify({security:{sandboxMode,approvalPolicy},backends:{antigravity:{enabled}}}));
    const loaded=loadNexusConfig({nexusHome:home});
    expect(loaded.legacyPermissions).toBe(true);
    const config=loaded.config!;
    expect(config.backends.codex).toMatchObject({sandboxMode,approvalPolicy});
    expect(config.backends.antigravity.permissions).toEqual(enabled?{approvalPolicy,terminalSandbox:false}:null);
    expect(config.security).not.toHaveProperty("approvalPolicy");
    writeNexusConfig(file,config);
    expect(loadNexusConfig({nexusHome:home}).legacyPermissions).toBeUndefined();
    expect(loadNexusConfig({nexusHome:home}).config).toEqual(config);
  });

  it("rejects ambiguous legacy/new permission configuration",()=>{
    const home=tempDir();
    fs.writeFileSync(path.join(home,"config.jsonc"),JSON.stringify({security:{sandboxMode:"read-only"},backends:{codex:{sandboxMode:"danger-full-access"}}}));
    expect(()=>loadNexusConfig({nexusHome:home})).toThrow("Conflicting");
  });
  it("ignores retired feature flags when reading an existing installation",()=>{
    const home=tempDir();
    fs.writeFileSync(path.join(home,"config.jsonc"),JSON.stringify({features:{heartbeat:true,notion:true,revenueCat:false,cron:false}}));
    const config=loadNexusConfig({nexusHome:home}).config;
    expect(config?.features.cron).toBe(false);
    for(const retired of ["heartbeat","notion","revenueCat"]){
      expect(config?.features).not.toHaveProperty(retired);
      expect(nexusConfigSchema.safeParse({features:{[retired]:true}}).success).toBe(false);
    }
  });

  it("ignores retired review settings when reading an existing installation",()=>{
    const home=tempDir();
    fs.writeFileSync(path.join(home,"config.jsonc"),JSON.stringify({features:{globalReview:true,controlUi:true,cron:false},globalReview:{backend:"codex"}}));
    const config=loadNexusConfig({nexusHome:home}).config;
    expect(config?.features.cron).toBe(false);
    expect(config?.features).not.toHaveProperty("globalReview");
    expect(config?.features).not.toHaveProperty("controlUi");
    expect(nexusConfigSchema.safeParse({features:{controlUi:true}}).success).toBe(false);
    expect(config).not.toHaveProperty("globalReview");
    expect(nexusConfigSchema.safeParse({globalReview:{}}).success).toBe(false);
  });

  it("parses comments and trailing commas while rejecting unknown keys", () => {
    const parsed = parseJsonc(`{
      // comment
      "version": 1,
      "features": { "browser": false, },
    }`);
    expect(nexusConfigSchema.parse(parsed).features.browser).toBe(false);
    expect(() => nexusConfigSchema.parse({ version: 1, unknown: true })).toThrow();
  });

  it("writes atomically and reads a validated config", () => {
    const home = tempDir();
    const config = nexusConfigSchema.parse({ version: 1, features: { browser: false } });
    const file = path.join(home, "config.jsonc");
    writeNexusConfig(file, config);
    const loaded = loadNexusConfig({ nexusHome: home });
    expect(loaded.exists).toBe(true);
    expect(loaded.config?.features.browser).toBe(false);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("invalidates the loaded config cache when the file is rewritten", () => {
    const home = tempDir();
    const file = path.join(home, "config.jsonc");
    expect(loadNexusConfig({ nexusHome: home }).exists).toBe(false);

    writeNexusConfig(file, nexusConfigSchema.parse({ version: 1, features: { browser: false } }));
    const afterFirst = loadNexusConfig({ nexusHome: home });
    expect(afterFirst.config?.features.browser).toBe(false);

    writeNexusConfig(file, nexusConfigSchema.parse({ version: 1, features: { browser: true, cron: true } }));
    const afterSecond = loadNexusConfig({ nexusHome: home });
    expect(afterSecond.config?.features.browser).toBe(true);
    expect(afterSecond.config?.features.cron).toBe(true);
  });


  it("backs up and restores the previous config", () => {
    const home = tempDir();
    const file = path.join(home, "config.jsonc");
    const first = nexusConfigSchema.parse({ version: 1, features: { browser: true } });
    const second = nexusConfigSchema.parse({ version: 1, features: { browser: false } });
    writeNexusConfig(file, first);
    writeNexusConfig(file, second);
    expect(loadNexusConfig({ nexusHome: home }).config?.features.browser).toBe(false);
    expect(fs.existsSync(`${file}.bak`)).toBe(true);
    expect(restoreNexusConfigBackup(file).features.browser).toBe(true);
    expect(loadNexusConfig({ nexusHome: home }).config?.features.browser).toBe(true);
  });

  it("validates feature dependencies and feature-owned Skill state", () => {
    const mobileOff = nexusConfigSchema.parse({ version: 1, features: { mobile: false } });
    expect(resolveSkillEnabled(mobileOff, "mobile")).toEqual({ mode: "disabled", enabled: false, reason: "disabled_by_feature:mobile" });
    expect(resolveSkillEnabled(mobileOff, "mobile-release-ops")).toMatchObject({mode:"auto",enabled:true});
  });


  it("normalizes persisted boolean Skill settings without enabling disabled Skills", () => {
    const config = nexusConfigSchema.parse({ skills: { defaultEnabled: false, overrides: { github: true, browser: false } } });
    expect(config.skills).toEqual({ defaultMode: "disabled", overrides: { github: "auto", browser: "disabled" } });
    expect(resolveSkillEnabled(config, "github").mode).toBe("auto");
    expect(resolveSkillEnabled(config, "browser").mode).toBe("disabled");
    expect(resolveSkillEnabled(config, "verify").mode).toBe("disabled");
    config.skills.overrides.github = "manual";
    expect(resolveSkillEnabled(config, "github")).toMatchObject({ mode: "manual", enabled: true });
  });

  it("discovers common and private managed Skills by frontmatter name", () => {
    const commonRoot = tempDir();
    const userRoot = tempDir();
    writeSkill(commonRoot, "browser", "browser");
    writeSkill(userRoot, "private-dir", "private-skill");
    expect(discoverManagedSkillNames({ commonRoot, userRoot })).toEqual(["browser", "private-skill"]);
  });
});
