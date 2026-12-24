import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  extractAssistantStreamOutputFromRawEvent,
  extractAssistantStreamOutputFromStoredEvent
} from "../../src/stream/assistant-output.js";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("assistant-output", () => {
  it("decodes Codex snapshots and completed items with distinct stages", () => {

    const first = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/updated",
      payloadJson: JSON.stringify({
        threadId: "thread-1",
        item: {
          type: "agentMessage",
          text: "Hello"
        }
      })
    });
    expect(first).not.toBeNull();
    expect(first?.stage).toBe("snapshot");

    const second = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/updated",
      payloadJson: JSON.stringify({
        threadId: "thread-1",
        item: {
          type: "agentMessage",
          text: "Hello world"
        }
      })
    });
    expect(second?.stage).toBe("snapshot");

    const completed = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-1",
        item: {
          type: "agentMessage",
          text: "Hello world"
        }
      })
    });
    expect(completed).toMatchObject({
      threadId: "thread-1",
      text: "Hello world",
      stage: "completed"
    });
  });

  it("ignores Codex reasoning summary deltas", () => {
    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/reasoning/summaryTextDelta",
      payloadJson: JSON.stringify({
        threadId: "thread-r",
        delta: "Checking the next file."
      })
    });

    expect(extracted).toBeNull();
  });

  it("extracts Codex completed reasoning items as message-level outputs", () => {
    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-r",
        item: {
          type: "reasoning",
          summary: ["Checking the next file.", "Verifying the output."]
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-r",
      text: "Checking the next file.\n\nVerifying the output.",
      mediaUrls: [],
      kind: "reasoning",
      stage: "completed"
    });
  });

  it("extracts stored opencode intermediate agent messages from stream_event", () => {
    const extracted = extractAssistantStreamOutputFromStoredEvent({
      backend: "opencode",
      eventType: "stream_event",
      payloadJson: JSON.stringify({
        workspaceId: "default",
        threadId: "session-1",
        item: {
          type: "agentMessage",
          text: "Now let me run TypeScript check."
        }
      })
    });

    expect(extracted).toEqual({
      backend: "opencode",
      workspaceId: "default",
      threadId: "session-1",
      text: "Now let me run TypeScript check.",
      mediaUrls: [],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("keeps bundled OpenCode completed assistant parts together on a single output", () => {
    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "opencode",
      method: "item/completed",
      payloadJson: JSON.stringify({
        workspace_id: "default",
        thread_id: "session-1",
        item: {
          type: "agentMessage",
          text: "Ship the simpler version first.",
          mediaUrls: [],
          parts: [
            {
              kind: "reasoning",
              text: "Thinking through the tradeoffs."
            },
            {
              kind: "assistant",
              text: "Ship the simpler version first.",
              mediaUrls: []
            }
          ]
        }
      })
    });

    expect(extracted).toEqual({
      backend: "opencode",
      workspaceId: "default",
      threadId: "session-1",
      text: "Ship the simpler version first.",
      mediaUrls: [],
      kind: "assistant",
      stage: "completed",
      parts: [
        {
          kind: "reasoning",
          text: "Thinking through the tradeoffs.",
          mediaUrls: []
        },
        {
          kind: "assistant",
          text: "Ship the simpler version first.",
          mediaUrls: []
        }
      ]
    });
  });

  it("extracts markdown-linked local images from assistant messages", () => {
    const tmpDir = makeTempDir("assistant-output-");
    const imagePath = path.join(tmpDir, "app-iphone-review-redesign-2.png");
    fs.writeFileSync(imagePath, "placeholder");

    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-media",
        item: {
          type: "agentMessage",
          text: `復習タブの確認用スクショです。\n\n- [復習タブ](${imagePath})`
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-media",
      text: "復習タブの確認用スクショです。\n\n- 復習タブ",
      mediaUrls: [imagePath],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("keeps non-media markdown links as visible text instead of auto-attaching them", () => {
    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-doc-link",
        item: {
          type: "agentMessage",
          text: "手順はこちら:\n\n- [導入ガイド](https://example.com/docs/install)"
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-doc-link",
      text: "手順はこちら:\n\n- [導入ガイド](https://example.com/docs/install)",
      mediaUrls: [],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts markdown-linked remote images as media attachments", () => {
    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-remote-media",
        item: {
          type: "agentMessage",
          text: "共有画像です。\n\n- [プレビュー](https://example.com/generated/preview.png)"
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-remote-media",
      text: "共有画像です。\n\n- プレビュー",
      mediaUrls: ["https://example.com/generated/preview.png"],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts bullet-listed backtick local paths as media attachments", () => {
    const tmpDir = makeTempDir("assistant-output-");
    const firstImagePath = path.join(tmpDir, "first image.png");
    const secondImagePath = path.join(tmpDir, "second.png");
    fs.writeFileSync(firstImagePath, "placeholder");
    fs.writeFileSync(secondImagePath, "placeholder");

    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-bullet-media",
        item: {
          type: "agentMessage",
          text: `添付はこの2枚です。\n\n- \`${firstImagePath}\`\n- \`${secondImagePath}\``
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-bullet-media",
      text: "添付はこの2枚です。",
      mediaUrls: [firstImagePath, secondImagePath],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts plain local epub paths as media attachments", () => {
    const tmpDir = makeTempDir("assistant-output-");
    const epubPath = path.join(tmpDir, "book.epub");
    fs.writeFileSync(epubPath, "placeholder");

    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-epub-media",
        item: {
          type: "agentMessage",
          text: epubPath
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-epub-media",
      text: "",
      mediaUrls: [epubPath],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts plain local zip paths as media attachments", () => {
    const tmpDir = makeTempDir("assistant-output-");
    const zipPath = path.join(tmpDir, "book.zip");
    fs.writeFileSync(zipPath, "placeholder");

    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-zip-media",
        item: {
          type: "agentMessage",
          text: zipPath
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-zip-media",
      text: "",
      mediaUrls: [zipPath],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts plain local html and css paths as media attachments", () => {
    const tmpDir = makeTempDir("assistant-output-");
    const htmlPath = path.join(tmpDir, "wedding.html");
    const cssPath = path.join(tmpDir, "styles.css");
    fs.writeFileSync(htmlPath, "<html></html>");
    fs.writeFileSync(cssPath, "body {}");

    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      resolutionRoot: tmpDir,
      payloadJson: JSON.stringify({
        threadId: "thread-html-css-media",
        item: {
          type: "agentMessage",
          text: `${htmlPath}\n${cssPath}`
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-html-css-media",
      text: "",
      mediaUrls: [htmlPath, cssPath],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts markdown image syntax as remote media without leaving visible placeholder text", () => {
    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-remote-markdown-image",
        item: {
          type: "agentMessage",
          text: "画像です。\n\n![preview](https://example.com/generated/preview.png)"
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-remote-markdown-image",
      text: "画像です。",
      mediaUrls: ["https://example.com/generated/preview.png"],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts structured output_text and output_image content from raw assistant messages", () => {
    const tmpDir = makeTempDir("assistant-output-");
    const imagePath = path.join(tmpDir, "preview.png");
    fs.writeFileSync(imagePath, "placeholder");

    const extracted = extractAssistantStreamOutputFromRawEvent({
      backend: "codex",
      method: "item/completed",
      payloadJson: JSON.stringify({
        threadId: "thread-structured",
        item: {
          type: "agentMessage",
          content: [
            { type: "output_text", text: "generated preview" },
            { type: "output_image", imageUrl: imagePath }
          ]
        }
      })
    });

    expect(extracted).toEqual({
      backend: "codex",
      threadId: "thread-structured",
      text: "generated preview",
      mediaUrls: [imagePath],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts stored assistant.output_completed content arrays for opencode", () => {
    const tmpDir = makeTempDir("assistant-output-");
    const imagePath = path.join(tmpDir, "preview.png");
    fs.writeFileSync(imagePath, "placeholder");

    const extracted = extractAssistantStreamOutputFromStoredEvent({
      backend: "opencode",
      eventType: "assistant.output_completed",
      payloadJson: JSON.stringify({
        workspaceId: "default",
        threadId: "session-structured",
        item: {
          type: "agentMessage",
          content: [
            { type: "text", text: "Build complete." },
            { type: "image", path: imagePath }
          ]
        }
      })
    });

    expect(extracted).toEqual({
      backend: "opencode",
      workspaceId: "default",
      threadId: "session-structured",
      text: "Build complete.",
      mediaUrls: [imagePath],
      kind: "assistant",
      stage: "completed"
    });
  });

  it("extracts local markdown images on completed Antigravity items while keeping snapshots literal", () => {
    const tmpDir = makeTempDir("assistant-output-antigravity-");
    const imagePath = path.join(tmpDir, "density-dark.jpg");
    fs.writeFileSync(imagePath, "placeholder");
    const markdown = `比較画像です。\n\n![Density Dark](file://${imagePath})`;

    const snapshot = extractAssistantStreamOutputFromRawEvent({
      backend: "antigravity",
      method: "item/updated",
      resolutionRoot: tmpDir,
      payloadJson: JSON.stringify({
        threadId: "ag-session-1",
        item: { type: "agentMessage", text: markdown }
      })
    });
    expect(snapshot).toEqual({
      backend: "antigravity",
      threadId: "ag-session-1",
      text: markdown,
      mediaUrls: [],
      kind: "assistant",
      stage: "snapshot",
      phase: "intermediate"
    });

    const completed = extractAssistantStreamOutputFromRawEvent({
      backend: "antigravity",
      method: "item/completed",
      resolutionRoot: tmpDir,
      payloadJson: JSON.stringify({
        threadId: "ag-session-1",
        item: { type: "agentMessage", text: markdown, phase: "final_answer" }
      })
    });
    expect(completed).toEqual({
      backend: "antigravity",
      threadId: "ag-session-1",
      text: "比較画像です。",
      mediaUrls: [`file://${imagePath}`],
      kind: "assistant",
      stage: "completed",
      phase: "final"
    });
  });
});
