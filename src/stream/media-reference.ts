function isLikelyLocalPathToken(value: string): boolean {
  if (!value) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return false;
  }
  if (value.startsWith("./") || value.startsWith("../") || value.startsWith("/") || value.startsWith("~/")) {
    return true;
  }
  if (value.includes("/") || value.includes("\\")) {
    return true;
  }
  return /^[^/\s]+\.[a-z0-9]{1,16}$/i.test(value);
}

export function normalizeMediaInput(raw: string): string | null {
  const trimmed = raw.trim().replace(/^[`"'[{(]+/, "").replace(/[`"'})\],]+$/, "");
  if (!trimmed) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("./") || trimmed.startsWith("../") || trimmed.startsWith("/")) {
    return trimmed;
  }
  if (isLikelyLocalPathToken(trimmed)) {
    return trimmed;
  }
  return null;
}
