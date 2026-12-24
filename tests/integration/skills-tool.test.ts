import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

it.each(["opencode", "claude"])("preserves unverified runtime status in compact Skills output for %s", async (backend) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skills-cli-"));
  const server = createServer((request, response) => {
    expect(new URL(request.url!, "http://localhost").searchParams.get("backend")).toBe(backend);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ data: [{ cwd: home, errors: [], skills: [] }], backend,
      runtimeConfirmed: false, runtimeReloaded: false, reason: "backend_runtime_skill_read_not_supported", status: "unverified" }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server address unavailable");
    const { stdout } = await promisify(execFile)(process.execPath,
      [path.resolve("scripts/cli/ops/skills-tool.mjs"), "list", "--backend", backend],
      { env: { ...process.env, NEXUS_HOME: home, NEXUS_BASE_URL: `http://127.0.0.1:${address.port}`, GATEWAY_AUTH_TOKEN: "test-token" } });
    expect(JSON.parse(stdout)).toMatchObject({ backend, runtimeConfirmed: false, reason: "backend_runtime_skill_read_not_supported" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
