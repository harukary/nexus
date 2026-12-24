import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function loadWorkspaceBitwarden() {
  // @ts-ignore vitest loads the repo-local .mjs helper directly at runtime
  return import("../../scripts/cli/lib/workspace-bitwarden.mjs");
}

const ENV_KEYS = [
  "BWS_ACCESS_TOKEN",
  "BITWARDEN_ACCESS_TOKEN",
  "BITWARDEN_ACCESS_TOKEN_FILE",
  "NEXUS_HOME",
  "NEXUS_CONTEXT_HOME",
] as const;
const envSnapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const cleanupDirs: string[] = [];

function createPrivateMapping(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bw-mapping-"));
  cleanupDirs.push(home);
  const mappingPath = path.join(home, "user", "config", "workspace-secrets.json");
  fs.mkdirSync(path.dirname(mappingPath), { recursive: true });
  fs.writeFileSync(
    mappingPath,
    `${JSON.stringify(
      {
        repos: [
          {
            id: "core",
            mode: "runtime",
            description: "runtime configuration",
            mappings: [
              {
                bitwardenKey: "GATEWAY_AUTH_TOKEN",
                envKey: "GATEWAY_AUTH_TOKEN",
                target: "runtime",
              },
              {
                bitwardenKey: "DISCORD_BOT_TOKEN",
                envKey: "DISCORD_BOT_TOKEN",
                target: "runtime",
              },
              {
                bitwardenKey: "OPTIONAL_PROXY_PASS",
                envKey: "OPTIONAL_PROXY_PASS",
                target: "runtime",
                required: false,
              },
            ],
          },
          {
            id: "app-a",
            mode: "project",
            description: "multi-environment application",
            repoPath: "app-a",
            mappings: [
              {
                bitwardenKey: "APP_A__PRIVATE_KEY",
                envKey: "PRIVATE_KEY",
                target: ".env.local/.env.preview.local/.env.production.local",
              },
            ],
          },
          {
            id: "app-b",
            mode: "project",
            description: "application with required projections",
            repoPath: "app-b",
            mappings: [
              {
                bitwardenKey: "APP_B__API_KEY",
                envKey: "API_KEY",
                target: ".env.local",
              },
              {
                bitwardenKey: "APP_B__AUTH_TOKEN",
                envKey: "AUTH_TOKEN",
                target: ".env.local",
              },
            ],
          },
        ],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return home;
}

beforeEach(() => {
  process.env.NEXUS_CONTEXT_HOME = createPrivateMapping();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = envSnapshot[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace bitwarden mapping", () => {
  it("loads generic private repo entries", async () => {
    const { loadWorkspaceManifest } = await loadWorkspaceBitwarden();
    const manifest = loadWorkspaceManifest();
    expect(manifest.repos.map((entry: { id: string }) => entry.id)).toEqual(["core", "app-a", "app-b"]);
  });

  it("fails visibly when the private mapping is absent", async () => {
    const { loadWorkspaceManifest } = await loadWorkspaceBitwarden();
    process.env.NEXUS_CONTEXT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bw-missing-"));
    cleanupDirs.push(process.env.NEXUS_CONTEXT_HOME);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
    expect(() => loadWorkspaceManifest()).toThrow(/exit:1/);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/Private workspace mapping is not configured/));
    exit.mockRestore();
    error.mockRestore();
  });

  it("reports missing required values without counting runtime-only optional mappings", async () => {
    const { buildRepoCheckReport, loadWorkspaceManifest, selectRepoEntries } = await loadWorkspaceBitwarden();
    const [core] = selectRepoEntries(loadWorkspaceManifest(), "core");
    const reports = buildRepoCheckReport(
      [core],
      [{ key: "GATEWAY_AUTH_TOKEN" }, { key: "DISCORD_BOT_TOKEN" }],
      { includeOptional: true },
    );

    expect(reports).toHaveLength(1);
    expect(reports[0].complete).toBe(true);
    expect(reports[0].missingRequired).toHaveLength(0);
    expect(reports[0].missingOptional).toHaveLength(0);
  });

  it("reports missing required project projections", async () => {
    const { buildRepoCheckReport, loadWorkspaceManifest, selectRepoEntries } = await loadWorkspaceBitwarden();
    const [appB] = selectRepoEntries(loadWorkspaceManifest(), "app-b");
    const reports = buildRepoCheckReport([appB], [{ key: "APP_B__API_KEY" }]);

    expect(reports[0].complete).toBe(false);
    expect(reports[0].missingRequired.map((item: { bitwardenKey: string }) => item.bitwardenKey)).toEqual([
      "APP_B__AUTH_TOKEN",
    ]);
  });

  it("normalizes multi-target mappings for display", async () => {
    const { loadWorkspaceManifest, selectRepoEntries } = await loadWorkspaceBitwarden();
    const [appA] = selectRepoEntries(loadWorkspaceManifest(), "app-a");
    const mapping = appA.mappings.find((item: { bitwardenKey: string }) => item.bitwardenKey === "APP_A__PRIVATE_KEY");

    expect(mapping.targets).toEqual([".env.local", ".env.preview.local", ".env.production.local"]);
    expect(mapping.target).toBe(".env.local, .env.preview.local, .env.production.local");
  });

  function providerHome(executable: string, accessToken: object = { source: "environment" }) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bw-state-"));
    cleanupDirs.push(home);
    fs.writeFileSync(path.join(home, "config.jsonc"), JSON.stringify({ secrets: { provider: "bitwarden", projectId: "test-project", executable, accessToken } }));
    return home;
  }
  it("reports the explicitly configured file access token source", async () => {
    const { resolveBitwardenProjectState } = await loadWorkspaceBitwarden();
    const home = providerHome("/definitely/missing/bws", { source: "file", path: "token" });
    fs.writeFileSync(path.join(home, "token"), "file-token", { mode: 0o600 });
    const state = resolveBitwardenProjectState({ NEXUS_HOME: home, BWS_ACCESS_TOKEN: "unrelated" });
    expect(state.accessTokenSource).toBe("file");
    expect(state.failure?.code).toBe("bitwarden_executable_not_found");
  });
});
