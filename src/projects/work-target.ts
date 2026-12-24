import type { SourceWorkTarget } from "../storage/conversation-repository.js";

/**
 * Compare two resolved execution snapshots, not their JSON representation.
 * A missing historical checkout is not a wildcard. Never infer it from cwd or
 * re-resolve a saved path against today's filesystem. Fork isolation and file
 * reuse answer different questions and deliberately have different guards.
 */
export function sameExecutionTarget(
  left: SourceWorkTarget | null | undefined,
  right: SourceWorkTarget | null | undefined
): boolean {
  if (left == null || right == null) return left == null && right == null;
  return left.projectId === right.projectId &&
    left.workingDir === right.workingDir &&
    left.checkoutRoot === right.checkoutRoot;
}
