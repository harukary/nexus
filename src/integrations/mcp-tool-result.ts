import { isDeepStrictEqual } from "node:util";

export interface McpCallToolResult {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean | undefined;
}

export function normalizeCallToolResult(result: McpCallToolResult): unknown {
  const extraContent = result.content.filter((block) => {
    if (block.type !== "text" || result.structuredContent === undefined || Object.keys(block).some(key => key !== "type" && key !== "text")) return true;
    try { return !isDeepStrictEqual(JSON.parse(String(block.text)), result.structuredContent); }
    catch { return true; }
  });
  if (result.structuredContent !== undefined && result.isError !== true && extraContent.length === 0) {
    return result.structuredContent;
  }

  return {
    isError: result.isError ?? false,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    content: extraContent.map((block) => {
      if (block.type === "text") {
        const text = typeof block.text === "string" ? block.text : "";
        const { text: _text, ...metadata } = block;
        try {
          return { ...metadata, type: "text", value: JSON.parse(text) };
        } catch {
          return { ...metadata, type: "text", value: text };
        }
      }

      return { ...block };
    })
  };
}
