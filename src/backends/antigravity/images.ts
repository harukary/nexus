import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { BackendLocalAttachment } from "../contract.js";
import { ANTIGRAVITY_IMAGE_MAX_BYTES, AntigravityPolicyError } from "./policy.js";

export type AcpPromptBlock = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

function isImage(bytes: Buffer, mimeType: string): boolean {
  if (mimeType === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mimeType === "image/jpeg") return bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  return mimeType === "image/webp" && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
}

/** The conversation service resolves artifact IDs before passing trusted local references. */
export async function buildAcpPrompt(text: string, attachments: readonly BackendLocalAttachment[]): Promise<AcpPromptBlock[]> {
  const prompt: AcpPromptBlock[] = text.trim() ? [{ type: "text", text }] : [];
  let remaining = ANTIGRAVITY_IMAGE_MAX_BYTES;
  for (const attachment of attachments) {
    try {
      const file = await open(attachment.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new AntigravityPolicyError("attachment_download");
        if (stat.size > remaining) throw new AntigravityPolicyError("attachment_size");
        if (stat.size !== attachment.sizeBytes) throw new AntigravityPolicyError("attachment_download");
        // Bound the read even if the file grows after stat().
        const buffer = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== stat.size) throw new AntigravityPolicyError("attachment_download");
        const bytes = buffer.subarray(0, length);
        const mimeType = attachment.mimeType;
        if (!isImage(bytes, mimeType)) throw new AntigravityPolicyError("attachment_type");
        remaining -= length;
        prompt.push({ type: "image", mimeType, data: bytes.toString("base64") });
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error instanceof AntigravityPolicyError) throw error;
      throw new AntigravityPolicyError("attachment_download");
    }
  }
  return prompt;
}
