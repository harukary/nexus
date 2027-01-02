import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { SqliteStore } from "../../../storage/sqlite.js";
import { getRequestActor } from "../device-auth.js";
import {
  buildRegisteredProjectRoots,
  assertRootPath,
  findRootOrThrow,
  listDirectory,
  readDownload,
  readTextRange,
  resolveWorkspaceEntry,
  searchFiles,
  WorkspaceReadError,
  type RegisteredProjectRoot
} from "../../../projects/workspace-reader.js";
import { isDevicePathAllowed, ProjectPathError, resolveProjectDirectory } from "../../../projects/project-directory.js";
import { getGitDiff, getGitStatus, listRecentCommits } from "../../../projects/git-reader.js";

import { accessibleProjectRoots } from "../../../projects/project-folders.js";
import { MANAGED_WORKTREE_DIRECTORY, projectWorkRoots,WorkTargetError } from "../../../projects/worktrees.js";
import { registerProjectDirectory } from "../../../projects/project-registration.js";
import { PROJECT_ICON_EXTS, readProjectIcon } from "../../../projects/project-icon.js";
import { MAX_WORKSPACE_UPLOAD_BYTES, mutateWorkspace, readWorkspaceEditableText, workspaceWriteCapabilities } from "../../../projects/workspace-writer.js";

const projectIdParams = z.object({ id: z.string().min(1) });
const projectPathField = z.string().trim().min(1).max(2048);
const projectNameField = z.string().trim().min(1).max(128);
const projectIconPathField = z.string().trim().max(512).nullable();

export function mapWorkspaceError(error: unknown): { code: number; error: string; message: string } {
  if (error instanceof WorkspaceReadError) {
    switch (error.code) {
      case "root_not_found":
      case "not_found":
        return { code: 404, error: error.code, message: error.message };
      case "forbidden_path":
      case "symlink_blocked":
      case "sensitive_reveal_required":
        return { code: 403, error: error.code, message: error.message };
      case "file_too_large":
        return { code: 413, error: error.code, message: error.message };
      case "revision_mismatch":
      case "root_changed":
      case "destination_exists":
        return { code: 409, error: error.code, message: error.message };
      case "write_unsupported":
        return { code: 501, error: error.code, message: error.message };
      case "write_uncertain":
        return { code: 503, error: error.code, message: error.message };
      default:
        return { code: 400, error: error.code, message: error.message };
    }
  }
  return { code: 500, error: "workspace_read_failed", message: "unable to read workspace entry" };
}

const ACTIVE_CONTENT_MIME_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "text/xml",
  "application/xml"
]);

/** True for MIME types a browser/WebView may execute or render as an active document. */
export function isActiveContentMimeType(mimeType: string): boolean {
  const base = (mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return ACTIVE_CONTENT_MIME_TYPES.has(base);
}

export type ByteRangeResult =
  | { kind: "none" }
  | { kind: "range"; start: number; end: number }
  | { kind: "invalid" };

/** Parses a single HTTP `Range: bytes=...` header against a known total byte length. */
export function parseSingleByteRange(rangeHeader: string | undefined, total: number): ByteRangeResult {
  if (typeof rangeHeader !== "string" || !rangeHeader.startsWith("bytes=")) {
    return { kind: "none" };
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { kind: "none" };
  const suffix = !match[1] && match[2] ? Number(match[2]) : 0;
  const start = match[1] ? Number(match[1]) : Math.max(0, total - suffix);
  const end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
  if (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    (match[1] || (Number.isSafeInteger(suffix) && suffix > 0)) &&
    start <= end &&
    end < total
  ) {
    return { kind: "range", start, end };
  }
  return { kind: "invalid" };
}

function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const normalized = etag.replace(/^W\//, "");
  return trimmed
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .some((part) => part === normalized);
}

export function sendBufferWithRange(
  request: FastifyRequest,
  reply: FastifyReply,
  input: {
    buffer: Buffer;
    mimeType: string;
    fileName: string;
    attachment?: boolean;
    etag?: string;
    cacheControl?: string;
  }
): FastifyReply {
  const total = input.buffer.length;
  const safeName = input.fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const disposition = input.attachment || isActiveContentMimeType(input.mimeType) ? "attachment" : "inline";
  reply.header("Content-Type", input.mimeType);
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Accept-Ranges", "bytes");
  reply.header("Cache-Control", input.cacheControl ?? "private, no-store");
  if (input.etag) reply.header("ETag", input.etag);
  reply.header("Content-Disposition", `${disposition}; filename="${safeName}"`);

  if (input.etag && !request.headers.range && ifNoneMatchMatches(request.headers["if-none-match"], input.etag)) {
    return reply.code(304).send();
  }

  const range = parseSingleByteRange(request.headers.range, total);
  if (range.kind === "range") {
    const chunk = input.buffer.subarray(range.start, range.end + 1);
    reply.code(206);
    reply.header("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
    reply.header("Content-Length", String(chunk.length));
    return reply.send(chunk);
  }
  if (range.kind === "invalid") {
    reply.code(416);
    reply.header("Content-Range", `bytes */${total}`);
    return reply.send();
  }

  reply.header("Content-Length", String(total));
  return reply.send(input.buffer);
}

export function registerWorkspaceFilesRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
    workspaceId: string;
    /** Parent folders in which a paired device may choose project paths. */
    deviceProjectRoots: () => string[];
    resolveUnassignedFileRoot:(id:string)=>RegisteredProjectRoot|null;
  }
): void {
  const ws = deps.workspaceId;

  const loadProjectRoots = (projectId: string): RegisteredProjectRoot[] | null => {
    return projectWorkRoots(deps.store,ws,projectId)?.roots??null;
  };

  secured.get("/api/projects", async (request,reply) => {
    const parsed=z.object({view:z.enum(["summary","full"]).default("full"),q:z.string().max(200).optional()}).strict().safeParse(request.query??{});
    if(!parsed.success)return reply.code(400).send({error:"invalid_project_query"});
    const {view,q}=parsed.data;
    const search=q?.trim().toLowerCase();
    const projects = deps.store.listProjects({ workspaceId: ws, limit: 200 }).filter(p=>!search||p.id.toLowerCase().includes(search)||p.name.toLowerCase().includes(search));
    const deviceProjectRoots = deps.deviceProjectRoots();
    const items = await Promise.all(
      projects.map(async (project) => {
        const roots = buildRegisteredProjectRoots({
          primaryRoot: project.primaryRoot,
          secondaryRoots: deps.store.listProjectRoots({workspaceId:ws,projectId:project.id})
        });
        const primary = roots[0];
        let gitBranch: string | null = null;
        let dirtyCount = 0;
        if (primary&&view==="full") {
          try {
            const st = await getGitStatus(primary.canonicalPath,[path.join(primary.canonicalPath,MANAGED_WORKTREE_DIRECTORY)]);
            gitBranch = st.branch;
            dirtyCount = st.files.length;
          } catch {
            // Non-git or unreadable directory does not fail listing.
          }
        }
        return {
          id: project.id,
          name: project.name,
          iconPath: project.iconPath,
          pinned: project.pinned,
          ...(view==="full"?{gitBranch,dirtyCount}:{}),
          // Host paths outside the folders opened to devices stay hidden.
          path: isDevicePathAllowed(project.primaryRoot, deviceProjectRoots) ? project.primaryRoot : null,
          conversationCount: deps.store.countProjectConversations({ workspaceId: ws, projectId: project.id }),
          activeConversationCount: deps.store.countActiveProjectConversations({ workspaceId: ws, projectId: project.id }),
          roots: roots.map((r) => ({
            rootId: r.rootId,
            label: r.label,
            access: r.access,
            isPrimary: r.isPrimary
          })),
          updatedAt: project.updatedAt
        };
      })
    );
    return { projects: items, deviceProjectRoots, projectCreation: { roots: accessibleProjectRoots(deviceProjectRoots) } };
  });

  /** Devices are limited to the configured parent folders; the local administrator is not. */
  const resolveRequestedDirectory = (request: FastifyRequest, requestedPath: string): string =>
    resolveProjectDirectory(
      requestedPath,
      getRequestActor(request)?.kind === "device" ? deps.deviceProjectRoots() : null
    );
  const sendProjectPathError = (reply: FastifyReply, error: unknown): FastifyReply => {
    if (!(error instanceof ProjectPathError)) throw error;
    return reply.code((error.code === "project_path_not_allowed" || error.code === "project_path_unreadable") ? 403 : 400).send({ error: error.code });
  };

  secured.post("/api/projects", async (request, reply) => {
    const parsed = z
      .object({
        path: projectPathField,
        name: projectNameField.optional()
      })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    let canonical: string;
    try {
      canonical = resolveRequestedDirectory(request, parsed.data.path);
    } catch (error) {
      return sendProjectPathError(reply, error);
    }
    const result = deps.store.projectCreations.transaction(() => {
      if (deps.store.projectCreations.isReserved(ws, canonical)) return null;
      return registerProjectDirectory(deps.store, ws, canonical, parsed.data.name);
    });
    if (!result) return reply.code(409).send({ error: "project_creation_in_progress" });
    const { project, created } = result;
    return reply.code(created ? 201 : 200).send({
      project: { id: project.id, name: project.name, updatedAt: project.updatedAt }, created
    });
  });

  secured.patch("/api/projects/:id", async (request, reply) => {
    const { id } = projectIdParams.parse(request.params);
    const parsed = z
      .object({
        path: projectPathField.optional(),
        name: projectNameField.optional(),
        iconPath: projectIconPathField.optional(),
        pinned: z.boolean().optional()
      })
      .strict()
      .refine(
        (body) => body.path !== undefined || body.name !== undefined || body.iconPath !== undefined || body.pinned !== undefined,
        "path, name, iconPath or pinned is required"
      )
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const project = deps.store.getProject({ workspaceId: ws, projectId: id });
    if (!project) return reply.code(404).send({ error: "project_not_found" });
    let primaryRoot = project.primaryRoot;
    if (parsed.data.path !== undefined) {
      try {
        primaryRoot = resolveRequestedDirectory(request, parsed.data.path);
      } catch (error) {
        return sendProjectPathError(reply, error);
      }
    }
    let nextIconPath: string | null | undefined = undefined;
    if (parsed.data.iconPath !== undefined) {
      if (parsed.data.iconPath === null || parsed.data.iconPath === "") {
        nextIconPath = null;
      } else {
        const ext = path.posix.extname(parsed.data.iconPath).toLowerCase();
        if (!PROJECT_ICON_EXTS.has(ext)) {
          return reply.code(400).send({ error: "invalid_project_icon" });
        }
        try {
          const entry = resolveWorkspaceEntry(primaryRoot, parsed.data.iconPath);
          if (!entry.relPath || !entry.stat.isFile()) {
            return reply.code(400).send({ error: "invalid_project_icon" });
          }
          const primaryRegistered = buildRegisteredProjectRoots({ primaryRoot, secondaryRoots: [] })[0];
          if (primaryRegistered) assertRootPath(primaryRegistered, entry.relPath);
          nextIconPath = entry.relPath;
        } catch (error) {
          const mapped = mapWorkspaceError(error);
          return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
        }
      }
    }
    return deps.store.projectCreations.transaction(() => {
      if (primaryRoot !== project.primaryRoot) {
        if(deps.store.worktreeOperations.hasRunning(ws,id))return reply.code(409).send({error:"worktree_operation_in_progress"});
        // Bound conversations keep working directories inside the current root.
        if (deps.store.countProjectConversations({ workspaceId: ws, projectId: id }) > 0) {
          return reply.code(409).send({ error: "project_has_conversations" });
        }
        if (deps.store.projectCreations.isReserved(ws, primaryRoot)) {
          return reply.code(409).send({ error: "project_creation_in_progress" });
        }
        if (deps.store.getProjectByPrimaryRoot({ workspaceId: ws, primaryRoot })) {
          return reply.code(409).send({ error: "project_path_in_use" });
        }
      }
      if (parsed.data.pinned !== undefined) {
        deps.store.setProjectPinned({ workspaceId: ws, projectId: id, pinned: parsed.data.pinned });
      }
      const { path: nextPath, name: nextName, iconPath: nextIcon } = parsed.data;
      if (nextPath !== undefined || nextName !== undefined || nextIcon !== undefined) {
        deps.store.updateProject({
          workspaceId: ws,
          projectId: id,
          name: nextName ?? project.name,
          primaryRoot,
          ...(nextIconPath !== undefined ? { iconPath: nextIconPath } : {})
        });
      }
      const updated = deps.store.getProject({ workspaceId: ws, projectId: id })!;
      return { project: { id: updated.id, name: updated.name, iconPath: updated.iconPath, pinned: updated.pinned, updatedAt: updated.updatedAt } };
    });
  });

  secured.delete("/api/projects/:id", async (request, reply) => {
    const { id } = projectIdParams.parse(request.params);
    if(deps.store.worktreeOperations.hasRunning(ws,id))return reply.code(409).send({error:"worktree_operation_in_progress"});
    if (!deps.store.deleteProject({ workspaceId: ws, projectId: id })) {
      return reply.code(404).send({ error: "project_not_found" });
    }
    return { deleted: true };
  });

  secured.get("/api/projects/:id/icon", async (request, reply) => {
    const { id } = projectIdParams.parse(request.params);
    const project = deps.store.getProject({ workspaceId: ws, projectId: id });
    if (!project || !project.iconPath) {
      return reply.code(404).send({ error: "project_icon_not_found" });
    }
    try {
      const result = await readProjectIcon({
        primaryRoot: project.primaryRoot,
        iconPath: project.iconPath
      });
      reply.header("Content-Type", result.mimeType);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("ETag", result.etag);
      reply.header("Cache-Control", "private, no-cache");
      if (ifNoneMatchMatches(request.headers["if-none-match"], result.etag)) {
        return reply.code(304).send();
      }
      reply.header("Content-Length", String(result.buffer.length));
      return reply.send(result.buffer);
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  secured.get("/api/projects/:id/roots", async (request, reply) => {
    const { id } = projectIdParams.parse(request.params);
    const roots = loadProjectRoots(id);
    if (!roots) return reply.code(404).send({ error: "project_not_found" });
    return {
      projectId: id,
      roots: roots.map((r) => ({
        rootId: r.rootId,
        label: r.label,
        access: r.access,
        isPrimary: r.isPrimary
      }))
    };
  });

  registerFileReadRoutes(secured, "/api/projects/:id/files", (request) =>
    loadProjectRoots(projectIdParams.parse(request.params).id), "project_not_found", true);

  registerFileReadRoutes(secured,"/api/conversations/:id/files",request=>{
    try{
      const root=deps.resolveUnassignedFileRoot(projectIdParams.parse(request.params).id);
      return root?[root]:null;
    }catch(error){
      if(error instanceof WorkTargetError)return null;
      throw error;
    }
  },"file_scope_unavailable",true);

  secured.get("/api/projects/:id/git/status", async (request, reply) => {
    const { id } = projectIdParams.parse(request.params);
    const roots = loadProjectRoots(id);
    if (!roots) return reply.code(404).send({ error: "project_not_found" });
    const query = z.object({ rootId: z.string().min(1).max(128).optional() }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    try {
      const root = findRootOrThrow(roots, query.data.rootId);
      const status = await getGitStatus(root.canonicalPath,root.excludedPaths);
      return { rootId: root.rootId, ...status };
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  secured.get("/api/projects/:id/git/commits", async (request, reply) => {
    const { id } = projectIdParams.parse(request.params);
    const roots = loadProjectRoots(id);
    if (!roots) return reply.code(404).send({ error: "project_not_found" });
    const query = z
      .object({
        rootId: z.string().min(1).max(128).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20)
      })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    try {
      const root = findRootOrThrow(roots, query.data.rootId);
      const commits = await listRecentCommits(root.canonicalPath, query.data.limit);
      return { rootId: root.rootId, commits };
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  secured.get("/api/projects/:id/git/diff", async (request, reply) => {
    const { id } = projectIdParams.parse(request.params);
    const roots = loadProjectRoots(id);
    if (!roots) return reply.code(404).send({ error: "project_not_found" });
    const query = z
      .object({
        rootId: z.string().min(1).max(128).optional(),
        comparison: z.enum(["working", "staged", "commit"]).default("working"),
        commitSha: z.string().min(4).max(40).optional(),
        path: z.string().min(1).max(1024).optional(),
        lineOffset: z.coerce.number().int().min(0).optional(),
        lineLimit: z.coerce.number().int().min(1).max(500).optional(),
        revision: z.string().regex(/^[0-9a-f]{16}$/i).optional()
      })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    try {
      const root = findRootOrThrow(roots, query.data.rootId);
      if(query.data.path)assertRootPath(root,query.data.path);
      const diff = await getGitDiff(root.canonicalPath, {
        comparison: query.data.comparison,
        ...(root.excludedPaths?{excludedPaths:root.excludedPaths}:{}),
        ...(query.data.commitSha ? { commitSha: query.data.commitSha } : {}),
        ...(query.data.path ? { path: query.data.path } : {}),
        ...(query.data.lineOffset !== undefined ? { lineOffset: query.data.lineOffset } : {}),
        ...(query.data.lineLimit !== undefined ? { lineLimit: query.data.lineLimit } : {}),
        ...(query.data.revision ? { expectedRevision: query.data.revision } : {})
      });
      return { rootId: root.rootId, ...diff };
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });
}


const mutationRoot = z.object({ rootId: z.string().min(1).max(128), rootToken: z.string().regex(/^[0-9a-f]{64}$/) });
const mutationPath = z.string().min(1).max(1024);
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const mutationBody = z.discriminatedUnion("action", [
  mutationRoot.extend({ action: z.literal("create-file"), path: mutationPath }).strict(),
  mutationRoot.extend({ action: z.literal("create-directory"), path: mutationPath }).strict(),
  mutationRoot.extend({ action: z.literal("save"), path: mutationPath, revision, text: z.string() }).strict(),
  mutationRoot.extend({ action: z.literal("move"), path: mutationPath, revision, destination: mutationPath }).strict(),
  mutationRoot.extend({ action: z.literal("duplicate"), path: mutationPath, revision, destination: mutationPath }).strict(),
  mutationRoot.extend({ action: z.literal("trash"), path: mutationPath, revision }).strict(),
  mutationRoot.extend({ action: z.literal("upload"), path: mutationPath, contentBase64: z.string() }).strict(),
]);

/** Project roots and managed skill packages use the same file protocol. */
export function registerFileReadRoutes(
  secured: FastifyInstance,
  base: string,
  loadRoots: (request: FastifyRequest) => RegisteredProjectRoot[] | null,
  missingError: "project_not_found" | "skill_not_found" | "file_scope_unavailable",
  allowWrites = false,
  mutationHooks?: {
    before?: (root: RegisteredProjectRoot, operation: import("../../../projects/workspace-writer.js").WorkspaceMutation) => void;
    after?: (root: RegisteredProjectRoot) => Promise<Record<string, unknown>>;
  },
): void {
  secured.get(base, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const roots = loadRoots(request);
    if (!roots) return reply.code(404).send({ error: missingError });
    const query = z
      .object({
        rootId: z.string().min(1).max(128).optional(),
        path: z.string().max(1024).optional(),
        includeHidden: z.enum(["true", "false"]).optional()
      })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    try {
      const listing = listDirectory({
        roots,
        ...(query.data.rootId ? { rootId: query.data.rootId } : {}),
        ...(query.data.path !== undefined ? { relPath: query.data.path } : {}),
        includeHidden: query.data.includeHidden === "true"
      });
      const write = allowWrites ? workspaceWriteCapabilities(findRootOrThrow(roots, listing.rootId), listing.path, listing.entries) : undefined;
      return write ? { ...listing, write } : listing;
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  if (allowWrites) {
    secured.get(base + "/editable", async (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const query = mutationRoot.extend({ path: mutationPath }).strict().safeParse(request.query);
      if (!query.success) return reply.code(400).send({ error: "invalid_query" });
      const roots = loadRoots(request);
      if (!roots) return reply.code(404).send({ error: missingError });
      try {
        return readWorkspaceEditableText(findRootOrThrow(roots, query.data.rootId), query.data.rootToken, query.data.path);
      } catch (error) {
        const mapped = mapWorkspaceError(error);
        return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
      }
    });

    secured.post(base + "/mutate", { bodyLimit: Math.ceil(MAX_WORKSPACE_UPLOAD_BYTES / 3) * 4 + 8192 }, async (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const body = mutationBody.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: "invalid_body" });
      const roots = loadRoots(request);
      if (!roots) return reply.code(404).send({ error: missingError });
      try {
        const root = findRootOrThrow(roots, body.data.rootId);
        if (root.access !== "read_write") throw new WorkspaceReadError("forbidden_path", "workspace root is read-only");
        mutationHooks?.before?.(root, body.data);
        const result = mutateWorkspace(root, body.data.rootToken, body.data);
        return mutationHooks?.after ? { ...result, ...await mutationHooks.after(root) } : result;
      } catch (error) {
        const mapped = mapWorkspaceError(error);
        if (mapped.code === 500) return reply.code(500).send({ error: "workspace_write_failed", message: "unable to finish workspace operation" });
        return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
      }
    });
  }

  secured.get(base + "/search", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const roots = loadRoots(request);
    if (!roots) return reply.code(404).send({ error: missingError });
    const query = z
      .object({
        rootId: z.string().min(1).max(128).optional(),
        q: z.string().min(1).max(200),
        mode: z.enum(["name", "content"]).default("name"),
        limit: z.coerce.number().int().min(1).max(100).default(50)
      })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    try {
      return searchFiles({
        roots,
        ...(query.data.rootId ? { rootId: query.data.rootId } : {}),
        query: query.data.q,
        mode: query.data.mode,
        limit: query.data.limit
      });
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  secured.get(base + "/content", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const roots = loadRoots(request);
    if (!roots) return reply.code(404).send({ error: missingError });
    const query = z
      .object({
        rootId: z.string().min(1).max(128).optional(),
        path: z.string().min(1).max(1024),
        startLine: z.coerce.number().int().positive().optional(),
        endLine: z.coerce.number().int().positive().optional(),
        revision: z.string().regex(/^[0-9a-f]{16}$/i).optional()
      })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    try {
      return readTextRange({
        roots,
        ...(query.data.rootId ? { rootId: query.data.rootId } : {}),
        relPath: query.data.path,
        sensitiveAccess: request.headers["x-nexus-reveal-sensitive"] === "true" ? "reveal" : "prompt",
        ...(query.data.startLine !== undefined ? { startLine: query.data.startLine } : {}),
        ...(query.data.endLine !== undefined ? { endLine: query.data.endLine } : {}),
        ...(query.data.revision ? { expectedRevision: query.data.revision } : {})
      });
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

  secured.get(base + "/download", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const roots = loadRoots(request);
    if (!roots) return reply.code(404).send({ error: missingError });
    const query = z
      .object({
        rootId: z.string().min(1).max(128).optional(),
        path: z.string().min(1).max(1024)
      })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    try {
      const result = readDownload({
        roots,
        ...(query.data.rootId ? { rootId: query.data.rootId } : {}),
        relPath: query.data.path,
        sensitiveAccess: request.headers["x-nexus-reveal-sensitive"] === "true" ? "reveal" : "prompt"
      });
      return sendBufferWithRange(request, reply, {
        buffer: result.buffer,
        mimeType: result.sensitive ? "application/octet-stream" : result.mimeType,
        attachment: result.sensitive,
        fileName: result.fileName,
        ...(result.sensitive ? {} : { etag: `"${result.revision}"`, cacheControl: "private, no-cache" })
      });
    } catch (error) {
      const mapped = mapWorkspaceError(error);
      return reply.code(mapped.code).send({ error: mapped.error, message: mapped.message });
    }
  });

}
