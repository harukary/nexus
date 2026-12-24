import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PromptsStore, PromptsStoreError } from "../../src/codex/prompts-store.js";

const cleanup: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("private Context source stores", () => {
  it("writes user Prompts under the private user source root", () => {
    const nexusContextHome = makeTempDir("context-store-home-");
    const repoRoot = makeTempDir("context-store-repo-");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });

    const promptEntry = new PromptsStore({ nexusContextHome }).write({
      cwd: repoRoot,
      scope: "user",
      name: "private-prompt",
      content: "Prompt\n",
    });

    expect(promptEntry.path).toBe(path.join(nexusContextHome, "user", "prompts", "private-prompt.md"));
    expect(fs.existsSync(path.join(nexusContextHome, "prompts", "private-prompt.md"))).toBe(false);
  });

  it("rejects a common Prompt name before writing a user Prompt", () => {
    const nexusContextHome = makeTempDir("context-store-home-");
    const commonRoot = makeTempDir("context-store-common-");
    const repoRoot = makeTempDir("context-store-repo-");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(commonRoot, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(commonRoot, "prompts", "update.md"), "common prompt\n", "utf8");

    const store = new PromptsStore({ nexusContextHome, commonContextRoot: commonRoot });
    expect(() =>
      store.write({
        cwd: repoRoot,
        scope: "user",
        name: "update",
        content: "private prompt\n",
      }),
    ).toThrowError(PromptsStoreError);
    expect(fs.existsSync(path.join(nexusContextHome, "user", "prompts", "update.md"))).toBe(false);
  });

});
