import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const runner = path.join(repoRoot, "scripts/run-with-bitwarden-env.sh");
const tempDirs: string[] = [];

function makeFakeBws(duplicate = false): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bws-test-"));
  tempDirs.push(dir);
  const file = path.join(dir, "bws");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "secret" && args[1] === "list") {
  const items = ${duplicate}
    ? [{ id: "id-1", key: "MULTILINE" }, { id: "id-2", key: "MULTILINE" }]
    : [{ id: "id-1", key: "MULTILINE" }];
  process.stdout.write(JSON.stringify(items));
  process.exit(0);
}
if (args[0] === "secret" && args[1] === "get") {
  const value = JSON.stringify({
    type: "service_account",
    private_key: "line1\\nline2\\nline3"
  }, null, 2);
  process.stdout.write(JSON.stringify({ value }));
  process.exit(0);
}
process.stderr.write("unexpected fake bws args: " + args.join(" "));
process.exit(2);
`
  );
  fs.chmodSync(file, 0o755);
  fs.writeFileSync(path.join(dir, "config.jsonc"), JSON.stringify({ secrets: { provider: "bitwarden", projectId: "fixture", executable: file, accessToken: { source: "environment" } } }));
  return file;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("run-with-bitwarden-env", () => {
  it("preserves multiline secret values in the child environment", () => {
    const fakeBws = makeFakeBws();
    const child = spawnSync(
      runner,
      [
        "MULTILINE_JSON=MULTILINE",
        "--",
        process.execPath,
        "-e",
        `const value = process.env.MULTILINE_JSON;
const parsed = JSON.parse(value);
if (parsed.type !== "service_account" || !value.includes("\\n") || process.env.BWS_ACCESS_TOKEN || process.env.UNRELATED_SECRET) process.exit(9);
process.stdout.write("ok");`
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          BWS_ACCESS_TOKEN: "test-token",
          UNRELATED_SECRET: "not-for-child",
          NEXUS_HOME: path.dirname(fakeBws)
        }
      }
    );

    expect(child.status).toBe(0);
    expect(child.stdout).toBe("ok");
    expect(child.stderr).toBe("");
  });

  it("fails closed when duplicate Bitwarden keys exist", () => {
    const fakeBws = makeFakeBws(true);
    const child = spawnSync(
      runner,
      ["MULTILINE_JSON=MULTILINE", "--", process.execPath, "-e", "process.exit(0)"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          BWS_ACCESS_TOKEN: "test-token",
          UNRELATED_SECRET: "not-for-child",
          NEXUS_HOME: path.dirname(fakeBws)
        }
      }
    );

    expect(child.status).toBe(2);
    expect(child.stderr).toContain("Secret ambiguous: MULTILINE");
  });
});
