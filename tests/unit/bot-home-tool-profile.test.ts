import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StdioAppServerClient } from "../../src/backends/appserver/client.js";
import type { BackendMessageInput, SessionTurnOverrides } from "../../src/backends/contract.js";
import { ClaudeCliClient } from "../../src/backends/claude/client.js";
import { OpencodeClient } from "../../src/backends/opencode/client.js";
import { allowsUnrestrictedExecution } from "../../src/backends/opencode/permission-rules.js";
import type { AgentBackendPort } from "../../src/backends/port.js";
import { BotAgentService } from "../../src/bots/agent-service.js";
import {
  getBotHomeToolCapabilities,
  normalizeBotHomeToolProfile,
  resolveBotHomeToolOverrides,
  serializeBotHomeToolProfile
} from "../../src/bots/home-tool-profile.js";
import { BotService } from "../../src/bots/service.js";
import { createBackendConversationForwarder } from "../../src/conversations/backend-forwarder.js";
import { ConversationService } from "../../src/conversations/service.js";
import { registerBotRoutes } from "../../src/server/http/routes/bot-routes.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { TEST_MIGRATIONS } from "../helpers/migrations.js";

const WS = "default";
const roots: string[] = [];

function tempDir(prefix = "nexus-bot-profile-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("Bot homeToolProfile migration, validation, projection, and backend wiring", () => {
  it("migrates existing pre-059 databases cleanly with null -> standard default and enforces valid JSON", () => {
    const dir = tempDir();
    const dbPath = path.join(dir, "legacy.sqlite");
    const pre059 = TEST_MIGRATIONS.filter((migration) => migration.name < "059_");
    const m059 = TEST_MIGRATIONS.find((migration) => migration.name === "059_bot_home_tool_profile.sql");
    expect(m059).toBeDefined();

    const store = new SqliteStore(dbPath);
    const rawDb = new DatabaseSync(dbPath);
    try {
      store.applyMigrations(pre059);
      rawDb
        .prepare("INSERT INTO bots(id,workspace_id,slug,name,is_leader,status) VALUES(?,?,?,?,1,'active')")
        .run("bot_legacy", WS, "leader", "Nex");

      const applied = store.applyMigrations([m059!]);
      expect(applied.applied).toEqual(["059_bot_home_tool_profile.sql"]);
      // The repository reads the current schema.
      store.applyMigrations(TEST_MIGRATIONS);

      const bot = store.bots.getBot(WS, "bot_legacy");
      expect(bot).not.toBeNull();
      expect(bot!.homeToolProfile).toEqual({ profile: "standard" });

      const rawColumn = rawDb
        .prepare("SELECT home_tool_profile_json AS raw FROM bots WHERE id=?")
        .get("bot_legacy") as { raw: string | null };
      expect(rawColumn.raw).toBeNull();

      expect(() =>
        rawDb
          .prepare("UPDATE bots SET home_tool_profile_json = ? WHERE id = ?")
          .run("{not-json", "bot_legacy")
      ).toThrow();
    } finally {
      rawDb.close();
      store.close();
    }
  });

  it("normalizes and validates homeToolProfile inputs and rejects malformed values", () => {
    expect(normalizeBotHomeToolProfile(null)).toEqual({ profile: "standard" });
    expect(serializeBotHomeToolProfile(null)).toBeNull();
    expect(serializeBotHomeToolProfile({ profile: "standard" })).toBeNull();
    expect(
      normalizeBotHomeToolProfile({
        profile: "orchestrator",
        mcp: { allow: ["docs", "docs"], deny: [] },
        skills: { allow: ["nexus-bots", "nexus-bots"] }
      })
    ).toEqual({
      profile: "orchestrator",
      mcp: { allow: ["docs"] },
      skills: { allow: ["nexus-bots"] }
    });

    for (const invalid of [
      { profile: "minimal" },
      { profile: "orchestrator", unknownKey: true },
      { profile: "orchestrator", mcp: { allow: ["--strict"] } },
      { profile: "orchestrator", mcp: { deny: ["../escape"] } },
      { profile: "orchestrator", skills: { allow: ["constructor"] } },
      { profile: "orchestrator", mcp: { allow: ["bad name with spaces"] } }
    ]) {
      expect(() => normalizeBotHomeToolProfile(invalid as never)).toThrow("invalid_bot_request");
    }
  });

  it("reports honest per-backend capabilities for Bot Home tool profiles", () => {
    const capabilities = getBotHomeToolCapabilities("codex");
    expect(capabilities.homeBackend).toBe("codex");
    expect(capabilities.backends.claude).toMatchObject({
      backend: "claude",
      mcpControl: "full",
      skillControl: "partial",
      appliesOn: "next_turn"
    });
    expect(capabilities.backends.codex).toMatchObject({
      backend: "codex",
      mcpControl: "per_server",
      skillControl: "full",
      appliesOn: "next_session"
    });
    expect(capabilities.backends.codex.note).toContain("features.apps");
    expect(capabilities.backends.antigravity).toMatchObject({
      backend: "antigravity",
      mcpControl: "partial",
      skillControl: "partial",
      appliesOn: "next_session"
    });
    expect(capabilities.backends.opencode).toMatchObject({
      backend: "opencode",
      mcpControl: "per_server",
      skillControl: "full",
      appliesOn: "next_session"
    });
  });

  it("keeps standard default completely inert and projects isolated overrides per backend", () => {
    const root = tempDir();
    const nexusHome = path.join(root, "nexus-home");
    const claudeHome = path.join(root, "claude-home");
    const codexHome = path.join(root, "codex-home");
    const opencodeHome = path.join(root, "opencode-home");
    fs.mkdirSync(nexusHome, { recursive: true });
    fs.mkdirSync(path.join(claudeHome, "skills", "shared-skill"), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(opencodeHome, { recursive: true });

    const claudeSkillFile = path.join(claudeHome, "skills", "shared-skill", "SKILL.md");
    fs.writeFileSync(claudeSkillFile, "# Shared skill\n");
    const claudeNativeConfig = path.join(claudeHome, ".claude.json");
    const claudeBefore = JSON.stringify({
      mcpServers: {
        alpha: { type: "http", url: "https://alpha.example/mcp" },
        beta: { type: "http", url: "https://beta.example/mcp" }
      }
    });
    fs.writeFileSync(claudeNativeConfig, claudeBefore);
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `[mcp_servers.alpha]\nurl = "https://alpha.example/mcp"\n[mcp_servers.beta]\nurl = "https://beta.example/mcp"\n`
    );
    fs.writeFileSync(
      path.join(opencodeHome, "opencode.json"),
      JSON.stringify({
        mcp: {
          servers: {
            "alpha-srv": { type: "remote", url: "https://alpha.example/mcp" },
            beta: { type: "remote", url: "https://beta.example/mcp" }
          }
        }
      })
    );

    const homes = { claude: claudeHome, codex: codexHome, opencode: opencodeHome };
    const sharedAntigravity = () => [{ name: "alpha" }, { name: "beta" }];

    // Default "standard" produces no overrides and creates no runtime/bot-profiles files.
    for (const backend of ["claude", "codex", "antigravity", "opencode"] as const) {
      expect(
        resolveBotHomeToolOverrides({
          bot: { slug: "ops-bot", homeToolProfile: { profile: "standard" } },
          backend,
          nexusHome,
          homes,
          antigravitySharedMcpServers: sharedAntigravity
        })
      ).toBeUndefined();
    }
    expect(fs.existsSync(path.join(nexusHome, "runtime", "bot-profiles"))).toBe(false);

    // Claude orchestrator default: projects isolated empty mcpServers config under runtime/bot-profiles without touching native or published files.
    const claudeOrchestrator = resolveBotHomeToolOverrides({
      bot: { slug: "ops-bot", homeToolProfile: { profile: "orchestrator" } },
      backend: "claude",
      nexusHome,
      homes
    });
    const projectedFile = path.join(nexusHome, "runtime", "bot-profiles", "ops-bot", "claude-mcp.json");
    expect(claudeOrchestrator).toEqual({
      skills: { allow: ["nexus-bots"] },
      mcp: {
        strictConfig: true,
        configPaths: [projectedFile],
        disallowedTools: ["mcp__claude_ai_*"]
      }
    });
    expect(JSON.parse(fs.readFileSync(projectedFile, "utf8"))).toEqual({ mcpServers: {} });
    expect(fs.readFileSync(claudeNativeConfig, "utf8")).toBe(claudeBefore);
    expect(fs.readFileSync(claudeSkillFile, "utf8")).toBe("# Shared skill\n");

    // Claude orchestrator with explicit allowlist + deny.
    const claudeFiltered = resolveBotHomeToolOverrides({
      bot: { slug: "ops-bot", homeToolProfile: { profile: "orchestrator", mcp: { allow: ["alpha", "beta"], deny: ["beta"] } } },
      backend: "claude",
      nexusHome,
      homes
    });
    expect(claudeFiltered?.mcp?.disallowedTools).toEqual(["mcp__claude_ai_*", "mcp__beta__*"]);
    expect(JSON.parse(fs.readFileSync(projectedFile, "utf8"))).toEqual({
      mcpServers: { alpha: { type: "http", url: "https://alpha.example/mcp" } }
    });

    // Antigravity: orchestrator allows none; standard + deny filters shared servers.
    expect(
      resolveBotHomeToolOverrides({
        bot: { slug: "ops-bot", homeToolProfile: { profile: "orchestrator" } },
        backend: "antigravity",
        nexusHome,
        homes,
        antigravitySharedMcpServers: sharedAntigravity
      })
    ).toEqual({ mcp: { allowedServers: [] } });
    expect(
      resolveBotHomeToolOverrides({
        bot: { slug: "ops-bot", homeToolProfile: { profile: "standard", mcp: { deny: ["beta"] } } },
        backend: "antigravity",
        nexusHome,
        homes,
        antigravitySharedMcpServers: sharedAntigravity
      })
    ).toEqual({ mcp: { allowedServers: ["alpha"] } });

    // Codex: orchestrator disables all configured servers; allowlist disables only excluded ones.
    expect(
      resolveBotHomeToolOverrides({
        bot: { slug: "ops-bot", homeToolProfile: { profile: "orchestrator" } },
        backend: "codex",
        nexusHome,
        homes
      })
    ).toEqual({ skills: { allow: ["nexus-bots"] }, mcp: { disabledServers: ["alpha", "beta"] } });
    expect(
      resolveBotHomeToolOverrides({
        bot: { slug: "ops-bot", homeToolProfile: { profile: "orchestrator", mcp: { allow: ["alpha"] } } },
        backend: "codex",
        nexusHome,
        homes
      })
    ).toEqual({ skills: { allow: ["nexus-bots"] }, mcp: { disabledServers: ["beta"] } });

    // OpenCode: orchestrator denies skills except nexus-bots and denies excluded MCP tool prefixes without restricting shell/edit/external_directory.
    const opencodeOverrides = resolveBotHomeToolOverrides({
      bot: { slug: "ops-bot", homeToolProfile: { profile: "orchestrator", mcp: { allow: ["beta"] } } },
      backend: "opencode",
      nexusHome,
      homes
    });
    expect(opencodeOverrides?.opencodePermissions).toEqual([
      { action: "skill", resource: "*", effect: "deny" },
      { action: "skill", resource: "nexus-bots", effect: "allow" },
      { action: "alpha-srv_*", resource: "*", effect: "deny" },
      { action: "alpha_srv_*", resource: "*", effect: "deny" }
    ]);
    expect(
      allowsUnrestrictedExecution([
        { action: "*", resource: "*", effect: "allow" },
        ...(opencodeOverrides?.opencodePermissions ?? [])
      ])
    ).toBe(true);
  });

  it("wires Codex thread/start config for disabledServers without affecting other threads", async () => {
    const client = new StdioAppServerClient({ command: "unused", args: [] });
    const internals = client as unknown as {
      ensureStarted: () => Promise<void>;
      request: (method: string, params: unknown) => Promise<unknown>;
    };
    internals.ensureStarted = vi.fn(async () => {});
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let threadSeq = 0;
    internals.request = vi.fn(async (method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      if (method === "thread/start") return { thread: { id: `codex-thread-${++threadSeq}` } };
      if (method === "turn/start") return { turn: { id: `codex-turn-${threadSeq}` } };
      return {};
    });

    try {
      await expect(
        client.sendUserMessage({
          workspaceId: WS,
          conversationId: "conv-bad",
          message: "hi",
          overrides: { mcp: { disabledServers: ["bad.name"] } }
        })
      ).rejects.toThrow("invalid codex MCP override disabledServers");
      expect(rpcCalls).toHaveLength(0);

      await client.sendUserMessage({
        workspaceId: WS,
        conversationId: "conv-home",
        message: "home turn",
        overrides: { mcp: { disabledServers: ["alpha", "beta", "alpha"] } }
      });
      await client.sendUserMessage({
        workspaceId: WS,
        conversationId: "conv-work",
        message: "work turn"
      });

      const starts = rpcCalls.filter((call) => call.method === "thread/start").map((call) => call.params);
      expect(starts).toEqual([
        {
          config: {
            mcp_servers: {
              alpha: { enabled: false },
              beta: { enabled: false }
            }
          }
        },
        {}
      ]);
    } finally {
      await client.close();
    }
  });

  it("sends Codex Skill exclusions on new sessions and again when a session is reloaded", async () => {
    const client = new StdioAppServerClient({ command: "unused", args: [] });
    const internals = client as unknown as {
      ensureStarted: () => Promise<void>;
      request: (method: string, params: unknown) => Promise<unknown>;
    };
    internals.ensureStarted = vi.fn(async () => {});
    const rpcCalls: Array<{ method: string; params: any }> = [];
    const skill = (name: string, enabled = true) =>
      ({ name, description: "", path: `/skills/${name}/SKILL.md`, scope: "user", enabled });
    internals.request = vi.fn(async (method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      if (method === "skills/list") {
        return { data: [{ cwd: "/bot", errors: [], skills: [skill("nexus-bots"), skill("other"), skill("user-off", false)] }] };
      }
      if (method === "thread/start" || method === "thread/resume") return { thread: { id: "codex-thread-1" } };
      if (method === "turn/start") return { turn: { id: "codex-turn-1" } };
      return {};
    });
    const overrides: SessionTurnOverrides = { cwd: "/bot", skills: { allow: ["nexus-bots", "user-off"] } };
    const expected = { skills: { config: [
      { path: "/skills/other/SKILL.md", enabled: false },
      { path: "/skills/user-off/SKILL.md", enabled: false }
    ] } };
    try {
      await client.sendUserMessage({ workspaceId: WS, conversationId: "conv-home", message: "hi", overrides });
      await client.resumeConversation({ workspaceId: WS, conversationId: "conv-home", overrides });
      expect(rpcCalls.find(({ method }) => method === "thread/start")?.params.config).toEqual(expected);
      expect(rpcCalls.find(({ method }) => method === "thread/resume")?.params.config).toEqual(expected);
    } finally {
      await client.close();
    }
  });

  it("turns excluded Claude Skills off through --settings", async () => {
    const client = new ClaudeCliClient({ command: "unused", cwd: "/tmp" } as never);
    const internals = client as unknown as {
      disabledSkills: (filter: SessionTurnOverrides["skills"], cwd: string) => Promise<string[]>;
      buildArgs: (input: { model: null; threadId: string; resume: boolean; disabledSkills: string[] }) => string[];
    };
    const list = vi.spyOn(client, "listRuntimeSkills").mockResolvedValue(
      ["nexus-bots", "other", "update-config"].map((name) => ({ name, description: "" })));
    await expect(internals.disabledSkills({ deny: ["other"] }, "/tmp")).resolves.toEqual(["other"]);
    expect(list).not.toHaveBeenCalled();
    const disabled = await internals.disabledSkills({ allow: ["nexus-bots"] }, "/tmp");
    expect(disabled).toEqual(["other", "update-config"]);
    const args = internals.buildArgs({ model: null, threadId: "t", resume: false, disabledSkills: disabled });
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({ skillOverrides: { other: "off", "update-config": "off" } });
    list.mockRejectedValue(new Error("probe failed"));
    await expect(internals.disabledSkills({ allow: [] }, "/elsewhere")).rejects.toThrow("claude skill list unavailable");
  });

  it("narrows Antigravity Bot Home tools with a cwd plugin and skills.json, and removes only its own files", () => {
    const nexusHome = tempDir();
    const home = tempDir();
    const botHome = tempDir();
    const userRoot = path.join(nexusHome, "user");
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    const published = path.join(home, "config", "plugins", "nexus-interactive");
    write(path.join(published, ".nexus-owner"), userRoot + "\n");
    write(path.join(published, "plugin.json"), "{}");
    write(path.join(published, "rules", "AGENTS.md"), "rules");
    for (const name of ["nexus-bots", "other"]) write(path.join(published, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
    write(path.join(published, "mcp_config.json"), JSON.stringify({ mcpServers: { kept: { command: "a" }, dropped: { command: "b" } } }));
    write(path.join(home, ".agents", "skills", "personal", "SKILL.md"), "---\nname: personal\n---\n");
    const resolve = (homeToolProfile: Parameters<typeof resolveBotHomeToolOverrides>[0]["bot"]["homeToolProfile"]) =>
      resolveBotHomeToolOverrides({
        bot: { slug: "ops-bot", homeToolProfile }, backend: "antigravity", nexusHome,
        homes: { codex: "", claude: "", opencode: "" },
        antigravity: { botHome, home, userRoot }
      });
    const plugin = path.join(botHome, ".agents", "plugins", "nexus-interactive");
    const skillsJson = path.join(botHome, ".agents", "skills.json");
    const own = path.join(botHome, ".agents", "skills", "bot-procedure", "SKILL.md");
    write(own, "---\nname: bot-procedure\n---\n");

    resolve({ profile: "orchestrator", mcp: { allow: ["kept"] } });
    expect(fs.readdirSync(path.join(plugin, "skills"))).toEqual(["nexus-bots"]);
    expect(fs.readFileSync(path.join(plugin, "rules", "AGENTS.md"), "utf8")).toBe("rules");
    expect(JSON.parse(fs.readFileSync(path.join(plugin, "mcp_config.json"), "utf8"))).toEqual({ mcpServers: { kept: { command: "a" } } });
    expect(JSON.parse(fs.readFileSync(skillsJson, "utf8"))).toEqual({ exclude: ["other", "personal"] });
    expect(fs.readdirSync(path.join(botHome, ".agents")).filter((name) => name.startsWith(".nexus-plugin-"))).toEqual([]);

    resolve({ profile: "orchestrator" });
    expect(fs.existsSync(path.join(plugin, "mcp_config.json"))).toBe(false);

    resolve({ profile: "standard" });
    expect(fs.existsSync(plugin)).toBe(false);
    expect(fs.existsSync(skillsJson)).toBe(false);

    write(own, "---\nname: nexus-bots\n---\n");
    expect(() => resolve({ profile: "orchestrator" })).toThrow("Rename Bot Skills");
    expect(() => resolve({ profile: "standard" })).toThrow("Rename Bot Skills");
    write(own, "---\nname: bot-procedure\n---\n");
    write(skillsJson, "{}");
    resolve({ profile: "standard" });
    expect(fs.readFileSync(skillsJson, "utf8")).toBe("{}");
    expect(() => resolve({ profile: "orchestrator" })).toThrow("bot_home_tools_conflict");
  });

  it("wires OpenCode session creation permissions without affecting other sessions", async () => {
    const bindings = new Map<string, { threadId: string; directory?: string }>();
    const client = new OpencodeClient({
      command: "unused",
      args: [],
      cwd: "/tmp",
      env: {},
      resolveSessionBinding: ({ conversationId }) => bindings.get(conversationId) ?? null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: ({ conversationId, threadId, directory }) => {
        bindings.set(conversationId, { threadId, ...(directory ? { directory } : {}) });
      },
      forgetSessionBinding: ({ conversationId }) => {
        bindings.delete(conversationId);
      },
      onStreamEvent: () => {},
      onLifecycleEvent: () => {}
    });
    const internals = client as unknown as {
      ensureStarted: () => Promise<void>;
      request: (pathname: string, input: { method: string; json?: unknown }) => Promise<unknown>;
      executePrompt: (args: { sessionId: string; turnId: string }) => Promise<{ threadId: string; turnId: string }>;
    };
    internals.ensureStarted = vi.fn(async () => {});
    const sessionCreates: unknown[] = [];
    let sessionSeq = 0;
    internals.request = vi.fn(async (pathname: string, input: { method: string; json?: unknown }) => {
      if (pathname === "/session" && input.method === "POST") {
        sessionCreates.push(input.json);
        return { id: `ses_${++sessionSeq}`, location: { directory: "/tmp" } };
      }
      return {};
    });
    internals.executePrompt = vi.fn(async ({ sessionId, turnId }) => ({ threadId: sessionId, turnId }));

    try {
      await expect(
        client.sendUserMessage({
          workspaceId: WS,
          conversationId: "conv-bad",
          message: "hi",
          overrides: { opencodePermissions: [{ action: " ", resource: "*", effect: "deny" }] }
        })
      ).rejects.toThrow("invalid opencode session permission override");
      expect(sessionCreates).toHaveLength(0);

      await client.sendUserMessage({
        workspaceId: WS,
        conversationId: "conv-home",
        message: "home turn",
        overrides: {
          opencodePermissions: [
            { action: "skill", resource: "*", effect: "deny" },
            { action: "skill", resource: "nexus-bots", effect: "allow" }
          ]
        }
      });
      await client.sendUserMessage({
        workspaceId: WS,
        conversationId: "conv-work",
        message: "work turn"
      });

      expect(sessionCreates).toEqual([
        {
          location: { directory: "/tmp" },
          agent: "build",
          permissions: [
            { action: "skill", resource: "*", effect: "deny" },
            { action: "skill", resource: "nexus-bots", effect: "allow" }
          ]
        },
        {
          location: { directory: "/tmp" },
          agent: "build"
        }
      ]);
    } finally {
      await client.close();
    }
  });

  it("applies homeToolProfile only on Bot Home turns, never on Work Threads, and exposes GET/PATCH Bot API", async () => {
    const dir = tempDir();
    const contextHome = path.join(dir, "context");
    const nexusHome = path.join(dir, "nexus");
    const codexHome = path.join(dir, "codex");
    fs.mkdirSync(contextHome, { recursive: true });
    fs.mkdirSync(nexusHome, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "config.toml"), `[mcp_servers.alpha]\nurl = "https://alpha.example/mcp"\n`);

    const store = new SqliteStore(path.join(dir, "app.sqlite"));
    store.applyMigrations(TEST_MIGRATIONS);

    const dispatched: Array<{ conversationId: string; overrides?: SessionTurnOverrides }> = [];
    const fakeAgent: AgentBackendPort = {
      kind: "codex",
      sendUserMessage: async (input: BackendMessageInput) => {
        dispatched.push({ conversationId: input.conversationId, ...(input.overrides ? { overrides: input.overrides } : {}) });
        return { threadId: `native-${input.conversationId}`, turnId: `turn-${dispatched.length}` };
      },
      resumeConversation: async ({ conversationId }) => ({ threadId: `native-${conversationId}` }),
      waitUntilThreadIdle: async () => {},
      submitApproval: async () => {},
      listModels: async () => ({
        data: [{ id: "gpt-test", model: "gpt-test", displayName: "GPT Test", description: "Fixture model", isDefault: true }],
        nextCursor: null
      }),
      listConfiguredBackends: () => ["codex"],
      close: async () => {}
    };

    const forward = createBackendConversationForwarder({
      store,
      appServerClient: fakeAgent,
      resolveBackendForConversation: () => "codex",
      getExistingBackendSessionForConversation: () => null,
      hasCompleteBackendSessionBinding: () => true,
      isRecoverableBackendSessionError: () => false,
      resolveBotHomeToolOverrides: ({ botId, backend }) => {
        const bot = store.bots.getBot(WS, botId);
        if (!bot || bot.status === "deleted") return undefined;
        return resolveBotHomeToolOverrides({
          bot,
          backend,
          nexusHome,
          homes: { codex: codexHome, claude: path.join(dir, "claude"), opencode: path.join(dir, "opencode") }
        });
      },
      scheduleMonitoringTurnExecution: () => {},
      logSystemEvent: () => {}
    });

    const conversations = new ConversationService({ store, workspaceId: WS, contextHome, forward });
    const botService = new BotService({
      store,
      workspaceId: WS,
      contextHome,
      conversations,
      resolveHomeBackend: () => "codex"
    });
    const agentService = new BotAgentService({
      store,
      workspaceId: WS,
      bots: botService,
      conversations,
      contextHome,
      resolveBackend: () => "codex"
    });

    const app = Fastify();
    registerBotRoutes(app, {
      service: botService,
      agent: agentService,
      notifyChanged: () => {},
      kickWakes: () => {}
    });

    try {
      const leader = botService.ensureLeaderBot();
      const homeId = leader.homeConversationId!;
      const workThread = store.conversations.createThread({
        workspaceId: WS,
        conversationId: "conv_work_1",
        origin: "system",
        title: "Work Thread",
        bot: { id: leader.id, role: "work" }
      });
      const normalThread = store.conversations.createThread({
        workspaceId: WS,
        conversationId: "conv_normal_1",
        origin: "human",
        title: "Ordinary Thread"
      });

      // GET /api/bots/:id returns default "standard" profile and honest capability report.
      const initialGet = await app.inject({ method: "GET", url: `/api/bots/${leader.id}` });
      expect(initialGet.statusCode).toBe(200);
      expect(initialGet.json()).toMatchObject({
        bot: { id: leader.id, homeToolProfile: { profile: "standard" } },
        homeToolCapabilities: {
          homeBackend: "codex",
          backends: {
            claude: { mcpControl: "full", skillControl: "partial" },
            codex: { mcpControl: "per_server", skillControl: "full" },
            antigravity: { mcpControl: "partial", skillControl: "partial" },
            opencode: { mcpControl: "per_server", skillControl: "full" }
          }
        }
      });

      // PATCH /api/bots/:id rejects invalid homeToolProfile with 400.
      const badPatch = await app.inject({
        method: "PATCH",
        url: `/api/bots/${leader.id}`,
        payload: { expectedRevision: leader.revision, homeToolProfile: { profile: "orchestrator", mcp: { allow: ["--bad"] } } }
      });
      expect(badPatch.statusCode).toBe(400);

      // PATCH /api/bots/:id saves orchestrator profile and returns read-back + capabilities.
      const savePatch = await app.inject({
        method: "PATCH",
        url: `/api/bots/${leader.id}`,
        payload: { expectedRevision: leader.revision, homeToolProfile: { profile: "orchestrator" } }
      });
      expect(savePatch.statusCode).toBe(200);
      expect(savePatch.json()).toMatchObject({
        bot: { id: leader.id, homeToolProfile: { profile: "orchestrator" } },
        homeToolCapabilities: { homeBackend: "codex" }
      });

      // Forwarding to Bot Home applies overrides; Work Thread and ordinary Thread do NOT inherit them.
      await forward({ conversationId: homeId, message: "check home", origin: "human", backend: "codex" });
      await forward({ conversationId: workThread.conversationId, message: "do work", origin: "system", backend: "codex" });
      await forward({ conversationId: normalThread.conversationId, message: "ordinary", origin: "human", backend: "codex" });

      expect(dispatched).toEqual([
        { conversationId: homeId, overrides: { mcp: { disabledServers: ["alpha"] }, skills: { allow: ["nexus-bots"] } } },
        { conversationId: workThread.conversationId },
        { conversationId: normalThread.conversationId }
      ]);

      // PATCH with null resets back to default standard profile.
      const savedRevision = savePatch.json().bot.revision as number;
      const resetPatch = await app.inject({
        method: "PATCH",
        url: `/api/bots/${leader.id}`,
        payload: { expectedRevision: savedRevision, homeToolProfile: null }
      });
      expect(resetPatch.statusCode).toBe(200);
      expect(resetPatch.json().bot.homeToolProfile).toEqual({ profile: "standard" });

      dispatched.length = 0;
      await forward({ conversationId: homeId, message: "home after reset", origin: "human", backend: "codex" });
      expect(dispatched).toEqual([{ conversationId: homeId }]);
    } finally {
      await app.close();
      store.close();
    }
  });
});
