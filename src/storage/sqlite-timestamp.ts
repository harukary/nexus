export function parseSqliteTimestampMs(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const normalized = value.trim().replace(" ", "T");
  if (!normalized) {
    return null;
  }
  const withZone = normalized.endsWith("Z") ? normalized : `${normalized}Z`;
  const ms = Date.parse(withZone);
  return Number.isFinite(ms) ? ms : null;
}
