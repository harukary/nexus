import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StdioAppServerClient } from "../../src/backends/appserver/client.js";
import type { BackendMessageInput, SessionTurnOverrides } from "../../src/backends/contract.js";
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
      skillControl: "unsupported",
      appliesOn: "next_turn"
    });
    expect(capabilities.backends.codex).toMatchObject({
      backend: "codex",
      mcpControl: "per_server",
      skillControl: "unsupported",
      appliesOn: "next_session"
    });
    expect(capabilities.backends.codex.note).toContain("features.apps");
    expect(capabilities.backends.antigravity).toMatchObject({
      backend: "antigravity",
      mcpControl: "shared_only",
      skillControl: "unsupported",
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
    ).toEqual({ mcp: { disabledServers: ["alpha", "beta"] } });
    expect(
      resolveBotHomeToolOverrides({
        bot: { slug: "ops-bot", homeToolProfile: { profile: "orchestrator", mcp: { allow: ["alpha"] } } },
        backend: "codex",
        nexusHome,
        homes
      })
    ).toEqual({ mcp: { disabledServers: ["beta"] } });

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
            claude: { mcpControl: "full", skillControl: "unsupported" },
            codex: { mcpControl: "per_server", skillControl: "unsupported" },
            antigravity: { mcpControl: "shared_only", skillControl: "unsupported" },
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
        { conversationId: homeId, overrides: { mcp: { disabledServers: ["alpha"] } } },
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
