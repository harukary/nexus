import { describe, expect, it } from "vitest";
import { checkRequirements, requiredNodeMajor, setupPath } from "../src/main/local-setup";

const versions = (found: Record<string, string>) => async (command: string) => found[command] ?? null;
const all = { node: "v26.1.0", pnpm: "10.6.1", codex: "codex-cli 1.0.0" };

describe("first-time Host setup requirements", () => {
  it("is ready with the release's Node major, pnpm 10 and one agent CLI", async () => {
    expect((await checkRequirements(26, versions(all))).map(item => item.ok)).toEqual([true, true, true]);
  });
  it("rejects another Node major, even a newer minimum-satisfying one", async () => {
    const [node] = await checkRequirements(26, versions({ ...all, node: "v24.11.0" }));
    expect(node).toMatchObject({ ok: false, label: "Node.js 26", detail: "Found v24.11.0" });
  });
  it("reports each missing tool", async () => {
    expect((await checkRequirements(26, versions({ pnpm: "9.15.0" }))).map(item => item.ok)).toEqual([false, false, false]);
  });
  it("does not claim Node is usable when the release cannot be read", async () => {
    const [node] = await checkRequirements(null, versions(all));
    expect(node.ok).toBe(false);
  });
  it("reads the required major from the release manifest", async () => {
    await expect(requiredNodeMajor(async () => Response.json({ nodeMajor: 26 }))).resolves.toBe(26);
    await expect(requiredNodeMajor(async () => new Response("", { status: 404 }))).resolves.toBeNull();
    await expect(requiredNodeMajor(async () => { throw new Error("offline"); })).resolves.toBeNull();
  });
  it("keeps standard locations when the login shell cannot be read", async () => {
    const path = await setupPath({ SHELL: "/nonexistent", HOME: "/tmp/home", PATH: "/custom/bin" });
    expect(path.split(":")).toEqual(expect.arrayContaining(["/custom/bin", "/opt/homebrew/bin", "/tmp/home/.local/bin"]));
  });
});
