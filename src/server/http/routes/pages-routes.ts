import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { listFolderPages, PAGE_FILE_NAME, resolvePageFolder } from "../../../projects/page-folders.js";
import { renderPage } from "../../../projects/page-renderer.js";
import { findRootOrThrow, normalizeSafeRelPath, resolveWorkspaceEntry, WorkspaceReadError, type RegisteredProjectRoot } from "../../../projects/workspace-reader.js";
import { projectWorkRoots } from "../../../projects/worktrees.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import type { ProjectPageFolderEntry } from "../../../storage/types.js";
import { mapWorkspaceError } from "./workspace-files-routes.js";

const params = z.object({ id: z.string().min(1) });
const rootIdField = z.string().trim().min(1).max(64).default("primary");
const folderSchema = z.object({ rootId: rootIdField, path: z.string().max(4096) }).strict();
const contentSchema = z.object({ rootId: rootIdField, path: z.string().min(1).max(4096) }).strict();

const contains = (folder: string, file: string): boolean => folder === "" || file.startsWith(`${folder}/`);

/** Read-only previews of HTML the user chose to open. Pages are returned as data and never served as a site. */
export function registerPagesRoutes(secured: FastifyInstance, deps: { store: SqliteStore; workspaceId: string }): void {
  const ws = deps.workspaceId;

  const describeFolder = (roots: RegisteredProjectRoot[], folder: ProjectPageFolderEntry) => {
    const root = roots.find((item) => item.rootId === folder.rootId);
    const name = folder.path.split("/").at(-1) || root?.label || folder.rootId;
    const base = { rootId: folder.rootId, path: folder.path, name };
    try {
      if (!root) throw new WorkspaceReadError("root_not_found", "registered root is unavailable");
      return { ...base, available: true, ...listFolderPages(root, folder.path) };
    } catch (error) {
      if (!(error instanceof WorkspaceReadError)) throw error;
      return { ...base, available: false, pages: [], truncated: false };
    }
  };

  const describeProject = (projectId: string, folders: ProjectPageFolderEntry[]) => {
    const scope = projectWorkRoots(deps.store, ws, projectId);
    if (!scope) return null;
    // Nested registrations would otherwise show the same page twice.
    const seen = new Set<string>();
    const described = folders
      .slice()
      .sort((a, b) => b.path.length - a.path.length)
      .map((folder) => {
        const result = describeFolder(scope.roots, folder);
        const pages = result.pages.filter((page) => {
          const key = `${folder.rootId}:${page.path}`;
          return !seen.has(key) && seen.add(key);
        });
        return { ...result, pages };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    return { projectId, projectName: scope.project.name, folders: described };
  };

  secured.get("/api/pages", async () => {
    const byProject = new Map<string, ProjectPageFolderEntry[]>();
    for (const folder of deps.store.listPageFolders({ workspaceId: ws })) {
      byProject.set(folder.projectId, [...(byProject.get(folder.projectId) ?? []), folder]);
    }
    const latest = (project: NonNullable<ReturnType<typeof describeProject>>) =>
      Math.max(0, ...project.folders.map((folder) => folder.pages[0]?.mtimeMs ?? 0));
    const projects = [...byProject]
      .flatMap(([projectId, folders]) => describeProject(projectId, folders) ?? [])
      .sort((a, b) => latest(b) - latest(a) || a.projectName.localeCompare(b.projectName));
    return { projects };
  });

  secured.get("/api/projects/:id/pages", async (request, reply) => {
    const { id } = params.parse(request.params);
    const project = describeProject(id, deps.store.listPageFolders({ workspaceId: ws, projectId: id }));
    return project ?? reply.code(404).send({ error: "project_not_found" });
  });

  secured.get("/api/projects/:id/pages/content", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = contentSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    const scope = projectWorkRoots(deps.store, ws, id);
    if (!scope) return reply.code(404).send({ error: "project_not_found" });
    try {
      const root = findRootOrThrow(scope.roots, parsed.data.rootId);
      const file = normalizeSafeRelPath(parsed.data.path);
      // The closest registered folder is the site root `/`, matching how the list groups pages.
      const folder = deps.store
        .listPageFolders({ workspaceId: ws, projectId: id })
        .filter((item) => item.rootId === root.rootId && contains(item.path, file))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (!folder || file.split("/").at(-1) !== PAGE_FILE_NAME) {
        return reply.code(404).send({ error: "page_not_found" });
      }
      const page = renderPage({ root, folder: folder.path, page: folder.path ? file.slice(folder.path.length + 1) : file });
      const { stat } = resolveWorkspaceEntry(root.canonicalPath, file);
      reply.header("Cache-Control", "private, no-store");
      return {
        projectId: id,
        projectName: scope.project.name,
        rootId: root.rootId,
        path: file,
        ...page,
        title: page.title || file.split("/").at(-2) || root.label,
        mtimeMs: Math.round(stat.mtimeMs)
      };
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  secured.post("/api/projects/:id/page-folders", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = folderSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    const scope = projectWorkRoots(deps.store, ws, id);
    if (!scope) return reply.code(404).send({ error: "project_not_found" });
    try {
      const root = findRootOrThrow(scope.roots, parsed.data.rootId);
      const folder = { projectId: id, rootId: root.rootId, path: resolvePageFolder(root, parsed.data.path) };
      const created = deps.store.addPageFolder({ workspaceId: ws, ...folder });
      return reply.code(created ? 201 : 200).send({ created, folder: describeFolder(scope.roots, folder) });
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  secured.delete("/api/projects/:id/page-folders", async (request, reply) => {
    const { id } = params.parse(request.params);
    const parsed = folderSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    // Matched as stored: the folder may already be gone from disk.
    const removed = deps.store.removePageFolder({ workspaceId: ws, projectId: id, ...parsed.data });
    return removed ? { removed } : reply.code(404).send({ error: "page_folder_not_found" });
  });
}
