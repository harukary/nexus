import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireLoginLock } from "../../src/backends/login-lock.js";
import { ClaudeLoginService } from "../../src/backends/claude/login.js";
import { CodexDeviceLoginService } from "../../src/backends/codex/device-login.js";

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(home => fs.rm(home, { recursive: true, force: true }))); });
async function home() {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-auth-lock-"));
  homes.push(value);
  return value;
}

it("allows only one concurrent owner and leaves its lock intact after a failed acquisition", async () => {
  const lock = path.join(await home(), "login.lock");
  const outcomes = await Promise.allSettled([acquireLoginLock(lock, "busy"), acquireLoginLock(lock, "busy")]);
  const owners = outcomes.filter((result): result is PromiseFulfilledResult<() => Promise<void>> => result.status === "fulfilled");
  expect(owners).toHaveLength(1);
  expect(await fs.readFile(lock, "utf8")).toBe(`${process.pid}\n`);
  await expect(acquireLoginLock(lock, "busy")).rejects.toThrow("busy");
  expect(await fs.readFile(lock, "utf8")).toBe(`${process.pid}\n`);
  await owners[0]!.value();
  await expect(fs.stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  const nextOwner = await acquireLoginLock(lock, "busy");
  await owners[0]!.value();
  expect(await fs.readFile(lock, "utf8")).toBe(`${process.pid}\n`);
  await nextOwner();
});

it.each(["", "incomplete", "2147483647\n"])("does not reap an incomplete or stale lock (%j)", async contents => {
  const lock = path.join(await home(), "login.lock");
  await fs.writeFile(lock, contents);
  const results = await Promise.allSettled([acquireLoginLock(lock, "busy"), acquireLoginLock(lock, "busy")]);
  expect(results.every(result => result.status === "rejected")).toBe(true);
  expect((results[0] as PromiseRejectedResult).reason.message).toContain("remove this lock manually");
  expect(await fs.readFile(lock, "utf8")).toBe(contents);
});

it.each(["claude", "codex"] as const)("%s cancellation after failed acquisition preserves another login's lock", async backend => {
  const directory = await home();
  const lock = path.join(directory, `.nexus-${backend === "claude" ? "claude-login" : "codex-device-login"}.lock`);
  const release = await acquireLoginLock(lock, "busy");
  const service = backend === "claude"
    ? new ClaudeLoginService({ command: "unused", cwd: directory, claudeHome: directory })
    : new CodexDeviceLoginService({ command: "unused", cwd: directory, codexHome: directory });
  await expect(service.run()).rejects.toThrow(`${backend}_login_in_progress`);
  await service.stop();
  expect(await fs.readFile(lock, "utf8")).toBe(`${process.pid}\n`);
  await release();
});

it("Claude cancellation waits for startup and never spawns after cancellation", async () => {
  const service = new ClaudeLoginService({ command: "unused", cwd: "/tmp", claudeHome: await home() });
  let acquired!: () => void;
  const pending = new Promise<void>(resolve => { acquired = resolve; });
  const release = vi.fn(async () => undefined);
  const spawn = vi.fn(() => { throw new Error("native login must not start"); });
  (service as any).acquireLock = async () => { await pending; return release; };
  (service as any).spawnLogin = spawn;
  const run = service.run();
  let stopped = false;
  const stop = service.stop().then(() => { stopped = true; });
  await Promise.resolve();
  expect(stopped).toBe(false);
  expect(service.isActive()).toBe(true);
  acquired();
  await expect(run).resolves.toMatchObject({ status: "cancelled" });
  await stop;
  expect(spawn).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(service.isActive()).toBe(false);
});
