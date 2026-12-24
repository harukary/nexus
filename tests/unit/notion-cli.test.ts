import { describe, expect, it } from "vitest";

import { normalizeCallToolResult } from "../../src/integrations/notion/client.js";
import { parseNotionCommandArgs, parseNotionGlobalOptions } from "../../src/integrations/notion/cli.js";

describe("parseNotionCommandArgs", () => {
  it("parses search arguments", () => {
    expect(parseNotionCommandArgs(["search", "--query", "roadmap"])).toEqual({
      kind: "search",
      query: "roadmap"
    });
  });

  it("parses generic tool calls with JSON input", () => {
    expect(
      parseNotionCommandArgs([
        "call",
        "notion-update-page",
        "--input-json",
        "{\"page_id\":\"abc\",\"title\":\"New\"}"
      ])
    ).toEqual({
      kind: "call",
      toolName: "notion-update-page",
      input: {
        page_id: "abc",
        title: "New"
      }
    });
  });

  it("parses login finish with callback URL", () => {
    expect(
      parseNotionCommandArgs([
        "login",
        "finish",
        "--callback-url",
        "http://127.0.0.1/callback?code=abc&state=xyz"
      ])
    ).toEqual({
      kind: "login-finish",
      callbackUrl: "http://127.0.0.1/callback?code=abc&state=xyz",
      code: undefined,
      state: undefined
    });
  });
});

describe("parseNotionGlobalOptions", () => {
  it("extracts profile from global options", () => {
    expect(parseNotionGlobalOptions(["--profile", "work", "search", "--query", "roadmap"])).toEqual({
      profile: "work",
      commandArgs: ["search", "--query", "roadmap"]
    });
  });
});

describe("normalizeCallToolResult", () => {
  it("parses JSON text blocks", () => {
    expect(
      normalizeCallToolResult({
        content: [{ type: "text", text: "{\"ok\":true,\"count\":2}" }]
      })
    ).toEqual({
      isError: false,
      content: [{ type: "text", value: { ok: true, count: 2 } }]
    });
  });
});
