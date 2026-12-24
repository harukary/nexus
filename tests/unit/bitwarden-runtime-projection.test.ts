import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSecretResolver } from "../../src/config/secret-resolver.mjs";
import { buildBackendEnvironment, safeChildEnvironment } from "../../src/config/child-env.js";
import { migrateLegacyMcpRegistry } from "../../src/context/shared-mcp.js";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }); });
function fakeBws(rows: Array<{ key: string; id: string }>, values: Record<string, string>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-secret-test-"));
  homes.push(home);
  const executable = path.join(home, "bws");
  const trace = path.join(home, "trace");
  fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (!process.env.BWS_ACCESS_TOKEN) process.exit(2);
fs.appendFileSync(${JSON.stringify(trace)}, args.slice(0, 3).join(" ") + "\\n");
if (args[1] === "list") process.stdout.write(JSON.stringify(${JSON.stringify(rows)}));
else if (args[1] === "get") process.stdout.write(JSON.stringify({ value: ${JSON.stringify(values)}[args[2]] }));
else process.exit(2);
`, { mode: 0o700 });
  const settings = { provider: "bitwarden", projectId: "test-project", executable, accessToken: { source: "environment" } } as const;
  fs.writeFileSync(path.join(home, "config.jsonc"), JSON.stringify({ secrets: settings }));
  return { home, trace, settings, config: { PATH: process.env.PATH, HOME: home, NEXUS_HOME: home, BWS_ACCESS_TOKEN: "dummy-bootstrap" } };
}

describe("ASC private key projection", () => {
  function makePem(namedCurve = "prime256v1") {
    return generateKeyPairSync("ec", { namedCurve }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  }
  function projectKey(value: string, suffix: "P8_CONTENT" | "P8_BASE64" = "P8_CONTENT") {
    const { home, config } = fakeBws([
      { key: "TEST_ASC__KEY_ID", id: "key" },
      { key: "TEST_ASC__ISSUER_ID", id: "issuer" },
      { key: "TEST_ASC__" + suffix, id: "private" }
    ], { key: "TESTKEY", issuer: "test-issuer", private: value });
    const shared = path.join(home, "shared");
    const target = path.join(home, "target");
    const result = spawnSync(process.execPath, [
      path.resolve("scripts/bitwarden-materialize-asc.mjs"), "--prefix", "TEST_ASC",
      "--shared-root", shared, "--target-root", target
    ], { cwd: home, encoding: "utf8", env: config });
    return { shared, target, result };
  }

  it.each(["P8_CONTENT", "P8_BASE64"] as const)("materializes a valid P-256 key from %s without disclosing it", (suffix) => {
    const pem = makePem();
    const value = suffix === "P8_BASE64" ? Buffer.from(pem).toString("base64") : pem;
    const { shared, target, result } = projectKey(value, suffix);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).status).toBe("materialized");
    expect((result.stdout + result.stderr).includes(pem.trim())).toBe(false);
    const file = path.join(shared, "AuthKey_TESTKEY.p8");
    expect(fs.readFileSync(file, "utf8") === pem).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readlinkSync(path.join(target, "AuthKey_TESTKEY.p8"))).toBe(file);
  });

  it("rejects a malformed PEM or the wrong curve before creating credential files", () => {
    const lines = makePem().trim().split("\n");
    const malformed = [lines[0], "invalid", lines.at(-1)].join("\n") + "\n";
    for (const pem of [malformed, makePem("secp384r1")]) {
      const { shared, target, result } = projectKey(pem);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe("ASC credential materialization failed");
      expect(fs.existsSync(shared)).toBe(false);
      expect(fs.existsSync(target)).toBe(false);
    }
  });
});

describe("runtime secret resolution", () => {
  it("retrieves exactly referenced keys and never materializes a runtime cache", () => {
    const { home, trace, config } = fakeBws([
      { key: "NEXUS_MCP_A", id: "a" }, { key: "NEXUS_MCP_B", id: "b" }, { key: "UNRELATED", id: "u" }
    ], { a: "a-only", b: "b-only", u: "not-requested" });
    const resolver = createSecretResolver({ ...config, NEXUS_MCP_A: "stale" });
    const registry = migrateLegacyMcpRegistry({ servers: {
      a: { url: "https://example.test/mcp", bearerTokenEnv: "NEXUS_MCP_A", backends: ["codex"] },
      b: { url: "https://example.test/mcp", bearerTokenEnv: "NEXUS_MCP_B", backends: ["claude"] }
    } });
    const source = { ...config, GATEWAY_AUTH_TOKEN: "internal", DISCORD_BOT_TOKEN: "bot", UNKNOWN_SECRET: "never-inherit", CODEX_HOME: "/codex", CLAUDE_HOME: "/claude" };
    const a = buildBackendEnvironment({ backend: "codex", source, registry, resolver });
    const b = buildBackendEnvironment({ backend: "claude", source, registry, resolver });
    expect(a.NEXUS_MCP_A).toBe("a-only");
    expect(a.NEXUS_MCP_B).toBeUndefined();
    expect(b.NEXUS_MCP_B).toBe("b-only");
    expect(b.NEXUS_MCP_A).toBeUndefined();
    for (const env of [a, b, safeChildEnvironment(source)]) {
      expect(env.BWS_ACCESS_TOKEN).toBeUndefined();
      expect(env.GATEWAY_AUTH_TOKEN).toBeUndefined();
      expect(env.DISCORD_BOT_TOKEN).toBeUndefined();
      expect(env.UNKNOWN_SECRET).toBeUndefined();
    }
    expect(fs.readFileSync(trace, "utf8").trim().split("\n")).toEqual(["secret list test-project", "secret get a", "secret get b"]);
    expect(fs.existsSync(path.join(home, "run", "runtime-secrets.env"))).toBe(false);
  });
  it("fails closed on duplicate or absent keys without reading stale environment values", () => {
    const { config, settings } = fakeBws([{ key: "DUP", id: "a" }, { key: "DUP", id: "b" }], {});
    const resolver = createSecretResolver({ ...config, ABSENT: "stale", DUP: "stale" });
    expect(resolver.check("DUP")).toBe("ambiguous");
    expect(resolver.check("ABSENT")).toBe("missing");
    expect(resolver.resolve("ABSENT")).toBeUndefined();
    expect(createSecretResolver(config, { ...settings, executable: "/missing" }).check("DUP")).toBe("unavailable");
  });
  it("allows a local installation without Bitwarden and preserves native toolchain paths", () => {
    const source = { KEY: "local", PATH: "/tools", HOME: "/home", SSH_AUTH_SOCK: "/agent" };
    expect(createSecretResolver(source, { provider: "local" }).resolve("KEY")).toBe("local");
    expect(safeChildEnvironment(source)).toEqual({ PATH: "/tools", HOME: "/home", SSH_AUTH_SOCK: "/agent" });
  });
  it("does not export prompted Antigravity plugin variables", () => {
    const source = { HOME: "/home", KEY: "secret" };
    const env = buildBackendEnvironment({ backend: "antigravity", source,
      registry: migrateLegacyMcpRegistry({ servers: { test: { url: "https://example.test/mcp", bearerTokenEnv: "KEY" } } }),
      resolver: createSecretResolver(source, { provider: "local" }) });
    expect(env.KEY).toBeUndefined();
  });
});
