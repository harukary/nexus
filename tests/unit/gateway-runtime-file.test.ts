import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gatewayRuntimeFilePath, publishGatewayRuntime, withdrawGatewayRuntime } from "../../src/server/gateway-runtime-file.js";
// @ts-expect-error JavaScript CLI helper without type declarations.
import { buildGatewayEnv, readGatewayRuntime } from "../../scripts/cli/lib/cli-common.mjs";

describe("gateway runtime credential file", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gateway-runtime-"));
    vi.stubEnv("NEXUS_BASE_URL", "");
    vi.stubEnv("GATEWAY_PORT", "");
    vi.stubEnv("NEXUS_HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("publishes an owner-only file that the CLI reads for the live local gateway", () => {
    publishGatewayRuntime({ nexusHome: home, port: 18999, token: "published-token" });
    expect(fs.statSync(gatewayRuntimeFilePath(home)).mode & 0o777).toBe(0o600);
    expect(readGatewayRuntime(home)).toEqual({ port: 18999, token: "published-token" });
    expect(buildGatewayEnv({ NEXUS_HOME: home, GATEWAY_AUTH_TOKEN: "provider-token" }))
      .toEqual({ token: "published-token", baseUrl: "http://127.0.0.1:18999" });
  });

  it("sends the published credential only to the publishing loopback gateway", () => {
    publishGatewayRuntime({ nexusHome: home, port: 18999, token: "published-token" });
    const dotenv = { NEXUS_HOME: home, GATEWAY_AUTH_TOKEN: "provider-token" };
    for (const other of [
      "http://127.0.0.1:19000", "https://127.0.0.1:18999", "http://example.com:18999",
      "http://localhost:18999", "http://[::1]:18999", "http://127.0.0.1:18999/proxy",
      "http://127.0.0.1:18999/?query=1", "http://127.0.0.1:18999/#fragment"
    ]) {
      vi.stubEnv("NEXUS_BASE_URL", other);
      expect(buildGatewayEnv(dotenv).token).toBe("provider-token");
    }
    // Provider processes receive the publishing gateway itself as NEXUS_BASE_URL.
    for (const local of ["http://127.0.0.1:18999", "http://127.0.0.1:18999/"]) {
      vi.stubEnv("NEXUS_BASE_URL", local);
      expect(buildGatewayEnv(dotenv)).toEqual({ token: "published-token", baseUrl: "http://127.0.0.1:18999" });
      vi.stubEnv("GATEWAY_PORT", "19000");
      expect(buildGatewayEnv(dotenv).token).toBe("provider-token");
      vi.stubEnv("GATEWAY_PORT", "");
    }
    vi.stubEnv("NEXUS_BASE_URL", "");
    vi.stubEnv("GATEWAY_PORT", "19000");
    expect(buildGatewayEnv(dotenv)).toEqual({ token: "provider-token", baseUrl: "http://127.0.0.1:19000" });
    vi.stubEnv("GATEWAY_PORT", "18999");
    expect(buildGatewayEnv(dotenv).token).toBe("published-token");
  });

  it("ignores files from dead processes or with loose permissions", () => {
    publishGatewayRuntime({ nexusHome: home, port: 18999, token: "t", pid: 2 ** 22 + 12345 });
    expect(readGatewayRuntime(home)).toBeNull();
    publishGatewayRuntime({ nexusHome: home, port: 18999, token: "t" });
    fs.chmodSync(gatewayRuntimeFilePath(home), 0o644);
    expect(readGatewayRuntime(home)).toBeNull();
  });

  it("is withdrawn only by the publishing process", () => {
    publishGatewayRuntime({ nexusHome: home, port: 18999, token: "t" });
    withdrawGatewayRuntime(home, process.pid + 1);
    expect(fs.existsSync(gatewayRuntimeFilePath(home))).toBe(true);
    withdrawGatewayRuntime(home);
    expect(fs.existsSync(gatewayRuntimeFilePath(home))).toBe(false);
  });
});
