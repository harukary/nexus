import { describe, expect, it } from "vitest";
import {
  estimateTableColumnWidths,
  isFileSchemeUrl,
  isSafeExternalUrl,
  parseInlineMarkdown,
  parseMarkdownBlocks
} from "../src/utils/markdownParse";

describe("markdownParse", () => {
  it("parses horizontal rules, headings, numbered lists, and bullet lists distinctly", () => {
    const blocks = parseMarkdownBlocks(
      [
        "段落です",
        "---",
        "### 1. 現状の課題",
        "- 箇条書き",
        "1. 番号付き",
        "2. 二番目"
      ].join("\n")
    );
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "hr", "heading", "list"]);
    expect(blocks[3]?.items).toEqual([
      { marker: "•", text: "箇条書き" },
      { marker: "1.", text: "番号付き" },
      { marker: "2.", text: "二番目" }
    ]);
  });

  it("parses nested inline code inside bold text", () => {
    const tokens = parseInlineMarkdown("結論から言うと、**「`Send` 文字と右端の `v`」を廃止**します。");
    expect(tokens).toEqual([
      { type: "text", text: "結論から言うと、" },
      {
        type: "bold",
        children: [
          { type: "text", text: "「" },
          { type: "code", text: "Send" },
          { type: "text", text: " 文字と右端の " },
          { type: "code", text: "v" },
          { type: "text", text: "」を廃止" }
        ]
      },
      { type: "text", text: "します。" }
    ]);
  });

  it("parses file:// and https:// links and classifies schemes safely", () => {
    const tokens = parseInlineMarkdown(
      "詳細は [FloatingComposer.tsx](file:///Users/demo/FloatingComposer.tsx#L280-L297) と [Docs](https://example.com/docs) 参照"
    );
    expect(tokens).toEqual([
      { type: "text", text: "詳細は " },
      { type: "link", label: "FloatingComposer.tsx", url: "file:///Users/demo/FloatingComposer.tsx#L280-L297" },
      { type: "text", text: " と " },
      { type: "link", label: "Docs", url: "https://example.com/docs" },
      { type: "text", text: " 参照" }
    ]);
    expect(isFileSchemeUrl("file:///Users/demo/a.ts#L1")).toBe(true);
    expect(isSafeExternalUrl("https://example.com/docs")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
  });

  it("parses italics without matching snake_case identifiers", () => {
    expect(parseInlineMarkdown("use snake_case_name and *emphasis*")).toEqual([
      { type: "text", text: "use snake_case_name and " },
      { type: "italic", children: [{ type: "text", text: "emphasis" }] }
    ]);
  });

  it("estimates bounded, aligned column widths for markdown tables", () => {
    const widths = estimateTableColumnWidths(
      [
        ["ID", "名前", "説明"],
        ["a", "短い値", "とても長い説明文がここに入り続けてスマホ幅を超える場合は上限で折り返されるようにします。"]
      ],
      14
    );
    expect(widths).toHaveLength(3);
    expect(widths[0]).toBe(92); // minWidth floor
    expect(widths[1]).toBeGreaterThanOrEqual(92);
    expect(widths[2]).toBe(240); // maxWidth cap
  });

  it("converts <br> tags to newlines in markdown table cells outside inline code", () => {
    const blocks = parseMarkdownBlocks(
      [
        "| 項目 | 状態 |",
        "| --- | --- |",
        "| **Host**<br>（`host_loopback`） | OK<br/>`<br>` |"
      ].join("\n")
    );
    expect(blocks[0]?.type).toBe("table");
    expect(blocks[0]?.rows?.[1]).toEqual([
      "**Host**\n（`host_loopback`）",
      "OK\n`<br>`"
    ]);
    // Column width measures longest single line rather than concatenating wrapped lines.
    const widths = estimateTableColumnWidths(blocks[0]!.rows!, 14);
    expect(widths[1]).toBeLessThan(150);
  });
});
