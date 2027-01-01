import { describe, expect, it } from "vitest";
import { checkRequirements, requiredNodeMajor, requiredNodeRequirement, setupPath } from "../src/main/local-setup";

const versions = (found: Record<string, string>) => async (command: string) => found[command] ?? null;
const all = { node: "v26.1.0", pnpm: "10.6.1", npm: "11.0.0", codex: "codex-cli 1.0.0" };

describe("first-time Host setup requirements", () => {
  it("is ready with the release's Node major, pnpm 10 and one agent CLI", async () => {
    expect((await checkRequirements(26, versions(all))).map(item => item.ok)).toEqual([true, true, true]);
  });
  it("rejects another Node major when the manifest specifies an exact legacy major", async () => {
    const [node] = await checkRequirements(26, versions({ ...all, node: "v24.11.0" }));
    expect(node).toMatchObject({ ok: false, label: "Node.js 26", detail: "Found v24.11.0" });
  });
  it("accepts Node 22.13 or later when the manifest publishes minNodeVersion", async () => {
    const [ok22] = await checkRequirements({ kind: "min", version: "22.13.0" }, versions({ ...all, node: "v22.13.0" }));
    const [ok24] = await checkRequirements({ kind: "min", version: "22.13.0" }, versions({ ...all, node: "v24.11.0" }));
    const [tooOld] = await checkRequirements({ kind: "min", version: "22.13.0" }, versions({ ...all, node: "v22.12.9" }));
    expect(ok22).toMatchObject({ ok: true, label: "Node.js 22.13.0 or later" });
    expect(ok24.ok).toBe(true);
    expect(tooOld.ok).toBe(false);
  });
  it("accepts npm when pnpm is not installed globally", async () => {
    const [, installer] = await checkRequirements({ kind: "min", version: "22.13.0" }, versions({ node: "v24.0.0", npm: "10.9.0", codex: "codex-cli 1.0.0" }));
    expect(installer).toMatchObject({ ok: true, label: "Package installer" });
  });
  it("reports each missing tool", async () => {
    expect((await checkRequirements(26, versions({ pnpm: "9.15.0" }))).map(item => item.ok)).toEqual([false, false, true]);
  });
  it("does not require an agent CLI before installing the Host", async () => {
    const items = await checkRequirements(26, versions({ node: "v26.1.0", pnpm: "10.6.1" }));
    expect(items.every(item => item.ok)).toBe(true);
    expect(items[2]).toMatchObject({ id: "agent", detail: "None yet. Install one from Providers after setup." });
  });
  it("does not claim Node is usable when the release cannot be read", async () => {
    const [node] = await checkRequirements(null, versions(all));
    expect(node.ok).toBe(false);
  });
  it("reads minNodeVersion when present and falls back to exact nodeMajor", async () => {
    await expect(requiredNodeRequirement(async () => Response.json({ nodeMajor: 26, minNodeVersion: "22.13.0" }))).resolves.toEqual({ kind: "min", version: "22.13.0" });
    await expect(requiredNodeRequirement(async () => Response.json({ nodeMajor: 26 }))).resolves.toEqual({ kind: "exact", major: 26 });
    await expect(requiredNodeMajor(async () => Response.json({ nodeMajor: 26 }))).resolves.toBe(26);
    await expect(requiredNodeMajor(async () => new Response("", { status: 404 }))).resolves.toBeNull();
    await expect(requiredNodeMajor(async () => { throw new Error("offline"); })).resolves.toBeNull();
  });
  it("keeps standard locations when the login shell cannot be read", async () => {
    const path = await setupPath({ SHELL: "/nonexistent", HOME: "/tmp/home", PATH: "/custom/bin" });
    expect(path.split(":")).toEqual(expect.arrayContaining(["/custom/bin", "/opt/homebrew/bin", "/tmp/home/.local/bin"]));
  });
});
