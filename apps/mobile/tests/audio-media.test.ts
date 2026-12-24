import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  clampSeekRatio,
  formatAudioTime,
  isPlayableAudioMeta,
  isPlayableAudioMime,
  MAX_INLINE_AUDIO_BYTES,
  resolveSeekSeconds
} from "../src/utils/audioMedia";
import { extractArtifactRefIds, matchStandaloneArtifactLine, parseArtifactRefUri } from "@nexus/client/artifactRef";
import { parseMarkdownBlocks } from "../src/utils/markdownParse";
import { MESSAGES } from "../src/i18n/messages";

describe("mobile audio media helpers", () => {
  it("accepts only safe supported audio MIME types within size limits", () => {
    expect(isPlayableAudioMime("audio/mpeg")).toBe(true);
    expect(isPlayableAudioMime("audio/mp4; codecs=mp4a.40.2")).toBe(true);
    expect(isPlayableAudioMime("audio/aac")).toBe(true);
    expect(isPlayableAudioMime("audio/wav")).toBe(true);
    expect(isPlayableAudioMime("audio/ogg")).toBe(true);
    expect(isPlayableAudioMime("audio/webm")).toBe(true);
    expect(isPlayableAudioMime("audio/flac")).toBe(true);

    expect(isPlayableAudioMime("video/mp4")).toBe(false);
    expect(isPlayableAudioMime("image/png")).toBe(false);
    expect(isPlayableAudioMime("text/html")).toBe(false);
    expect(isPlayableAudioMime(undefined)).toBe(false);

    expect(isPlayableAudioMeta({ id: "art_1", fileName: "clip.mp3", mimeType: "audio/mpeg", sizeBytes: 1024 })).toBe(true);
    expect(isPlayableAudioMeta({ id: "art_2", fileName: "empty.mp3", mimeType: "audio/mpeg", sizeBytes: 0 })).toBe(false);
    expect(
      isPlayableAudioMeta({
        id: "art_3",
        fileName: "huge.wav",
        mimeType: "audio/wav",
        sizeBytes: MAX_INLINE_AUDIO_BYTES + 1
      })
    ).toBe(false);
    expect(isPlayableAudioMeta(undefined)).toBe(false);
  });

  it("formats durations and clamps seek values safely", () => {
    expect(formatAudioTime(0)).toBe("0:00");
    expect(formatAudioTime(9.8)).toBe("0:09");
    expect(formatAudioTime(65)).toBe("1:05");
    expect(formatAudioTime(3723)).toBe("1:02:03");
    expect(formatAudioTime(Number.NaN)).toBe("0:00");
    expect(formatAudioTime(-5)).toBe("0:00");

    expect(clampSeekRatio(-0.5)).toBe(0);
    expect(clampSeekRatio(0.42)).toBe(0.42);
    expect(clampSeekRatio(1.7)).toBe(1);
    expect(clampSeekRatio(Number.NaN)).toBe(0);

    expect(resolveSeekSeconds(0.5, 120)).toBe(60);
    expect(resolveSeekSeconds(2, 120)).toBe(120);
    expect(resolveSeekSeconds(0.5, 0)).toBe(0);
  });

  it("keeps recording and background permissions disabled in app.json", () => {
    const appJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../app.json"), "utf8")) as {
      expo: {
        android?: { blockedPermissions?: string[] };
        plugins?: Array<string | [string, Record<string, unknown>]>;
      };
    };
    expect(appJson.expo.android?.blockedPermissions).toContain("android.permission.RECORD_AUDIO");
    const audioPlugin = appJson.expo.plugins?.find((item) => Array.isArray(item) && item[0] === "expo-audio");
    expect(audioPlugin).toEqual([
      "expo-audio",
      {
        microphonePermission: false,
        recordAudioAndroid: false,
        enableBackgroundRecording: false,
        enableBackgroundPlayback: false
      }
    ]);
  });

  it("defines English accessibility labels for audio controls in MESSAGES.en", () => {
    expect(MESSAGES.en.audioPlay).toBeTruthy();
    expect(MESSAGES.en.audioPause).toBeTruthy();
    expect(MESSAGES.en.audioSeek).toBeTruthy();
    expect(MESSAGES.en.audioShare).toContain("{name}");
    expect(MESSAGES.en.audioLoading).toBeTruthy();
    expect(MESSAGES.en.audioUnavailable).toBeTruthy();
    expect(MESSAGES.en.audioRetry).toBeTruthy();
  });

  it("parses standalone nexus-artifact markdown lines without matching code blocks or file URLs", () => {
    const id = "art_01b0b3f8-04b2-4c2f-a0b9-2c261809f32a";
    expect(parseArtifactRefUri(`nexus-artifact:${id}`)).toBe(id);
    expect(parseArtifactRefUri("file:///etc/passwd")).toBeNull();
    expect(parseArtifactRefUri("https://example.com/a.png")).toBeNull();
    expect(matchStandaloneArtifactLine(`![Voice preview](nexus-artifact:${id})`)).toEqual({
      artifactId: id,
      alt: "Voice preview"
    });
    const markdown = [
      "Summary before.",
      `![Banner](nexus-artifact:${id})`,
      "```markdown",
      "![Ignored](nexus-artifact:art_11111111-1111-4111-8111-111111111111)",
      "```",
      "Summary after."
    ].join("\n");
    expect(extractArtifactRefIds(markdown)).toEqual([id]);
    const blocks = parseMarkdownBlocks(markdown);
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "artifact", "code", "paragraph"]);
    expect(blocks[1]).toMatchObject({ type: "artifact", artifactId: id, alt: "Banner" });
  });
});
