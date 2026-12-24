/**
 * Parses both ISO-8601 timestamps and SQLite UTC timestamps ("YYYY-MM-DD HH:MM:SS")
 * consistently as UTC before converting to local display time.
 */
export function parseServerTimestamp(raw: string): Date {
  const trimmed = raw.trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  return new Date(normalized);
}

export function formatShortClockTime(raw: string): string {
  const d = parseServerTimestamp(raw);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatMonthDayTime(raw: string): string {
  const d = parseServerTimestamp(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Clock time within the past 24 hours, otherwise the date. */
export function formatListTime(raw: string, now = new Date()): string {
  const d = parseServerTimestamp(raw);
  if (Number.isNaN(d.getTime())) return "";
  if (now.getTime() - d.getTime() < 24 * 60 * 60 * 1000) return formatShortClockTime(raw);
  const date = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? date : `${d.getFullYear()}/${date}`;
}

/** Strips leading Markdown syntax for single-line conversation list previews. */
export function stripMarkdownPreview(raw: string): string {
  return raw
    .replace(/\r?\n+/g, " ")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/^\s*>\s+/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .trim();
}
