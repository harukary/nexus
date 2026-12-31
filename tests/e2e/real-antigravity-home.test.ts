import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { AntigravityClient } from "../../src/backends/antigravity/client.js";
import { migrateAntigravityHome } from "../../src/backends/antigravity/legacy-home.js";
import { projectAntigravityHomeTools } from "../../src/bots/antigravity-home-tools.js";
import { antigravityCliArgs } from "../../src/config/paths.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

it.skipIf(process.env.REAL_ANTIGRAVITY_HOME_E2E !== "1")(
  "resumes copied native history and loads only Nexus and project context with a local model",
  async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-agy-isolation-")));
    const osHome = path.join(root, "os");
    const nexusHome = path.join(root, "nexus");
    const legacy = path.join(osHome, ".gemini");
    const target = path.join(nexusHome, ".gemini");
    const cwd = path.join(osHome, "workspace");
    const userRoot = path.join(nexusHome, "user");
    const sqlitePath = path.join(nexusHome, "state.sqlite");
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    for (const home of [legacy, target]) {
      write(path.join(home, "antigravity-cli", "settings.json"), JSON.stringify({
        modelProvider: "gemini", trustedWorkspaces: [cwd]
      }));
    }
    const skill = (dir: string, name: string, marker: string) =>
      write(path.join(dir, name, "SKILL.md"), "---\nname: " + name + "\ndescription: " + marker + "\n---\n" + marker);
    write(path.join(cwd, "AGENTS.md"), "NEXUS_FIXTURE_PROJECT_RULE");
    skill(path.join(osHome, ".agents", "skills"), "standalone-home", "NEXUS_FIXTURE_HOME_SKILL");
    skill(path.join(legacy, "config", "skills"), "standalone-global", "NEXUS_FIXTURE_LEGACY_SKILL");
    const plugin = path.join(legacy, "config", "plugins", "legacy-plugin");
    write(path.join(plugin, "plugin.json"), JSON.stringify({
      name: "legacy-plugin", displayName: "Fixture Plugin", description: "Local fixture plugin", version: "1.0.0"
    }));
    write(path.join(plugin, "rules", "AGENTS.md"), "NEXUS_FIXTURE_STANDALONE_RULE");
    skill(path.join(plugin, "skills"), "legacy-plugin-skill", "NEXUS_FIXTURE_PLUGIN_SKILL");
    const mcpScript = path.join(root, "mcp.mjs");
    write(mcpScript, String.raw`
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : method === "tools/list"
            ? { tools: [{ name: "legacy_probe", description: "NEXUS_FIXTURE_LEGACY_MCP", inputSchema: { type: "object" } }] }
            : {};
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      }
    `);
    write(path.join(legacy, "config", "mcp_config.json"), JSON.stringify({
      mcpServers: { legacy: { command: process.execPath, args: [mcpScript] } }
    }));

    skill(path.join(target, "config", "skills"), "nexus-shared", "NEXUS_FIXTURE_NEXUS_SKILL");
    skill(path.join(target, "config", "skills"), "excluded-shared", "NEXUS_FIXTURE_EXCLUDED_SKILL");
    skill(path.join(cwd, ".agents", "skills"), "project-skill", "NEXUS_FIXTURE_PROJECT_SKILL");
    const requests: string[] = [];
    const server = http.createServer(async (req, res) => {
      const url = req.url?.split("?")[0] ?? "";
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, {"Content-Type": "application/json"}).end(JSON.stringify({
          models: [{ name: "models/gemini-3.6-flash", displayName: "Fixture", supportedGenerationMethods: ["generateContent", "streamGenerateContent"] }]
        }));
        return;
      }
      if (req.method !== "POST" || !url.match(/:(streamGenerateContent|generateContent)$/)) {
        res.writeHead(404).end();
        return;
      }
      let input = "";
      for await (const chunk of req) input += chunk;
      requests.push(input);
      const output = JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "NEXUS_FIXTURE_REPLY" }] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 6, totalTokenCount: 48 },
        modelVersion: "fixture"
      });
      if (url.endsWith(":streamGenerateContent")) {
        res.writeHead(200, {"Content-Type": "text/event-stream"}).end("data: " + output + "\n\n");
      } else {
        res.writeHead(200, {"Content-Type": "application/json"}).end(output);
      }
    });
    const store = new SqliteStore(sqlitePath);
    const clients: AntigravityClient[] = [];
    try {
      applyTestMigrations(store);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fixture server unavailable");
      const env = {
        PATH: process.env.PATH, HOME: osHome, USER: "fixture", GEMINI_API_KEY: "local-fixture-only",
        GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + address.port,
        HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1",
        ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost"
      };
      const command = process.env.ANTIGRAVITY_COMMAND ?? "agy";
      const listMcp = async (home: string) => {
        const result = await promisify(execFile)(command, antigravityCliArgs(home, ["mcp", "list"]), { cwd, env, timeout: 10_000 });
        return result.stdout;
      };
      expect(await listMcp(osHome)).toContain("legacy");
      expect(await listMcp(nexusHome)).not.toContain("legacy");
      const createClient = (home: string) => {
        const client = new AntigravityClient({
          command, cwd, env, nexusHome: home, sessions: store,
          settings: () => ({ approvalPolicy: "on-request", terminalSandbox: false }),
          onEvent: () => {}, onApprovalRequest: async () => { throw new Error("Unexpected permission request"); }
        });
        clients.push(client);
        return client;
      };
      const conversation = { workspaceId: "default", conversationId: "fixture", origin: "human" as const };
      const old = createClient(osHome);
      const first = await old.sendUserMessage({ ...conversation, message: "NEXUS_FIXTURE_OLD_MESSAGE" });
      await old.waitUntilThreadIdle({ ...first, workspaceId: conversation.workspaceId, timeoutMs: 20_000 });
      await old.close();
      const legacyRequest = requests.join("\n");
      for (const marker of ["LEGACY_SKILL", "HOME_SKILL", "STANDALONE_RULE", "PLUGIN_SKILL"]) {
        expect(legacyRequest).toContain("NEXUS_FIXTURE_" + marker);
      }
      const legacyDb = path.join(legacy, "antigravity-cli", "conversations", first.threadId + ".db");
      expect(fs.existsSync(legacyDb)).toBe(true);
      expect(await migrateAntigravityHome({ nexusHome, osHome, sqlitePath, userRoot, cleanup: false }))
        .toMatchObject({ copied: 1, missing: 0 });
      expect(fs.existsSync(legacyDb)).toBe(true);
      const isolated = createClient(nexusHome);
      const from = requests.length;
      const resumed = await isolated.sendUserMessage({ ...conversation, message: "NEXUS_FIXTURE_NEW_MESSAGE" });
      await isolated.waitUntilThreadIdle({ ...resumed, workspaceId: conversation.workspaceId, timeoutMs: 20_000 });
      expect(resumed.threadId).toBe(first.threadId);
      const request = requests.slice(from).join("\n");
      for (const marker of ["OLD_MESSAGE", "REPLY", "NEW_MESSAGE", "PROJECT_SKILL", "PROJECT_RULE", "NEXUS_SKILL"]) {
        expect(request).toContain("NEXUS_FIXTURE_" + marker);
      }
      for (const marker of ["LEGACY_SKILL", "HOME_SKILL", "STANDALONE_RULE", "PLUGIN_SKILL", "LEGACY_MCP"]) {
        expect(request).not.toContain("NEXUS_FIXTURE_" + marker);
      }

      projectAntigravityHomeTools({ botHome: cwd, antigravityHome: target, nexusHome, userRoot,
        skills: { allow: ["nexus-shared"] }, isAllowedSkill: name => name === "nexus-shared" });
      const narrowedFrom = requests.length;
      const narrowed = await isolated.sendUserMessage({ ...conversation, conversationId: "bot", message: "Bot prompt" });
      await isolated.waitUntilThreadIdle({ ...narrowed, workspaceId: conversation.workspaceId, timeoutMs: 20_000 });
      const narrowedRequest = requests.slice(narrowedFrom).join("\n");
      expect(narrowedRequest).toContain("NEXUS_FIXTURE_PROJECT_SKILL");
      expect(narrowedRequest).toContain("NEXUS_FIXTURE_NEXUS_SKILL");
      expect(narrowedRequest).not.toContain("NEXUS_FIXTURE_EXCLUDED_SKILL");
    } finally {
      for (const client of clients) await client.close();
      store.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 65_000
);
