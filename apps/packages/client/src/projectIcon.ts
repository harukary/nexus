export const PROJECT_ICON_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
export const PROJECT_ICON_MAX_BYTES = 2 * 1024 * 1024;

export function isProjectIconPath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\")) return false;
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return false;
  const dot = trimmed.lastIndexOf(".");
  if (dot < 0) return false;
  return PROJECT_ICON_EXTENSIONS.has(trimmed.slice(dot).toLowerCase());
}

export function projectIconFileName(filePath: string): string {
  return filePath.split("/").pop() || filePath;
}
