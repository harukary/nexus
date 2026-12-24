/** Navigation only: paths and IDs come from one authorized host's Project list. */
type ProjectPath = { id: string; path?: string | null };
export type ProjectTreeRow = { key: string; parentKey: string | null; depth: number };

// Paths are host paths, not paths on the client. Preserve POSIX backslashes and
// case; support canonical drive/UNC paths without depending on Node's path module.
function components(value?: string | null): string[] | null {
  if (!value) return null;
  let parts: string[];
  if (value.startsWith("/")) parts = ["posix", ...value.split("/").filter(Boolean)];
  else if (/^[A-Za-z]:[\\/]/.test(value)) parts = ["drive", value.slice(0, 2).toUpperCase(), ...value.slice(3).split(/[\\/]/).filter(Boolean)];
  else if (value.startsWith("\\\\")) {
    const names = value.slice(2).split(/[\\/]/).filter(Boolean);
    if (names.length < 2) return null;
    parts = ["unc", ...names];
  } else return null;
  return parts.some(part => part === "." || part === ".." || part.includes("\0")) ? null : parts;
}

export function deriveProjectParents(projects: readonly ProjectPath[]): Map<string, string | null> {
  const entries = projects.map(project => ({ id: project.id, parts: components(project.path) }));
  const prefix = (a: string[], b: string[]) => a.length <= b.length && a.every((part, index) => b[index] === part);
  return new Map(entries.map(entry => {
    const parts = entry.parts;
    if (!parts || entries.some(other => other !== entry && other.parts?.length === parts.length && prefix(other.parts, parts))) return [entry.id, null];
    const ancestors = entries.filter(other => other.parts && other.parts.length < parts.length && prefix(other.parts, parts))
      .sort((a, b) => b.parts!.length - a.parts!.length);
    const nearest = ancestors[0];
    return [entry.id, nearest && ancestors[1]?.parts?.length !== nearest.parts!.length ? nearest.id : null];
  }));
}

/** The caller supplies a stable flat order of scoped keys. Ignore malformed cached
 * relationships (missing parents, self-links and cycles). The result is preorder. */
export function projectTree(order: readonly string[], parents: ReadonlyMap<string, string | null>): ProjectTreeRow[] {
  const keys = [...new Set(order)], available = new Set(keys);
  const children = new Map<string | null, string[]>();
  for (const key of keys) {
    let parent = parents.get(key) ?? null;
    const seen = new Set([key]);
    for (let cursor = parent; cursor !== null; cursor = parents.get(cursor) ?? null) {
      if (!available.has(cursor) || seen.has(cursor)) { parent = null; break; }
      seen.add(cursor);
    }
    const group = children.get(parent) ?? [];
    group.push(key);
    children.set(parent, group);
  }
  const rows: ProjectTreeRow[] = [];
  const visit = (parentKey: string | null, depth: number) => {
    for (const key of children.get(parentKey) ?? []) {
      rows.push({ key, parentKey, depth });
      visit(key, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
}

/** Including the key itself, ordered from the selected Project to its ancestors. */
export function projectAncestors(rows: readonly ProjectTreeRow[], key: string): string[] {
  const parentByKey = new Map(rows.map(row => [row.key, row.parentKey]));
  const result = [key];
  for (let parent = parentByKey.get(key); parent != null; parent = parentByKey.get(parent)) result.push(parent);
  return result;
}

/** Filtered views keep matching ancestors visible and temporarily expand them. */
export function visibleProjectTree(rows: readonly ProjectTreeRow[], expanded: (key: string) => boolean, matches?: ReadonlySet<string>): ProjectTreeRow[] {
  if (matches) {
    const needed = new Set([...matches].flatMap(key => projectAncestors(rows, key)));
    return rows.filter(row => needed.has(row.key));
  }
  const open = new Set<string | null>([null]);
  return rows.filter(row => {
    if (!open.has(row.parentKey)) return false;
    if (expanded(row.key)) open.add(row.key);
    return true;
  });
}

/** Dragging over a descendant selects its owning sibling, never reparents it. */
export function projectSiblingTarget(rows: readonly ProjectTreeRow[], from: number, hovered: number): number {
  const source = rows[from];
  if (!source) return from;
  const siblings = rows.map((row, index) => ({ row, index })).filter(({row}) => row.parentKey === source.parentKey);
  return (siblings.filter(({index}) => index <= hovered).at(-1) ?? siblings[0])?.index ?? from;
}

export function projectPickerRows<T extends ProjectPath & {name: string}>(projects: readonly T[]) {
  const byId = new Map(projects.map(project => [project.id, project]));
  const rows = projectTree(projects.map(project => project.id), deriveProjectParents(projects));
  const names = rows.map(row => projectAncestors(rows, row.key).reverse().map(id => byId.get(id)!.name).join(" / "));
  return rows.map((row,index) => {
    const project = byId.get(row.key)!;
    const name = names[index]!;
    return {...row, project, label: names.indexOf(name) !== names.lastIndexOf(name) ? name + " (" + (project.path ?? project.id) + ")" : name};
  });
}
