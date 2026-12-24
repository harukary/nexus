import { expect, it } from "vitest";
import { normalizeCallToolResult } from "../../src/integrations/mcp-tool-result.js";

it("preserves structured tool errors and their diagnostic content", () => {
  expect(normalizeCallToolResult({ isError: true, structuredContent: { code: "DENIED" },
    content: [{ type: "text", text: "Permission denied" }] })).toEqual({
      isError: true, structuredContent: { code: "DENIED" }, content: [{ type: "text", value: "Permission denied" }]
    });
});
it("does not duplicate successful structured JSON", () => {
  expect(normalizeCallToolResult({ structuredContent: { id: 1 },
    content: [{ type: "text", text: '{"id":1}' }] })).toEqual({ id: 1 });
});
it("preserves supplementary resource and image payloads", () => {
  const resource = { type: "resource", resource: { uri: "test://document", text: "evidence" } };
  const image = { type: "image", mimeType: "image/png", data: "example", _meta: { detail: "original" } };
  expect(normalizeCallToolResult({ structuredContent: { id: 1 }, content: [
    { type: "text", text: '{"id":1}' }, resource, image
  ] })).toEqual({ isError: false, structuredContent: { id: 1 }, content: [resource, image] });
});
