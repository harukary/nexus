import path from "node:path";

type AttachmentPolicy = {
  image?: boolean;
  inlineText?: boolean;
  remoteAutoAttach?: boolean;
};

const ATTACHMENT_POLICIES = new Map<string, AttachmentPolicy>([
  [".png", { image: true, remoteAutoAttach: true }],
  [".jpg", { image: true, remoteAutoAttach: true }],
  [".jpeg", { image: true, remoteAutoAttach: true }],
  [".gif", { image: true, remoteAutoAttach: true }],
  [".webp", { image: true, remoteAutoAttach: true }],
  [".bmp", { image: true, remoteAutoAttach: true }],
  [".svg", { image: true, remoteAutoAttach: true }],
  [".heic", { image: true, remoteAutoAttach: true }],
  [".heif", { image: true, remoteAutoAttach: true }],
  [".mp4", { remoteAutoAttach: true }],
  [".mov", { remoteAutoAttach: true }],
  [".webm", { remoteAutoAttach: true }],
  [".m4v", { remoteAutoAttach: true }],
  [".pdf", { remoteAutoAttach: true }],
  [".epub", {  }],
  [".zip", {  }],
  [".html", {  }],
  [".css", {  }],
  [".md", { inlineText: true }],
  [".markdown", { inlineText: true }],
  [".txt", { inlineText: true }],
  [".log", { inlineText: true }],
  [".json", { inlineText: true }],
  [".yaml", { inlineText: true }],
  [".yml", { inlineText: true }],
  [".csv", { inlineText: true }],
  [".ts", { inlineText: true }],
  [".tsx", { inlineText: true }],
  [".js", { inlineText: true }],
  [".jsx", { inlineText: true }],
  [".mjs", { inlineText: true }],
  [".cjs", { inlineText: true }],
  [".py", { inlineText: true }],
  [".sh", { inlineText: true }],
  [".sql", { inlineText: true }]
]);

export function attachmentExtension(input: string): string {
  const normalized = input.replace(/^file:\/\//i, "");
  if (/^https?:\/\//i.test(normalized)) {
    try {
      return path.extname(new URL(normalized).pathname).toLowerCase();
    } catch {
      return "";
    }
  }
  return path.extname(normalized).toLowerCase();
}

export function isAllowedAttachmentExtension(extension: string): boolean {
  return ATTACHMENT_POLICIES.has(extension.toLowerCase());
}

export function isAutoAttachLocalExtension(extension: string): boolean {
  return isAllowedAttachmentExtension(extension);
}

export function isRemoteAutoAttachExtension(extension: string): boolean {
  return ATTACHMENT_POLICIES.get(extension.toLowerCase())?.remoteAutoAttach === true;
}

export function isInlineTextExtension(extension: string): boolean {
  return ATTACHMENT_POLICIES.get(extension.toLowerCase())?.inlineText === true;
}

export function isImageAttachmentExtension(extension: string): boolean {
  return ATTACHMENT_POLICIES.get(extension.toLowerCase())?.image === true;
}
