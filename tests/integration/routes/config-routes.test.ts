import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { nexusConfigSchema, loadNexusConfig, writeNexusConfig } from "../../../src/config/product-config.js";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { recordedEventTypes } from "../../helpers/recordedEvents.js";

const contexts: TestAppContext[] = [];
const cleanup: string[] = [];

function repoFixture(): string {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-route-"));
  cleanup.push(repoRoot);
  fs.mkdirSync(path.join(repoRoot, "global", "skills", "browser"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "global", "skills", "always-on"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "global", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "global", "AGENTS.md"), "common agents\n", "utf8");
  fs.writeFileSync(
    path.join(repoRoot, "global", "skills", "browser", "SKILL.md"),
    "---\nname: browser\ndescription: browser\n---\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoRoot, "global", "skills", "always-on", "SKILL.md"),
    "---\nname: always-on\ndescription: always\n---\n",
    "utf8",
  );
  fs.writeFileSync(path.join(repoRoot, "global", "prompts", ".keep"), "\n", "utf8");
  return repoRoot;
}

function authHeaders() {
  return { authorization: "Bearer test-token" };
}

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()?.close();
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("unified config routes", () => {
  it("lists managed Skills and effective feature state", async () => {
    const repoRoot = repoFixture();
    const ctx = createTestApp({ repoRoot });
    contexts.push(ctx);
    const response = await ctx.app.inject({ method: "GET", url: "/api/config", headers: authHeaders() });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.exists).toBe(false);
    expect(body.source).toBe("legacy_default");
    expect(body.features).toEqual(expect.arrayContaining([expect.objectContaining({ id: "browser", enabled: true })]));
    expect(body.skills).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "browser", enabled: true }),
      expect.objectContaining({ name: "always-on", enabled: true }),
    ]));
  });

  it("writes config, updates runtime settings, and removes a disabled Skill from generated Context", async () => {
    const repoRoot = repoFixture();
    const ctx = createTestApp({ repoRoot });
    contexts.push(ctx);
    ctx.store.updateSettings({...ctx.store.getSettings(),model:"retired-model"});
    const config = nexusConfigSchema.parse({
      version: 1,
      backends: {codex:{sandboxMode:"workspace-write",approvalPolicy:"on-request"}},
      security: {
        webSearchMode: "cached",
        cwdPolicy: "restricted",
      },
      features: {
        cron: false,
        browser: false,
      },
      skills: { defaultEnabled: true, overrides: { browser: false } },
    });
    const response = await ctx.app.inject({
      method: "PUT",
      url: "/api/config",
      headers: authHeaders(),
      payload: config,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ reloadError: null });
    expect(fs.existsSync(path.join(repoRoot, "config.jsonc"))).toBe(true);
    expect(ctx.store.getSettings()).toMatchObject({
      model:"",
      approvalPolicy: "on-request",
      webSearchMode: "cached",
      cwdPolicy: "restricted",
    });
    expect(fs.existsSync(path.join(repoRoot, ".codex", "skills", "browser", "SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, ".codex", "skills", "always-on", "SKILL.md"))).toBe(true);
    expect((await ctx.app.inject({ method: "GET", url: "/api/browser/status", headers: authHeaders() })).statusCode).toBe(404);
    expect(recordedEventTypes(ctx.store)).toContain("settings.config_updated");
    const readBack = await ctx.app.inject({ method: "GET", url: "/api/config", headers: authHeaders() });
    expect(readBack.json().source).toBe("config.jsonc");
  });




  it("publishes an Auto to Manual change even though the Skill remains enabled", async () => {
    const repoRoot = repoFixture();
    const ctx = createTestApp({ repoRoot });
    contexts.push(ctx);
    const config = nexusConfigSchema.parse({ skills: { overrides: { "always-on": "manual" } } });
    const response = await ctx.app.inject({ method: "PUT", url: "/api/config", headers: authHeaders(), payload: config });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ skillsChanged: true, reloadError: null });
    expect(fs.readFileSync(path.join(repoRoot, ".codex", "skills", "always-on", "agents", "openai.yaml"), "utf8")).toContain("allow_implicit_invocation: false");
  });

  it("skips Context reload when a config change does not alter managed Skill state", async () => {
    const repoRoot = repoFixture();
    const ctx = createTestApp({ repoRoot });
    contexts.push(ctx);
    const config = nexusConfigSchema.parse({
      version: 1,
      server: { port: 19999 },
    });
    const response = await ctx.app.inject({
      method: "PUT",
      url: "/api/config",
      headers: authHeaders(),
      payload: config,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ skillsChanged: false, reload: null, reloadError: null });
    expect(response.json().restartRequired).toContain("server");
  });

  it("applies a Host model change without requesting a provider restart", async () => {
    const repoRoot = repoFixture();
    const config = nexusConfigSchema.parse({});
    writeNexusConfig(path.join(repoRoot, "config.jsonc"), config);
    const ctx = createTestApp({repoRoot});
    contexts.push(ctx);
    config.backends.claude.model = "claude-sonnet-5-6";
    const response = await ctx.app.inject({method:"PUT",url:"/api/config",headers:authHeaders(),payload:config});
    expect(response.json().restartRequired).toEqual([]);
    expect(loadNexusConfig({nexusHome:repoRoot}).config?.backends.claude.model).toBe("claude-sonnet-5-6");
  });

  it("updates runtime and automation settings without overwriting a pending provider policy", async () => {
    const repoRoot = repoFixture();
    writeNexusConfig(path.join(repoRoot, "config.jsonc"), nexusConfigSchema.parse({
      version: 1, backends:{codex:{approvalPolicy:"on-request"}}
    }));
    const ctx = createTestApp({ repoRoot });
    contexts.push(ctx);
    ctx.store.updateSettings({...ctx.store.getSettings(),approvalPolicy:"never"});

    const automation = ctx.store.getAutomationSettings();
    expect((await ctx.app.inject({
      method: "PUT",
      url: "/api/automation/settings",
      headers: authHeaders(),
      payload: { ...automation, cronEnabled: false },
    })).statusCode).toBe(200);
    let config = loadNexusConfig({ nexusHome: repoRoot }).config!;
    expect(config.features.cron).toBe(false);

    const heartbeat = ctx.store.getHeartbeatSettings();
    expect((await ctx.app.inject({
      method: "PUT",
      url: "/api/heartbeat/settings",
      headers: authHeaders(),
      payload: { ...heartbeat, enabled: true },
    })).statusCode).toBe(200);
    config = loadNexusConfig({ nexusHome: repoRoot }).config!;
    expect(config.features.heartbeat).toBe(true);

    const settings = ctx.store.getSettings();
    expect((await ctx.app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: authHeaders(),
      payload: {
        model: settings.model,
        webSearchMode: settings.webSearchMode,
        cwdPolicy: settings.cwdPolicy,
      },
    })).statusCode).toBe(200);
    config = loadNexusConfig({ nexusHome: repoRoot }).config!;
    expect(config.backends.codex.model).toBe(settings.model);
    expect(config.backends.codex.approvalPolicy).toBe("on-request");
    expect(ctx.store.getSettings().approvalPolicy).toBe("never");
    expect(config.security).toMatchObject({
      webSearchMode: settings.webSearchMode,
      cwdPolicy: settings.cwdPolicy,
    });
  });

  it("omits retired routes and preserves the canonical Automation boundary", async () => {
    const repoRoot = repoFixture();
    const config = nexusConfigSchema.parse({
      version: 1,
      features: {
        cron: false,
        browser: false,
      },
    });
    writeNexusConfig(path.join(repoRoot, "config.jsonc"), config);
    const ctx = createTestApp({ repoRoot });
    contexts.push(ctx);
    expect((await ctx.app.inject({ method: "GET", url: "/" })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "GET", url: "/todos/" })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "GET", url: "/api/todos/projects", headers: authHeaders() })).statusCode).toBe(404);
    expect((await ctx.app.inject({method:"GET",url:"/api/cron/jobs",headers:authHeaders()})).statusCode).toBe(404);
    expect((await ctx.app.inject({method:"GET",url:"/api/cron/status",headers:authHeaders()})).statusCode).toBe(404);
    expect((await ctx.app.inject({method:"GET",url:"/api/automation/definitions",headers:authHeaders()})).statusCode).toBe(503);
    const live=await ctx.app.inject({method:"GET",url:"/api/system/activity?mode=live",headers:authHeaders()});
    expect(live.json().cronEnabled).toBe(false);
    expect((await ctx.app.inject({ method: "GET", url: "/api/browser/status", headers: authHeaders() })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "GET", url: "/api/channels/discord/whoami", headers: authHeaders() })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "POST", url: "/api/providers/discord/events", payload: {} })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "GET", url: "/api/config", headers: authHeaders() })).statusCode).toBe(200);
  });

  it("rejects retired feature flags on new configuration writes", async () => {
    const repoRoot = repoFixture();
    const ctx = createTestApp({ repoRoot });
    contexts.push(ctx);
    const invalid = { ...nexusConfigSchema.parse({}), features: { cron: false, globalReview: true } };
    const response = await ctx.app.inject({
      method: "PUT",
      url: "/api/config",
      headers: authHeaders(),
      payload: invalid,
    });
    expect(response.statusCode).toBe(400);

  });
});
