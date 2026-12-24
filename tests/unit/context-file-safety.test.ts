import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { expect, it } from "vitest";
import { PromptsStore } from "../../src/codex/prompts-store.js";
import { copyFileIfChanged } from "../../src/context/sync-tree.js";
it("rejects prompt file and directory symlinks before reading or writing outside its scope", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-safety-"));
  fs.mkdirSync(path.join(root, "user", "prompts"), { recursive: true });
  const outside = path.join(root, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "secret.md"), "untouched");
  fs.symlinkSync(outside, path.join(root, "user", "prompts", "linked"));
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "user", "prompts", "file.md"));
  const store = new PromptsStore({ nexusContextHome: root });
  try {
    for (const name of ["linked/secret", "file"]) {
      expect(() => store.read({ cwd: root, scope: "user", name })).toThrow(/symlink/i);
      expect(() => store.write({ cwd: root, scope: "user", name, content: "changed" })).toThrow(/symlink/i);
    }
    expect(fs.readFileSync(path.join(outside, "secret.md"), "utf8")).toBe("untouched");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
it("copies and repairs executable permissions even when content is unchanged", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-mode-"));
  const source = path.join(root, "source.sh"); const target = path.join(root, "target.sh");
  fs.writeFileSync(source, "#!/bin/sh\nexit 0\n", { mode: 0o755 }); fs.writeFileSync(target, fs.readFileSync(source), { mode: 0o644 });
  try { expect(copyFileIfChanged(source, target)).toBe(true); expect(fs.statSync(target).mode & 0o777).toBe(0o755); expect(copyFileIfChanged(source, target)).toBe(false); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
});
