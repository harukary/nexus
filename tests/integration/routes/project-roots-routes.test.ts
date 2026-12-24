import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { loadNexusConfig, nexusConfigSchema, writeNexusConfig } from "../../../src/config/product-config.js";
import { isMobileOperatorRouteAllowed } from "../../../src/server/http/device-auth.js";
import { createTestApp } from "../../helpers/createTestApp.js";

describe("project folder settings", () => {
  it("saves existing folders and rejects stale or unusable input", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "project-roots-"));
    const folder = path.join(home, "work");
    fs.mkdirSync(folder);
    writeNexusConfig(path.join(home, "config.jsonc"), nexusConfigSchema.parse({}));
    const ctx = createTestApp({ env: { NEXUS_HOME: home } });
    const url = "/api/system/host/project-roots";
    const headers = { authorization: "Bearer test-token" };
    const put = (expectedRoots: string[], roots: string[]) =>
      ctx.app.inject({ method: "PUT", url, headers, payload: { expectedRoots, roots } });
    try {
      expect((await ctx.app.inject({ method: "GET", url, headers })).json()).toEqual({ roots: ["~/workspace"] });
      expect((await put(["~/other"], [folder])).statusCode).toBe(409);
      for (const bad of ["/", path.join(home, "missing"), "relative"]) {
        expect((await put(["~/workspace"], [bad])).statusCode).toBe(400);
      }
      expect((await put(["~/workspace"], [folder])).statusCode).toBe(200);
      expect(loadNexusConfig({ nexusHome: home }).config?.security.deviceProjectRoots).toEqual([folder]);
      expect(isMobileOperatorRouteAllowed("PUT", url)).toBe(true);
    } finally {
      await ctx.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
