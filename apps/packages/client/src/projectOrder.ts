/** Host IDs scope resource IDs; JSON encoding avoids ambiguous delimiter collisions. */
export const resourceKey = (serverId: string, id: string) => JSON.stringify([serverId, id]);
export function mergeProjectOrder(saved: readonly string[], available: readonly string[]): string[] {
  return [...new Set([...saved, ...available])];
}
export function moveProject(order: readonly string[], from: string, to: string): string[] {
  const next = [...order];
  const a = next.indexOf(from), b = next.indexOf(to);
  if (a < 0 || b < 0 || a === b) return next;
  next.splice(a, 1);
  next.splice(b, 0, from);
  return next;
}
export function reorderDestination(from: number, offset: number, height: number, count: number): number {
  return Math.max(0, Math.min(count - 1, from + Math.round(offset / height)));
}
export function compareNewest(a: { createdAt: string; conversationId: string }, b: { createdAt: string; conversationId: string }): number {
  return b.createdAt.localeCompare(a.createdAt) || b.conversationId.localeCompare(a.conversationId);
}

/**
 * Applies a saved ID order to rows given newest first. Unsaved rows ahead of every saved row are
 * new and stay on top; the rest (older, loaded later) follow the saved rows.
 */
export function sortBySavedOrder<T>(
  rows: readonly T[],
  savedIds: readonly string[] | undefined,
  getId: (row: T) => string
): T[] {
  if (!savedIds || savedIds.length === 0) return [...rows];
  const rank = new Map<string, number>();
  savedIds.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });
  const firstSaved = rows.findIndex((row) => rank.has(getId(row)));
  if (firstSaved < 0) return [...rows];
  const older = rows.slice(firstSaved)
    .map((row, index) => ({ row, index, r: rank.get(getId(row)) }))
    .sort((a, b) => {
      if (a.r !== undefined && b.r !== undefined) return a.r - b.r;
      if (a.r !== undefined) return -1;
      if (b.r !== undefined) return 1;
      return a.index - b.index;
    })
    .map((item) => item.row);
  return [...rows.slice(0, firstSaved), ...older];
}

/** Host outages are reported once at the Host heading; cached rows do not gain loading rows. */
export function projectPageControl({offline, hasRows, loading, error, hasNext}: {
  offline:boolean; hasRows:boolean; loading:boolean; error:boolean; hasNext:boolean;
}): "loading"|"retry"|"more"|"disabled-more"|null {
  if(offline)return hasNext?"disabled-more":null;
  if(loading)return hasNext||!hasRows?"loading":null;
  if(error)return "retry";
  return hasNext?"more":null;
}
