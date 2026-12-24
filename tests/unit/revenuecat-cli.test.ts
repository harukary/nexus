import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  normalizeCallToolResult,
  resolveRevenueCatAuthStatus,
  resolveRevenueCatTool,
  searchRevenueCatTools
} from "../../src/integrations/revenuecat/client.js";
import {
  parseRevenueCatCommandArgs,
  parseRevenueCatGlobalOptions
} from "../../src/integrations/revenuecat/cli.js";

describe("parseRevenueCatCommandArgs", () => {
  it("parses find-tools arguments", () => {
    expect(parseRevenueCatCommandArgs(["find-tools", "--query", "customer"])).toEqual({
      kind: "find-tools",
      query: "customer"
    });
  });

  it("parses describe-tool arguments", () => {
    expect(parseRevenueCatCommandArgs(["describe-tool", "list apps"])).toEqual({
      kind: "describe-tool",
      toolName: "list apps"
    });
  });

  it("parses generic tool calls with JSON input", () => {
    expect(
      parseRevenueCatCommandArgs([
        "call",
        "list-apps",
        "--input-json",
        "{\"project_id\":\"proj_123\"}"
      ])
    ).toEqual({
      kind: "call",
      toolName: "list-apps",
      input: {
        project_id: "proj_123"
      }
    });
  });
});

describe("parseRevenueCatGlobalOptions", () => {
  it("extracts api key env and mcp url", () => {
    expect(
      parseRevenueCatGlobalOptions([
        "--api-key-env",
        "RC_TOKEN_ALT",
        "--mcp-url",
        "https://example.test/mcp",
        "status"
      ])
    ).toEqual({
      apiKeyEnv: "RC_TOKEN_ALT",
      mcpUrl: "https://example.test/mcp",
      commandArgs: ["status"]
    });
  });
});

describe("searchRevenueCatTools", () => {
  const tools = [
    { name: "list-apps", description: "List apps for a project" },
    { name: "get-customer", description: "Get a customer by app and customer id" },
    { name: "list-entitlements", description: "List entitlements" }
  ];

  it("filters by name and description tokens", () => {
    expect(searchRevenueCatTools(tools, "customer app")).toEqual([tools[1]]);
  });
});

describe("resolveRevenueCatTool", () => {
  const tools = [
    { name: "list-apps", description: "List apps" },
    { name: "list-entitlements", description: "List entitlements" }
  ];

  it("resolves a unique query", () => {
    expect(resolveRevenueCatTool(tools, "entitlements")).toEqual(tools[1]);
  });
});

describe("normalizeCallToolResult", () => {
  it("parses JSON text blocks", () => {
    expect(
      normalizeCallToolResult({
        content: [{ type: "text", text: "{\"ok\":true,\"count\":1}" }]
      })
    ).toEqual({
      isError: false,
      content: [{ type: "text", value: { ok: true, count: 1 } }]
    });
  });
});

describe("resolveRevenueCatAuthStatus", () => {
  it("resolves shared_oauth when shared oauth file exists and env is unset", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-oauth-test-"));
    const oauthPath = path.join(tmpDir, "oauth.json");
    fs.writeFileSync(
      oauthPath,
      JSON.stringify({
        client_id: "TUNQIENMSSBQcm94eQ==",
        access_token: "test-shared-token",
        refresh_token: "test-refresh-token"
      }),
      "utf8"
    );
    try {
      expect(
        resolveRevenueCatAuthStatus({
          apiKeyEnv: "RC_TEST_UNSET_ENV_KEY",
          sharedOAuthPath: oauthPath
        })
      ).toEqual({
        apiKeyPresent: true,
        authSource: "shared_oauth"
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
