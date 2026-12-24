import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { recordedEventTypes } from "../../helpers/recordedEvents.js";
import { loadNexusConfig } from "../../../src/config/product-config.js";

describe("context routes", () => {
  it("rejects removed Gmail presets and conflicting names before saving a definition", async () => {
    const ctx = createTestApp({ backend: { listConfiguredBackends: () => ["claude", "antigravity"] } });
    contexts.push(ctx);
    const userRoot = path.join(ctx.env.NEXUS_CONTEXT_HOME, "user");
    const registry = path.join(userRoot, "config", "mcp.json");
    const privateConfig = path.join(userRoot, "config", "antigravity", "mcp_config.json");
    fs.mkdirSync(path.dirname(privateConfig), { recursive: true });
    fs.writeFileSync(privateConfig, JSON.stringify({ mcpServers: { stripe: { command: "fixture" } } }));
    fs.mkdirSync(ctx.env.CLAUDE_HOME, { recursive: true });
    fs.writeFileSync(path.join(ctx.env.CLAUDE_HOME, ".claude.json"), JSON.stringify({
      mcpServers: { stripe: { type: "stdio", command: "fixture" }, "stripe-claude": { type: "stdio", command: "fixture" } },
    }));
    const view = (await authed(ctx, "/api/context/shared")).json();
    expect(view.mcp.presets.map((preset: { id: string }) => preset.id)).not.toContain("gmail");
    const create = (preset: string, mode: "oauth" | "native", backends: string[]) => ctx.app.inject({
      method: "POST", url: "/api/mcp/connections/from-preset", headers: { authorization: "Bearer test-token" },
      payload: { preset, mode, backends, label: "Fixture", expectedRevision: view.mcp.revision, confirm: true },
    });
    for (const mode of ["oauth", "native"] as const) {
      const removed = await create("gmail", mode, ["claude"]);
      expect(removed.statusCode).toBe(404);
      expect(removed.json().error).toBe("mcp_preset_not_found");
      const collision = await create("stripe", mode, ["claude"]);
      expect(collision.statusCode).toBe(409);
      expect(collision.json().error).toBe("native_mcp_name_conflict");
    }
    const privateCollision = await create("stripe", "oauth", ["antigravity"]);
    expect(privateCollision.statusCode).toBe(409);
    expect(privateCollision.json().error).toBe("native_mcp_name_conflict");
    expect(fs.existsSync(registry)).toBe(false);
  });

  it("exposes only shared context controls and applies Skill modes with revisioned publication", async () => {
    const ctx = createTestApp({ backend: { listConfiguredBackends: () => ["codex", "opencode"] } });
    contexts.push(ctx);
    const globalRoot = path.join(ctx.env.NEXUS_HOME, "global");
    const skillRoot = path.join(globalRoot, "skills", "demo");
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.mkdirSync(path.join(globalRoot, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(globalRoot, "AGENTS.md"), "# Common\n");
    fs.writeFileSync(path.join(skillRoot, "SKILL.md"), "---\nname: demo\ndescription: shared demo\n---\n");

    const before = await authed(ctx, "/api/context/shared");
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({
      configuredBackends: ["codex", "opencode"],
      constraints: { restartPerformed: false, runningSessionsMayRetainContext: true },
      skills: { items: [{ name: "demo", mode: "auto", applicableBackends: ["codex", "opencode"] }] },
    });
    expect(before.json().skills.items[0]).toMatchObject({ description: "shared demo", origin: "common" });
    expect(before.body).not.toContain(globalRoot);
    fs.mkdirSync(path.join(skillRoot, "references"));
    fs.writeFileSync(path.join(skillRoot, "references", "guide.md"), "# Shared guide\nneedle");
    fs.writeFileSync(path.join(skillRoot, ".env"), "private fixture");
    const skillUrl="/api/context/shared/skills/"+before.json().skills.items[0].packageId;
    const files = skillUrl+"/files";
    expect((await ctx.app.inject({url: files})).statusCode).toBe(401);
    expect((await authed(ctx, files)).json().entries.map((item:{name:string})=>item.name)).toEqual(["references", "SKILL.md"]);
    expect((await authed(ctx, files + "/content?path=references%2Fguide.md")).json().lines).toContain("needle");
    expect((await authed(ctx, files + "/search?mode=content&q=needle")).json().matches).toEqual([expect.objectContaining({path:"references/guide.md"})]);
    expect((await authed(ctx, files + "/download?path=references%2Fguide.md")).body).toBe("# Shared guide\nneedle");
    for (const endpoint of ["/content", "/download"]) {
      expect((await ctx.app.inject({url:files+endpoint+"?path=.env",headers:{authorization:"Bearer test-token","x-nexus-reveal-sensitive":"true"}})).statusCode).toBe(403);
    }

    const response = await ctx.app.inject({
      method: "PATCH",
      url: skillUrl,
      headers: { authorization: "Bearer test-token" },
      payload: { expectedRevision: before.json().skills.revision, mode: "manual" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      lifecycle: {
        saved: true,
        published: true,
        runtime: {
          codex: { status: "catalog_reloaded" },
          opencode: { status: "future_sessions" },
        },
      },
      current: { skills: { items: [{ name: "demo", mode: "manual" }] } },
    });
    expect(loadNexusConfig({ nexusHome: ctx.env.NEXUS_HOME }).config?.skills.overrides.demo).toBe("manual");

    const stale = await ctx.app.inject({
      method: "PATCH",
      url: skillUrl,
      headers: { authorization: "Bearer test-token" },
      payload: { expectedRevision: before.json().skills.revision, mode: "disabled" },
    });
    expect(stale.statusCode).toBe(409);
  });

  it("keeps feature-disabled Skills disabled rather than enabling host features implicitly", async () => {
    const ctx=createTestApp();
    contexts.push(ctx);
    const globalRoot=path.join(ctx.env.NEXUS_HOME,"global");
    fs.mkdirSync(path.join(globalRoot,"skills","browser"),{recursive:true});
    fs.mkdirSync(path.join(globalRoot,"prompts"),{recursive:true});
    fs.writeFileSync(path.join(globalRoot,"AGENTS.md"),"# Common\n");
    fs.writeFileSync(path.join(globalRoot,"skills","browser","SKILL.md"),"---\nname: browser\ndescription: browser\n---\n");
    const loaded=loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME});
    fs.writeFileSync(loaded.path,JSON.stringify({...loaded.config,features:{...loaded.config?.features,browser:false}}));
    const before=await authed(ctx,"/api/context/shared");
    expect(before.statusCode).toBe(200);
    expect(before.json().skills.items).toEqual([expect.objectContaining({name:"browser",mode:"disabled",blockedByFeature:"browser"})]);
    const changed=await ctx.app.inject({method:"PATCH",url:"/api/context/shared/skills/"+before.json().skills.items[0].packageId,headers:{authorization:"Bearer test-token"},payload:{expectedRevision:before.json().skills.revision,mode:"auto"}});
    expect(changed.statusCode).toBe(409);
    expect((await authed(ctx,"/api/context/shared/skills/"+before.json().skills.items[0].packageId+"/files/content?path=SKILL.md")).statusCode).toBe(200);
    expect(loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME}).config?.features.browser).toBe(false);
  });

  it("toggles registered MCP entries without exposing endpoints, credentials, commands, or env", async () => {
    const ctx = createTestApp({ backend: { listConfiguredBackends: () => ["codex", "claude"] },
      codexControl: { reloadMcpServers: async () => {} } });
    contexts.push(ctx);
    const globalRoot = path.join(ctx.env.NEXUS_HOME, "global");
    fs.mkdirSync(globalRoot, { recursive: true });
    fs.mkdirSync(path.join(globalRoot, "skills"), { recursive: true });
    fs.mkdirSync(path.join(globalRoot, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(globalRoot, "AGENTS.md"), "# Common\n");
    const registryPath = path.join(ctx.env.NEXUS_CONTEXT_HOME, "user", "config", "mcp.json");
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify({ servers: {
      remote: { url: "https://private.example.com/mcp", bearerTokenEnv: "PRIVATE_TOKEN", backends: ["codex", "claude"] },
      local: { command: "private-command", args: ["--private"], envVars: ["PRIVATE_ENV"], backends: ["codex"] },
    } }));

    const before = await authed(ctx, "/api/context/shared");
    expect(before.statusCode).toBe(200);
    expect(before.json().mcp.items).toEqual(expect.arrayContaining([
      expect.objectContaining({label:"remote",enabled:true,bindings:{codex:{nativeName:"remote",enabled:true},claude:{nativeName:"remote",enabled:true}}}),
      expect.objectContaining({label:"local",enabled:true,bindings:{codex:{nativeName:"local",enabled:true}}}),
    ]));
    for (const secret of ["private.example.com", "PRIVATE_TOKEN", "private-command", "--private", "PRIVATE_ENV"]) {
      expect(before.body).not.toContain(secret);
    }

    const remoteId=before.json().mcp.items.find((item:{label:string})=>item.label==="remote").id as string;
    const remoteUrl="/api/mcp/connections/"+remoteId;
    const lock=registryPath+".lock";
    fs.writeFileSync(lock,"fixture\n",{flag:"wx",mode:0o600});
    const locked=await ctx.app.inject({
      method:"PATCH",url:remoteUrl,headers:{authorization:"Bearer test-token"},
      payload:{expectedRevision:before.json().mcp.revision,enabled:false}
    });
    expect(locked.statusCode).toBe(409);
    expect(locked.json()).toEqual({error:"shared_mcp_registry_busy"});
    expect(fs.readFileSync(lock,"utf8")).toBe("fixture\n");
    fs.unlinkSync(lock);
    const response = await ctx.app.inject({
      method: "PATCH",
      url: remoteUrl,
      headers: { authorization: "Bearer test-token" },
      payload: { expectedRevision: before.json().mcp.revision, enabled: false },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      lifecycle: { saved: true, published: true, runtime: {
        codex: { status: "catalog_reloaded" }, claude: { status: "future_sessions" },
      } },
    });
    expect(response.json().current.mcp.items.find((item:{id:string})=>item.id===remoteId).enabled).toBe(false);
    const stale=await ctx.app.inject({
      method:"PATCH",url:remoteUrl,headers:{authorization:"Bearer test-token"},
      payload:{expectedRevision:before.json().mcp.revision,enabled:true}
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe("shared_context_revision_conflict");
    for (const secret of ["private.example.com", "PRIVATE_TOKEN", "private-command", "--private", "PRIVATE_ENV"]) {
      expect(response.body).not.toContain(secret);
    }
    const revision=response.json().current.mcp.revision;
    const binding=await ctx.app.inject({method:"PATCH",url:remoteUrl+"/bindings/claude",headers:{authorization:"Bearer test-token"},payload:{expectedRevision:revision,enabled:false}});
    expect(binding.statusCode).toBe(200);
    expect(binding.json().current.mcp.items.find((item:{id:string})=>item.id===remoteId).bindings.claude.enabled).toBe(false);
    const gate=await ctx.app.inject({method:"PATCH",url:"/api/mcp/backends/codex",headers:{authorization:"Bearer test-token"},payload:{expectedRevision:binding.json().current.mcp.revision,enabled:false}});
    expect(gate.statusCode).toBe(200);
    expect(gate.json().current.mcp.backendMcpEnabled.codex).toBe(false);
    expect(gate.json().current.mcp.items.find((item:{label:string})=>item.label==="local").backends.codex).toBe("disabled");
    expect((await ctx.app.inject({method:"PATCH",url:"/api/mcp/backends/codex",payload:{expectedRevision:revision,enabled:true}})).statusCode).toBe(401);
  });

  it("requires authentication, confirmation and a fixed configured setup target",async()=>{
    const ctx=createTestApp({backend:{listConfiguredBackends:()=>["codex"]}});
    contexts.push(ctx);
    const setup=(payload:object,authorized=true)=>ctx.app.inject({method:"POST",url:"/api/mcp/workspace/setup",
      headers:authorized?{authorization:"Bearer test-token"}:{},payload});
    expect((await setup({backend:"codex",confirm:true},false)).statusCode).toBe(401);
    expect((await setup({backend:"codex"})).statusCode).toBe(400);
    expect((await setup({backend:"codex",confirm:true,command:"other"})).statusCode).toBe(400);
    expect((await setup({backend:"antigravity",confirm:true})).statusCode).toBe(400);
    expect((await setup({backend:"codex",confirm:true,action:"force"})).statusCode).toBe(400);
    expect((await setup({backend:"codex",action:"cancel"})).statusCode).toBe(400);
  });

  it("observes only native route metadata and requires reviewed coexistence before enabling a duplicate",async()=>{
    const ctx=createTestApp({backend:{listConfiguredBackends:()=>["codex","opencode"]},codexControl:{
      reloadMcpServers:async()=>{},
      listInstalledMcpApps:async()=>[{id:"private-app-registration",name:"Stripe",enabled:true}]
    }});
    contexts.push(ctx);
    const globalRoot=path.join(ctx.env.NEXUS_HOME,"global");
    fs.mkdirSync(path.join(globalRoot,"skills"),{recursive:true});fs.mkdirSync(path.join(globalRoot,"prompts"),{recursive:true});
    fs.writeFileSync(path.join(globalRoot,"AGENTS.md"),"# Common\n");
    const registryPath=path.join(ctx.env.NEXUS_CONTEXT_HOME,"user","config","mcp.json");
    fs.mkdirSync(path.dirname(registryPath),{recursive:true});
    fs.writeFileSync(registryPath,JSON.stringify({servers:{"stripe-work":{url:"https://stripe.example.test/mcp",bearerTokenEnv:"PRIVATE_TOKEN",enabled:false,backends:["codex","opencode"]}}}));
    const nativeFile=path.join(ctx.env.OPENCODE_HOME,"opencode.jsonc");
    fs.mkdirSync(path.dirname(nativeFile),{recursive:true});
    const nativeConfig={mcp:{servers:{stripe:{type:"remote",url:"https://stripe.example.test/mcp?secret=private-query",headers:{Authorization:"private-header"}}}}};
    fs.writeFileSync(nativeFile,JSON.stringify(nativeConfig));
    const response=await authed(ctx,"/api/context/shared?mcpRuntime=true");
    expect(response.statusCode).toBe(200);
    const before=response.json().mcp;
    expect(before.native.items).toEqual(expect.arrayContaining([
      expect.objectContaining({backend:"codex",source:"app",label:"Stripe",enabled:"enabled",control:"configuration"}),
      expect.objectContaining({backend:"opencode",label:"stripe",control:"configuration",authentication:"unknown"})
    ]));
    expect(before.native.overlaps).toHaveLength(2);
    for(const secret of ["stripe.example.test","private-header","private-query","PRIVATE_TOKEN","private-app-registration"])expect(response.body).not.toContain(secret);
    const id=before.items[0].id;
    const nativeId=before.native.items.find((item:{backend:string})=>item.backend==="opencode").id;
    const patch=(url:string,payload:object,authorized=true)=>ctx.app.inject({method:"PATCH",url,headers:authorized?{authorization:"Bearer test-token"}:{},payload});
    const rejected=await patch("/api/mcp/connections/"+id,{expectedRevision:before.revision,enabled:true});
    expect(rejected.statusCode).toBe(409);expect(rejected.json().error).toBe("native_mcp_overlap_confirmation_required");
    expect(JSON.parse(fs.readFileSync(registryPath,"utf8")).servers["stripe-work"].enabled).toBe(false);
    expect((await patch("/api/mcp/native/"+nativeId,{expectedRevision:before.native.revision,enabled:false},false)).statusCode).toBe(401);
    const disabled=await patch("/api/mcp/native/"+nativeId,{expectedRevision:before.native.revision,enabled:false});
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().lifecycle.runtime.opencode.status).toBe("future_sessions");
    expect(JSON.parse(fs.readFileSync(nativeFile,"utf8")).mcp.servers.stripe).toEqual({...nativeConfig.mcp.servers.stripe,disabled:true});
    const current=disabled.json().current.mcp;
    const stale=await patch("/api/mcp/connections/"+id,{expectedRevision:current.revision,enabled:true,coexistenceRevision:before.native.revision});
    expect(stale.statusCode).toBe(409);
    const enabled=await patch("/api/mcp/connections/"+id,{expectedRevision:current.revision,enabled:true,coexistenceRevision:current.native.revision});
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().current.mcp.items[0].enabled).toBe(true);
    expect(enabled.json().current.mcp.native.items.find((item:{id:string})=>item.id===nativeId).enabled).toBe("disabled");
  });

  it("reports private MCP configuration without exposing endpoints or credentials", async () => {
    const ctx = createTestApp();
    contexts.push(ctx);
    const registryPath = path.join(ctx.env.NEXUS_CONTEXT_HOME, "user", "config", "mcp.json");
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify({ servers: { demo: { url: "https://example.com/mcp", bearerTokenEnv: "PRIVATE_DEMO_TOKEN", backends: ["codex"] } } }));
    const response = await authed(ctx, "/api/mcp/connections");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ statusScope: "configuration_only", connections: [{ label: "demo", backends: { codex: "pending", claude: "disabled", opencode: "disabled", antigravity: "disabled" } }] });
    expect(response.body).not.toContain("example.com");
    expect(response.body).not.toContain("PRIVATE_DEMO_TOKEN");
  });

  it("keeps OpenCode runtime status unverified when it has no runtime list API", async () => {
    const ctx = createTestApp({ env: { AGENT_BACKEND: "opencode" }, backend: {
      listConfiguredBackends: () => ["opencode", "claude"]
    } });
    contexts.push(ctx);
    const response = await authed(ctx, "/api/skills?backend=opencode");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ backend: "opencode", runtimeConfirmed: false, runtimeReloaded: false, status: "unverified" });
  });

  it("confirms Claude skills from the SDK registry, not just the filesystem", async () => {
    const ctx = createTestApp({ env: { AGENT_BACKEND: "claude" }, backend: {
      listConfiguredBackends: () => ["opencode", "claude"]
    }, readClaudeRuntimeSkills: async () => [{ name: "demo", description: "test" }] });
    contexts.push(ctx);
    const skillPath = path.join(ctx.env.CODEX_WORKSPACE_PATH, ".claude", "skills", "demo", "SKILL.md");
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, "---\nname: demo\ndescription: test\n---\n");
    const response = await authed(ctx, "/api/skills?backend=claude");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ backend: "claude", runtimeConfirmed: true, runtimeReloaded: false,
      runtimeScope: "fresh_cli_process", status: "runtime_confirmed", data: [{ skills: [{ name: "demo", path: skillPath }] }] });
  });

  it.each(["claude", "opencode"] as const)("reports published and project Skill origins for %s", async backend => {
    const runtimeNames = ["shared-demo", "personal-demo", "external-demo", "local-demo", "ancestor-demo"];
    const ctx = createTestApp({ env: { AGENT_BACKEND: backend }, backend: {
      listConfiguredBackends: () => [backend],
    }, readClaudeRuntimeSkills: async () => runtimeNames.map(name => ({ name, description: "test" })) });
    contexts.push(ctx);
    const home = backend === "claude" ? ctx.env.CLAUDE_HOME : ctx.env.OPENCODE_HOME;
    const cwd = ctx.env.CODEX_WORKSPACE_PATH;
    const fixtures = [
      [path.join(home, "skills", "group", "shared"), "shared-demo", "common"],
      [path.join(home, "skills", "personal"), "personal-demo", "private_user"],
      [path.join(home, "skills", "external"), "external-demo", "unmanaged"],
      [path.join(cwd, `.${backend}`, "skills", "local"), "local-demo", "project"],
      [path.join(path.dirname(cwd), ".agents", "skills", "ancestor"), "ancestor-demo", "project"],
      [path.join(home, "skills", "not-loaded"), "not-loaded-demo", "unmanaged"],
    ] as const;
    for (const [directory, name] of fixtures) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
    }
    fs.writeFileSync(path.join(home, ".nexus-context-origins.json"), JSON.stringify({
      version: 1, agents: { common: "", privateUser: "" },
      skills: { "group/shared": "common", personal: "private_user" }, prompts: {},
    }));
    const response = await authed(ctx, `/api/skills?backend=${backend}`);
    expect(response.statusCode).toBe(200);
    const result = response.json();
    const byName = new Map<string, { origin: string; scope: string }>(result.data[0].skills.map((skill: { name: string; origin: string; scope: string }) => [skill.name, skill]));
    for (const [, name, origin] of fixtures) {
      if (backend === "claude" && !runtimeNames.includes(name)) {
        expect(byName.has(name)).toBe(false);
      } else {
        expect(byName.get(name)).toMatchObject({ origin, scope: origin === "project" ? "repo" : "user" });
      }
    }
    expect(result.runtimeConfirmed).toBe(backend === "claude");
  });

  it("does not claim Claude runtime confirmation when the SDK probe fails", async () => {
    const ctx = createTestApp({ env: { AGENT_BACKEND: "claude" }, backend: {
      listConfiguredBackends: () => ["claude"]
    }, readClaudeRuntimeSkills: async () => { throw new Error("probe unavailable"); } });
    contexts.push(ctx);
    const response = await authed(ctx, "/api/skills?backend=claude");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ backend: "claude", runtimeConfirmed: false, runtimeReloaded: false,
      status: "unverified", reason: "claude_runtime_skill_probe_failed" });
  });

  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function setup(): TestAppContext {
    const ctx = createTestApp();
    contexts.push(ctx);
    return ctx;
  }

  function authed(ctx: TestAppContext, url: string) {
    return ctx.app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer test-token" }
    });
  }

  it("preserves Skill source origins in the common API", async () => {
    const ctx = setup();
    const skillsRoot = path.join(ctx.env.CODEX_HOME, "skills");
    fs.writeFileSync(path.join(ctx.env.CODEX_HOME, ".nexus-context-origins.json"), JSON.stringify({
      version: 1, agents: { common: "", privateUser: "" }, skills: { shared: "common", personal: "private_user" }, prompts: {}
    }));
    ctx.codexControlClient.listSkills = async () => [{ cwd: ctx.env.NEXUS_HOME, errors: [],
      skills: ["shared", "personal"].map((name) => ({ name, description: "test", path: path.join(skillsRoot, name, "SKILL.md"), scope: "user", enabled: true })) }];
    const response = await authed(ctx, "/api/skills?backend=codex");
    expect(response.statusCode).toBe(200);
    expect(response.json().data[0].skills.map((skill: { origin: string }) => skill.origin)).toEqual(["common", "private_user"]);
  });

  describe("GET /api/context/agents", () => {

    it("returns codex and repo agent locations", async () => {
      const ctx = setup();
      const response = await authed(ctx, "/api/context/agents");

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        cwd: ctx.env.NEXUS_HOME,
        codexHome: ctx.env.CODEX_HOME,
        repoRoot: ctx.env.NEXUS_HOME,
        user: {
          path: `${ctx.env.CODEX_HOME}/AGENTS.md`,
          exists: false
        },
        repoHierarchy: expect.any(Array)
      });
    });
  });

  describe("GET /api/context/snapshot", () => {
    it("annotates runtime Skills with source origin", async () => {
      const ctx = setup();
      const skillPath = path.join(ctx.env.CODEX_HOME, "skills", "demo", "SKILL.md");
      fs.mkdirSync(path.dirname(skillPath), { recursive: true });
      fs.writeFileSync(skillPath, "---\nname: demo\ndescription: demo\n---\n", "utf8");
      fs.writeFileSync(
        path.join(ctx.env.CODEX_HOME, ".nexus-context-origins.json"),
        `${JSON.stringify({ version: 1, agents: { common: "", privateUser: "" }, skills: { demo: "common" }, prompts: {} })}\n`,
        "utf8",
      );
      ctx.codexControlClient.listSkills = async () => [{
        cwd: ctx.env.NEXUS_HOME,
        errors: [],
        skills: [{ name: "demo", description: "demo", path: skillPath, scope: "user", enabled: true }],
      }];

      const response = await authed(ctx, "/api/context/snapshot");
      expect(response.statusCode).toBe(200);
      expect(response.json().layers.skills.data[0].skills[0]).toMatchObject({
        name: "demo",
        scope: "user",
        origin: "common",
      });
    });

    it("returns context layers and logs the read", async () => {
      const ctx = setup();
      const response = await authed(ctx, "/api/context/snapshot");

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        status: "ok",
        meta: {
          cwd: ctx.env.NEXUS_HOME,
          workspaceId: "default",
          includeContent: false,
          forceReloadSkills: false
        },
        layers: {
          agents: expect.any(Object),
          skills: {
            data: []
          },
          prompts: {
            data: []
          },
          runtimeSettings: expect.any(Object),
          codexConfig: expect.any(Object)
        },
        errors: []
      });
      expect(recordedEventTypes(ctx.store)).toContain("context.snapshot_read");
    });
  });
});
