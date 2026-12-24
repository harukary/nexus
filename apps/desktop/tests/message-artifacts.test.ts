import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyArtifactKind, formatByteSize, MAX_INLINE_ARTIFACT_BYTES } from "../src/renderer/MessageArtifacts";

describe("MessageArtifacts classification and formatting", () => {
  it("classifies safe inline images, audio, and video without treating SVG/HTML/HEIC as inline", () => {
    expect(classifyArtifactKind({ mimeType: "image/png", sizeBytes: 120 })).toBe("image");
    expect(classifyArtifactKind({ mimeType: "image/jpeg; charset=binary", sizeBytes: 120 })).toBe("image");
    expect(classifyArtifactKind({ mimeType: "image/webp", sizeBytes: 120 })).toBe("image");
    expect(classifyArtifactKind({ mimeType: "image/gif", sizeBytes: 120 })).toBe("image");
    expect(classifyArtifactKind({ mimeType: "image/svg+xml", sizeBytes: 120 })).toBe("file");
    expect(classifyArtifactKind({ mimeType: "image/heic", sizeBytes: 120 })).toBe("file");
    expect(classifyArtifactKind({ mimeType: "text/html", sizeBytes: 120 })).toBe("file");
    expect(classifyArtifactKind({ mimeType: "application/pdf", sizeBytes: 120 })).toBe("file");

    expect(classifyArtifactKind({ mimeType: "audio/mpeg", sizeBytes: 1024 })).toBe("audio");
    expect(classifyArtifactKind({ mimeType: "audio/mp4", sizeBytes: 1024 })).toBe("audio");
    expect(classifyArtifactKind({ mimeType: "audio/wav", sizeBytes: 1024 })).toBe("audio");
    expect(classifyArtifactKind({ mimeType: "audio/ogg", sizeBytes: 1024 })).toBe("audio");
    expect(classifyArtifactKind({ mimeType: "audio/flac", sizeBytes: 1024 })).toBe("audio");
    expect(classifyArtifactKind({ mimeType: "audio/webm", sizeBytes: 1024 })).toBe("audio");

    expect(classifyArtifactKind({ mimeType: "video/mp4", sizeBytes: 2048 })).toBe("video");
    expect(classifyArtifactKind({ mimeType: "video/quicktime", sizeBytes: 2048 })).toBe("video");
    expect(classifyArtifactKind({ mimeType: "video/webm", sizeBytes: 2048 })).toBe("video");

    expect(classifyArtifactKind({ mimeType: "image/png", sizeBytes: 0 })).toBe("file");
    expect(classifyArtifactKind({ mimeType: "video/mp4", sizeBytes: MAX_INLINE_ARTIFACT_BYTES + 1 })).toBe("file");
    expect(classifyArtifactKind(undefined)).toBe("file");
  });

  it("formats byte sizes cleanly", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatByteSize(12 * 1024)).toBe("12 KB");
    expect(formatByteSize(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(formatByteSize(undefined)).toBe("");
  });
});

describe("Desktop media CSP and Markdown security boundaries", () => {
  it("allows blob media in index.html CSP while keeping connect-src/frame-src/object-src locked", () => {
    const html = fs.readFileSync(path.resolve(__dirname, "../index.html"), "utf8");
    expect(html).toContain("media-src 'self' blob:;");
    expect(html).toContain("connect-src 'none';");
    expect(html).toContain("frame-src blob:;");
    expect(html).toContain("object-src 'none';");
    expect(html).not.toContain("media-src 'self' blob: data:");
  });

  it("allows only nexus-artifact image overrides in Markdown and never raw img/video/audio", () => {
    const markdown = fs.readFileSync(path.resolve(__dirname, "../src/renderer/Markdown.tsx"), "utf8");
    expect(markdown).toContain('disallowedElements={["iframe","video","audio","object","embed","script","style"]}');
    expect(markdown).toContain("parseArtifactRefUri");
    expect(markdown).toContain("InlineArtifact");
    expect(markdown).toContain("return null;");
  });
});
