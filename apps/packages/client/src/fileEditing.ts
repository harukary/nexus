export function editorText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

/** Keep the original raw separators around a native TextInput change. */
export function applyEditorChange(raw: string, next: string): string {
  const previous = editorText(raw);
  if (previous === next) return raw;

  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let oldEnd = previous.length;
  let newEnd = next.length;
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const preferred = raw.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  let rawStart = start;
  let rawEnd = oldEnd;
  let extra = 0;
  for (const match of raw.matchAll(/\r\n/g)) {
    const offset = match.index - extra++;
    if (offset < start) rawStart++;
    if (offset < oldEnd) rawEnd++;
  }
  const insertion = next.slice(start, newEnd);
  return raw.slice(0, rawStart) + insertion.replace(/\r\n|\r|\n/g, newline => newline === "\n" ? preferred : newline) + raw.slice(rawEnd);
}
