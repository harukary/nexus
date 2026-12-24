import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_BROWSER_VERSION, agentBrowserEnvironment, checkAgentBrowser } from "../../scripts/cli/browser/agent-browser-runtime.mjs";

const roots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-agent-browser-"));
  roots.push(root);
  return root;
}
function installManifest(root: string, version: string, native = true) {
  const pkg = path.join(root, "node_modules", "agent-browser");
  fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "agent-browser", version, type: "module" }));
  fs.writeFileSync(path.join(pkg, "scripts", "native.js"), native
    ? 'export function nativeTarget() { return { packageName: "@agent-browser/fixture", file: "agent-browser" }; }'
    : 'export function nativeTarget() { return null; }');
  return pkg;
}
function installNative(root: string, version: string, contents: string) {
  const pkg = path.join(root, "node_modules", "@agent-browser", "fixture");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({name:"@agent-browser/fixture",version}));
  fs.writeFileSync(path.join(pkg, "bin", "agent-browser"), contents, {mode: 0o700});
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive:true, force:true });
});

describe("pinned agent-browser runtime", () => {
  it("does not fall back to a PATH executable if the dependency is missing", async () => {
    expect(await checkAgentBrowser(fixture())).toMatchObject({status:"unavailable",code:"agent_browser_missing"});
  });
  it("rejects a different package version", async () => {
    const root = fixture();
    installManifest(root, "0.44.0");
    expect(await checkAgentBrowser(root)).toMatchObject({status:"unavailable",code:"agent_browser_version_mismatch"});
  });
  it("distinguishes unsupported platforms and missing native packages", async () => {
    const unsupported = fixture();
    installManifest(unsupported, AGENT_BROWSER_VERSION, false);
    expect(await checkAgentBrowser(unsupported)).toMatchObject({status:"unavailable",code:"agent_browser_unsupported_platform"});
    const missing = fixture();
    installManifest(missing, AGENT_BROWSER_VERSION);
    expect(await checkAgentBrowser(missing)).toMatchObject({status:"unavailable",code:"agent_browser_missing_native"});
  });
  it("rejects a native package with a different version or empty binary", async () => {
    const root = fixture();
    installManifest(root, AGENT_BROWSER_VERSION);
    installNative(root, "0.44.0", "");
    expect(await checkAgentBrowser(root)).toMatchObject({status:"unavailable",code:"agent_browser_version_mismatch"});
    installNative(root, AGENT_BROWSER_VERSION, "");
    expect(await checkAgentBrowser(root)).toMatchObject({status:"unavailable",code:"agent_browser_missing_native"});
  });
  it.skipIf(process.platform === "win32")("checks the actual executable version without exposing raw output or path", async () => {
    const root = fixture();
    installManifest(root, AGENT_BROWSER_VERSION);
    installNative(root, AGENT_BROWSER_VERSION, "#!/bin/sh\nprintf 'agent-browser 0.44.0\\n'\n");
    expect(await checkAgentBrowser(root)).toMatchObject({status:"unavailable",code:"agent_browser_version_mismatch"});
    installNative(root, AGENT_BROWSER_VERSION, "#!/bin/sh\nprintf 'agent-browser 0.45.0\\n'\n");
    expect(await checkAgentBrowser(root)).toEqual({status:"available",expectedVersion:AGENT_BROWSER_VERSION,version:AGENT_BROWSER_VERSION});
  });
  it("strips ambient agent-browser launch, session and configuration overrides", () => {
    expect(agentBrowserEnvironment({PATH:"/fixture",AGENT_BROWSER_SESSION:"wrong",AGENT_BROWSER_PROFILE:"wrong",AGENT_BROWSER_CONFIG:"wrong"})).toEqual({PATH:"/fixture"});
  });
});
