import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeBotHomeContents, type BotHomeContentsInput } from "../../src/bots/home-contents.js";
import { setBotHomeToolItem } from "../../src/bots/home-tool-profile.js";
import type { BotHomeItem, BotHomeToolProfile } from "../../src/bots/types.js";

const roots: string[] = [];
afterEach(() => { while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });

function write(file: string, content = ""): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const skill = (root: string, name: string) => write(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\n`);

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-home-contents-")));
  roots.push(root);
  const operatorHome = path.join(root, "home");
  const botHome = path.join(operatorHome, "context", "agents", "ops");
  const homes = { codex: path.join(root, "codex"), claude: path.join(root, "claude"),
    opencode: path.join(root, "opencode"), antigravity: path.join(root, "gemini") };
  write(path.join(botHome, "AGENTS.md"), "# Ops\n");
  write(path.join(botHome, "CLAUDE.md"), "@AGENTS.md\n");
  write(path.join(botHome, "MEMORY.md"), "# Memory\n");
  skill(path.join(botHome, ".agents", "skills"), "own");
  for (const home of [homes.codex, homes.claude, homes.opencode]) skill(path.join(home, "skills"), "nexus-bots");
  const input = (backend: BotHomeContentsInput["backend"], homeToolProfile: BotHomeToolProfile = { profile: "standard" },
    runtimeSkills?: BotHomeContentsInput["runtimeSkills"]): BotHomeContentsInput => ({
    bot: { homeToolProfile }, backend, botHome, homes, userRoot: path.join(root, "user"), operatorHome,
    ...(runtimeSkills ? { runtimeSkills } : {})
  });
  return { root, operatorHome, botHome, homes, input };
}

const find = (items: BotHomeItem[], kind: BotHomeItem["kind"], name: string | null, source?: BotHomeItem["source"]) =>
  items.find((item) => item.kind === kind && item.name === name && (!source || item.source === source));

describe("setBotHomeToolItem", () => {
  it("uses deny lists by default", () => {
    const off = setBotHomeToolItem({ profile: "standard" }, "mcp", "docs", false);
    expect(off).toEqual({ profile: "standard", mcp: { deny: ["docs"] } });
    expect(setBotHomeToolItem(off, "mcp", "docs", true)).toEqual({ profile: "standard" });
  });

  it("keeps Orchestrator and explicit allowlists narrowed", () => {
    expect(setBotHomeToolItem({ profile: "orchestrator" }, "mcp", "docs", true))
      .toEqual({ profile: "orchestrator", mcp: { allow: ["docs"] }, skills: { allow: ["nexus-bots"] } });
    expect(setBotHomeToolItem({ profile: "orchestrator" }, "skill", "nexus-bots", false))
      .toEqual({ profile: "orchestrator", mcp: { allow: [] }, skills: { allow: [] } });
    expect(setBotHomeToolItem({ profile: "standard", skills: { allow: ["a"], deny: ["b"] } }, "skill", "b", true))
      .toEqual({ profile: "standard", skills: { allow: ["a", "b"] } });
  });
});

describe("describeBotHomeContents", () => {
  it("lists a Codex Home from its native catalog and config", async () => {
    const { root, botHome, homes, input } = fixture();
    write(path.join(homes.codex, "AGENTS.md"), "shared");
    write(path.join(homes.codex, "config.toml"), `[mcp_servers.docs]\nurl="https://docs.example/mcp"\n[mcp_servers.off]\nurl="https://off.example/mcp"\nenabled=false\n`);
    fs.mkdirSync(path.join(root, ".git"));
    write(path.join(root, "home", "AGENTS.md"), "parent");
    const catalog = async () => [
      { name: "own", path: path.join(botHome, ".agents", "skills", "own", "SKILL.md"), scope: "repo", enabled: true },
      { name: "nexus-bots", path: path.join(homes.codex, "skills", "nexus-bots", "SKILL.md"), scope: "user", enabled: true },
      { name: "system", path: path.join(homes.codex, "skills", ".system", "system", "SKILL.md"), scope: "system", enabled: true }
    ];
    const result = await describeBotHomeContents(input("codex", { profile: "orchestrator" }, catalog));
    expect(result).toMatchObject({ homeBackend: "codex", appliesOn: { skill: "next_session" },
      newItemsEnabled: { skill: false, mcp: false } });
    expect(result.items.filter((item) => item.kind === "instructions").map((item) => [item.name, item.source])).toEqual([
      ["AGENTS.md", "shared"], ["AGENTS.md", "bot"], ["MEMORY.md", "bot"], [path.join("..", "..", "..", "AGENTS.md"), "project"]
    ]);
    expect(find(result.items, "skill", "own")).toMatchObject({ source: "bot", enabled: true, canTurnOff: false, lock: "bot_skill" });
    expect(find(result.items, "skill", "nexus-bots")).toMatchObject({ source: "shared", enabled: true, canTurnOff: true });
    expect(find(result.items, "skill", "system")).toMatchObject({ source: "builtin", enabled: false, canTurnOff: true });
    expect(find(result.items, "mcp", "docs")).toMatchObject({ source: "external", enabled: false, canTurnOff: true });
    expect(find(result.items, "mcp", "off")).toMatchObject({ enabled: false, canTurnOff: false, lock: "host_disabled" });
    expect(find(result.items, "mcp", "Codex Apps")).toMatchObject({ enabled: null, canTurnOff: false });
    expect(find(result.items, "mcp", null)).toMatchObject({ enabled: null, lock: "unobserved" });
  });

  it("marks Skills as unknown when the native catalog cannot be read", async () => {
    const { input } = fixture();
    for (const backend of ["codex", "claude", "opencode"] as const) {
      const { items } = await describeBotHomeContents(input(backend, undefined, async () => { throw new Error("down"); }));
      expect(find(items, "skill", null, "builtin")).toMatchObject({ enabled: null });
      expect(find(items, "skill", null, "external")).toMatchObject({ enabled: null });
      expect(find(items, "skill", "own")).toMatchObject({ source: "bot" });
    }
  });

  it("lists shared Claude instructions once when CLAUDE_HOME is above the Bot Home", async () => {
    const { operatorHome, homes, input } = fixture();
    // The default layout: <nexus home>/.claude next to <nexus home>/agents/<slug>.
    homes.claude = path.join(operatorHome, "context", ".claude");
    write(path.join(homes.claude, "CLAUDE.md"), "shared");
    const result = await describeBotHomeContents(input("claude"));
    expect(result.items.filter((item) => item.kind === "instructions" && item.name?.endsWith("CLAUDE.md"))
      .map((item) => [item.name, item.source])).toEqual([["CLAUDE.md", "shared"]]);
  });

  it("separates Claude plugin, built-in and personal Skills and the account connectors", async () => {
    const { operatorHome, botHome, homes, input } = fixture();
    skill(path.join(operatorHome, ".claude", "skills"), "personal");
    write(path.join(homes.claude, ".claude.json"), JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://docs.example" } } }));
    write(path.join(botHome, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: "x" } } }));
    const catalog = async () => [{ name: "own" }, { name: "nexus-bots" }, { name: "personal" },
      { name: "review", builtin: true }, { name: "plug:in" }];
    const open = await describeBotHomeContents(input("claude", undefined, catalog));
    expect(open.items.filter((item) => item.kind === "skill").map((item) => item.name).sort())
      .toEqual(["nexus-bots", "own", "plug:in", "review"]);
    expect(find(open.items, "skill", "plug:in")).toMatchObject({ source: "external", lock: "plugin", enabled: true });
    expect(find(open.items, "skill", "review")).toMatchObject({ source: "builtin", canTurnOff: true });
    expect(find(open.items, "mcp", "claude_ai")).toMatchObject({ enabled: true, canTurnOff: true });
    expect(find(open.items, "mcp", "local")).toMatchObject({ source: "project", enabled: null });

    const narrowed = await describeBotHomeContents(input("claude", { profile: "standard", mcp: { deny: ["claude_ai"] } }, catalog));
    expect(find(narrowed.items, "mcp", "claude_ai")).toMatchObject({ enabled: false });
    expect(find(narrowed.items, "mcp", "docs")).toMatchObject({ enabled: true });
    expect(find(narrowed.items, "mcp", "local")).toMatchObject({ enabled: false });
  });

  it("reports OpenCode name collisions and unconfirmed parent instructions", async () => {
    const { operatorHome, homes, input } = fixture();
    skill(path.join(homes.opencode, "skills"), "own");
    write(path.join(operatorHome, "AGENTS.md"), "parent");
    const result = await describeBotHomeContents(input("opencode", undefined, async () => [
      { name: "own", path: path.join(homes.opencode, "skills", "own", "SKILL.md"), enabled: true }
    ]));
    expect(find(result.items, "skill", "own", "bot")).toMatchObject({ enabled: false, lock: "shadowed" });
    expect(result.items.find((item) => item.source === "project" && item.kind === "instructions")).toMatchObject({ enabled: null });
  });

  it("lists Antigravity sources with what cannot be excluded", async () => {
    const { homes, input } = fixture();
    skill(path.join(homes.antigravity, "config", "skills"), "managed");
    skill(path.join(homes.antigravity, "skills"), "added");
    write(path.join(homes.antigravity, "config", "plugins", "nexus-interactive", "mcp_config.json"), JSON.stringify({ mcpServers: { shared: {} } }));
    write(path.join(homes.antigravity, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { manual: {} } }));
    const { items } = await describeBotHomeContents(input("antigravity"));
    expect(find(items, "skill", "managed")).toMatchObject({ source: "shared", canTurnOff: true });
    expect(find(items, "skill", "added")).toMatchObject({ source: "external", canTurnOff: false, lock: "unfilterable" });
    expect(find(items, "mcp", "shared")).toMatchObject({ canTurnOff: true });
    expect(find(items, "mcp", "manual")).toMatchObject({ canTurnOff: false, lock: "unfilterable" });
    expect(find(items, "skill", null, "builtin")).toMatchObject({ enabled: null });
  });

  it("shows every kind as unknown without a Home backend", async () => {
    const { input } = fixture();
    const result = await describeBotHomeContents(input(null));
    expect(result.items.map((item) => [item.kind, item.name, item.enabled])).toEqual([
      ["instructions", null, null], ["skill", null, null], ["mcp", null, null]
    ]);
  });
});
