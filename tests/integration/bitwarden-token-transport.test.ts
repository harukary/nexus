import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

it("passes the Bitwarden access token through the environment rather than process arguments", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bws-transport-"));
  try {
    const fakeBws = path.join(root, "bws");
    const argumentsLog = path.join(root, "args.txt");
    const tokenLog = path.join(root, "token.txt");
    fs.writeFileSync(fakeBws, [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> ${JSON.stringify(argumentsLog)}`,
      `printf '%s\\n' "$BWS_ACCESS_TOKEN" >> ${JSON.stringify(tokenLog)}`,
      "if [ \"$1\" = secret ] && [ \"$2\" = list ]; then printf '[]'; fi",
      ""
    ].join("\n"), { mode: 0o755 });

    fs.writeFileSync(path.join(root, "config.jsonc"), JSON.stringify({ secrets: { provider: "bitwarden", projectId: "fixture-project", executable: fakeBws, accessToken: { source: "environment" } } }));
    const token = "dummy-access-token";
    const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts/cli/bitwarden/bitwarden-tool.mjs"), "doctor", "--json"], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, HOME: root, NEXUS_HOME: root, BWS_ACCESS_TOKEN: token },
      encoding: "utf8"
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(argumentsLog, "utf8")).not.toContain(token);
    expect(fs.readFileSync(tokenLog, "utf8").trim().split("\n")).toEqual([token]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
