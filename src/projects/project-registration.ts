import { createHash } from "node:crypto";
import path from "node:path";

import type { SqliteStore } from "../storage/sqlite.js";

/** Call inside the project creation transaction, using an authorized canonical directory. */
export function registerProjectDirectory(store: SqliteStore, workspaceId: string, canonical: string, displayName?: string) {
  const existing = store.getProjectByPrimaryRoot({ workspaceId, primaryRoot: canonical });
  if (existing) return { project: existing, created: false };

  const name = displayName || path.basename(canonical) || "Project";
  const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  let id = slug;
  for (let attempt = 0; store.getProject({ workspaceId, projectId: id }); attempt++) {
    id = attempt === 0 ? `${slug}-${hash}` : `${slug}-${hash}-${attempt}`;
  }

  return { project: store.createProject({ workspaceId, id, name, primaryRoot: canonical }), created: true };
}
