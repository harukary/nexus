import { describe, expect, it } from "vitest";

import { loadEnv } from "../../src/config/env.js";
import { assertRequiredSecrets, evaluateSecrets } from "../../src/config/secrets.js";

describe("secret policy", () => {
  it("requires only authenticated native API credentials at startup", () => {
    const env = loadEnv({GATEWAY_AUTH_TOKEN:"token"});
    expect(evaluateSecrets(env).missingRequired).toEqual([]);
    expect(evaluateSecrets(env).status.map(value=>value.name)).toEqual(["GATEWAY_AUTH_TOKEN"]);
    expect(() => assertRequiredSecrets(env)).not.toThrow();
    expect(() => loadEnv({ GATEWAY_AUTH_TOKEN: "" })).toThrow(/GATEWAY_AUTH_TOKEN is required/);
  });

  it("loads retention and auto-vacuum defaults", () => {
    const env = loadEnv({
      GATEWAY_AUTH_TOKEN: "token",
      DISCORD_ENABLED: "false"
    });

    expect(env.CODEX_BACKEND_EVENT_MAX_ROWS).toBe(500000);
    expect(env.SQLITE_AUTO_VACUUM_MIN_DELETED_ROWS).toBe(25000);
    expect(env.SQLITE_AUTO_VACUUM_MIN_INTERVAL_MINUTES).toBe(720);
  });
});
