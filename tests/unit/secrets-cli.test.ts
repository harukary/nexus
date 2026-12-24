import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { Transform } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const cli = path.resolve("scripts/cli/secrets.mjs");
async function loadRedactSecrets(): Promise<(values: string[]) => Transform> {
  const mod = await import(pathToFileURL(cli).href) as { redactSecrets: (values: string[]) => Transform };
  return mod.redactSecrets;
}
const homes: string[] = [];
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-secrets-cli-"));
  homes.push(dir);
  fs.writeFileSync(path.join(dir, ".env.secret"), "APP_KEY=synthetic-secret-value\nOTHER=not-requested\n", { mode: 0o600 });
  return dir;
}
afterEach(() => { for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function run(dir: string, args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, NEXUS_HOME: dir, BWS_ACCESS_TOKEN: "bootstrap", UNRELATED_SECRET: "never-inherit" }
  });
}
describe("provider-neutral CLI", () => {
  it("checks exact names without exposing values", () => {
    const r = run(home(), ["check", "APP_KEY", "ABSENT"]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ secrets: [{ name: "APP_KEY", status: "present" }, { name: "ABSENT", status: "missing" }] });
    expect(r.stdout + r.stderr).not.toContain("synthetic-secret-value");
  });
  it("preserves caller cwd, passes only selected secrets, and redacts split values in both streams", () => {
    const dir = home();
    const r = run(dir, ["run", "--env", "API_KEY=APP_KEY", "--", process.execPath, "-e", `
      if (process.env.API_KEY !== "synthetic-secret-value" || process.env.OTHER || process.env.BWS_ACCESS_TOKEN || process.env.UNRELATED_SECRET) process.exit(8);
      if (process.cwd() !== ${JSON.stringify(fs.realpathSync(dir))}) process.exit(9);
      process.stdout.write(process.env.API_KEY.slice(0, 7));
      setTimeout(() => { process.stdout.write(process.env.API_KEY.slice(7)); process.stderr.write(process.env.API_KEY); process.exitCode = 7; }, 20);
    `]);
    expect(r.status).toBe(7);
    expect(r.stdout).toBe("[REDACTED]");
    expect(r.stderr).toBe("[REDACTED]");
  });
  it("rejects bootstrap injection and never starts a command with a missing value", () => {
    const dir = home();
    const command = ["--", process.execPath, "-e", "console.log('started')"];
    const missing = run(dir, ["run", "--env", "KEY=ABSENT", ...command]);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe("");
    const reserved = run(dir, ["run", "--env", "KEY=BWS_ACCESS_TOKEN", ...command]);
    expect(reserved.status).toBe(2);
    expect(reserved.stdout).toBe("");
  });
  it("flushes non-matching lines immediately without holding back secret-length tails", async () => {
    const redactSecrets = await loadRedactSecrets();
    const secret = "s".repeat(64);
    const stream = redactSecrets([secret]);
    const chunks: string[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    const line = '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n';
    stream.write(line);
    expect(chunks.join("")).toBe(line);
    chunks.length = 0;
    stream.write("abc");
    stream.write(secret.slice(0, 10));
    expect(chunks.join("")).toBe("abc");
    stream.write("Z");
    expect(chunks.join("")).toBe("abc" + secret.slice(0, 10) + "Z");
    chunks.length = 0;
    stream.write(secret.slice(0, 20));
    expect(chunks.join("")).toBe("");
    stream.write(secret.slice(20) + "!\n");
    expect(chunks.join("")).toBe("[REDACTED]!\n");
    stream.end();
  });
  it("keeps overlapping shorter secrets redacted when a longer prefix is held back", async () => {
    const redactSecrets = await loadRedactSecrets();
    const stream = redactSecrets(["alpha-beta-gamma", "beta"]);
    const chunks: string[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    stream.write("x:alpha-beta");
    expect(chunks.join("")).toBe("x:");
    stream.write("-zzz\n");
    expect(chunks.join("")).toBe("x:alpha-[REDACTED]-zzz\n");
    stream.end();
  });
  it("flushes lines immediately in lineDelimited mode even when matching a multiline secret prefix", async () => {
    const mod = await import(pathToFileURL(cli).href) as { redactSecrets: (values: string[], options?: { lineDelimited?: boolean }) => Transform };
    const secret = "line-one\nline-two";
    const stream = mod.redactSecrets([secret], { lineDelimited: true });
    const chunks: string[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    stream.write("line-one\n");
    expect(chunks.join("")).toBe("line-one\n");
    chunks.length = 0;
    stream.write('{"jsonrpc":"2.0","result":"line-one\\nline-two"}\n');
    expect(chunks.join("")).toBe('{"jsonrpc":"2.0","result":"[REDACTED]"}\n');
    stream.end();
  });
});
