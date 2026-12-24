export function folderQueryForInput(input: string): { path?: string; prefix?: string } | null {
  const value = input.trim();
  if (!value) return {};
  if (value === "~" || value.endsWith("/")) {
    return value.startsWith("/") || value === "~" || value.startsWith("~/") ? { path: value } : null;
  }
  if (!value.startsWith("/") && !value.startsWith("~/")) return null;
  const separator = value.lastIndexOf("/");
  return { path: value.slice(0, separator + 1), prefix: value.slice(separator + 1) };
}

export function isValidProjectFolderName(name: string) {
  return name !== "" && name.trim() === name && name !== "." && name !== ".." &&
    !/[\\/\x00-\x1f\x7f]/.test(name);
}
