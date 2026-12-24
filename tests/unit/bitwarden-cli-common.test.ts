import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSecretResolver, loadSecretSettings, resolveBitwardenAccessToken } from "../../src/config/secret-resolver.mjs";

const dirs: string[] = [];
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-secret-home-"));
  dirs.push(home);
  return home;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("explicit secret provider configuration", () => {
  it("uses the selected bootstrap file rather than an inherited token", () => {
    const home = makeHome();
    const file = path.join(home, "token");
    fs.writeFileSync(file, "file-token", { mode: 0o600 });
    const settings = { provider: "bitwarden", projectId: "fixture", executable: "bws", accessToken: { source: "file", path: file } } as const;
    expect(resolveBitwardenAccessToken({ NEXUS_HOME: home, BWS_ACCESS_TOKEN: "unrelated" }, settings)).toBe("file-token");
    fs.unlinkSync(file);
    expect(resolveBitwardenAccessToken({ NEXUS_HOME: home, BWS_ACCESS_TOKEN: "unrelated" }, settings)).toBeNull();
  });
  it("does not fall back to files when environment bootstrap is selected", () => {
    const home = makeHome();
    fs.writeFileSync(path.join(home, ".bitwarden-access-token"), "file-token", { mode: 0o600 });
    const settings = { provider: "bitwarden", projectId: "fixture", executable: "bws", accessToken: { source: "environment" } } as const;
    expect(resolveBitwardenAccessToken({ NEXUS_HOME: home }, settings)).toBeNull();
    expect(resolveBitwardenAccessToken({ NEXUS_HOME: home, BWS_ACCESS_TOKEN: "env-token" }, settings)).toBe("env-token");
  });
  it("never reads retired runtime caches and accepts protected local secrets", () => {
    const home = makeHome();
    fs.mkdirSync(path.join(home, "run"));
    fs.writeFileSync(path.join(home, "run", "runtime-secrets.env"), "OLD=stale-token\n", { mode: 0o600 });
    fs.writeFileSync(path.join(home, ".env.secret"), "KEY=local-key\n", { mode: 0o600 });
    const resolver = createSecretResolver({ NEXUS_HOME: home });
    expect(resolver.resolve("OLD")).toBeUndefined();
    expect(resolver.resolve("KEY")).toBe("local-key");
    expect(resolver.check("BWS_ACCESS_TOKEN")).toBe("invalid_name");
    fs.chmodSync(path.join(home, ".env.secret"), 0o644);
    expect(createSecretResolver({ NEXUS_HOME: home }).check("KEY")).toBe("unavailable");
  });
  it("requires an explicit migration of legacy Bitwarden configuration", () => {
    const home = makeHome();
    fs.writeFileSync(path.join(home, ".bitwarden.env"), "BITWARDEN_SECRETS_ENABLED=true\n", { mode: 0o600 });
    expect(() => loadSecretSettings({ NEXUS_HOME: home })).toThrow("secrets_config_migration_required");
  });
});
