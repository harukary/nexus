import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveTlcJar } from "../../scripts/lib/formal-tool.mjs";

const extract = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFileSync: extract }));
const digest = data => createHash("sha256").update(data).digest("hex");
const manifest = {
  tool: { version: "1.8.0", url: "https://example.invalid/rolling", sha256: digest("jar") },
  toolArchive: { url: "https://example.invalid/fixed.vsix", sha256: digest("vsix") }
};
let cache;
beforeEach(() => {
  cache = mkdtempSync(path.join(os.tmpdir(), "nexus-formal-tool-"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("vsix")));
  extract.mockReset().mockImplementation((command, args, { cwd }) => {
    expect(command).toBe("jar");
    expect(args).toEqual(["xf", "tools.vsix", "extension/tools/tla2tools.jar"]);
    expect(readFileSync(path.join(cwd, args[1]), "utf8")).toBe("vsix");
    mkdirSync(path.join(cwd, "extension/tools"), { recursive: true });
    writeFileSync(path.join(cwd, args[2]), "jar");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(cache, { recursive: true, force: true });
});

it("only fetches the pinned archive and rechecks the cached jar without another download", async () => {
  const jar = await resolveTlcJar(manifest, cache);
  expect(fetch).toHaveBeenCalledWith(manifest.toolArchive.url, expect.anything());
  expect(readdirSync(cache)).toEqual([path.basename(jar)]);
  expect(await resolveTlcJar(manifest, cache)).toBe(jar);
  writeFileSync(jar, "changed");
  await expect(resolveTlcJar(manifest, cache)).rejects.toThrow("TLC checksum mismatch");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects a changed distribution before extraction", async () => {
  fetch.mockResolvedValueOnce(new Response("changed"));
  await expect(resolveTlcJar(manifest, cache)).rejects.toThrow("archive checksum mismatch");
  expect(extract).not.toHaveBeenCalled();
  expect(readdirSync(cache)).toEqual([]);
});

it("never caches a mismatched jar even from a verified archive", async () => {
  const tool = { ...manifest.tool, sha256: digest("another build") };
  await expect(resolveTlcJar({ ...manifest, tool }, cache)).rejects.toThrow("Downloaded TLC checksum mismatch");
  expect(readdirSync(cache)).toEqual([]);
});

it("fails closed if the archive is unavailable or extraction fails", async () => {
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(resolveTlcJar(manifest, cache)).rejects.toThrow("HTTP 404");
  extract.mockImplementationOnce(() => { throw new Error("extraction failed"); });
  await expect(resolveTlcJar(manifest, cache)).rejects.toThrow("extraction failed");
  expect(readdirSync(cache)).toEqual([]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([manifest.toolArchive.url, manifest.toolArchive.url]);
});

it("checks an explicit offline jar and never falls back to a download", async () => {
  const supplied = path.join(cache, "offline.jar");
  await expect(resolveTlcJar(manifest, cache, supplied)).rejects.toThrow("does not exist");
  writeFileSync(supplied, "changed");
  await expect(resolveTlcJar(manifest, cache, supplied)).rejects.toThrow("TLC checksum mismatch");
  writeFileSync(supplied, "jar");
  expect(await resolveTlcJar(manifest, cache, supplied)).toBe(supplied);
  expect(fetch).not.toHaveBeenCalled();
});
