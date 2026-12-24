import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";

import { ProjectCreationService, projectCreationStatus } from "../../../projects/project-creation-service.js";
import { ProjectPathError } from "../../../projects/project-directory.js";
import { accessibleProjectRoots, isProjectFolderName, listProjectFolders } from "../../../projects/project-folders.js";
import { lookupProjectRepository, ProjectCreationError } from "../../../projects/project-remotes.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import { actorIdFromRequest } from "../device-auth.js";

const folderName = z.string().refine(isProjectFolderName, "invalid project folder name");
const projectPath = z.string().trim().min(1).max(2048);
const remoteUrl = z.string().trim().min(1).max(2048);
const requestId = z.string().regex(/^[a-zA-Z0-9_-]{20,100}$/);
const cursorSchema = z.tuple([z.string(), z.string(), z.string().min(1)]);

const folderQuery = z.object({
  path: projectPath.optional(),
  prefix: z.string().max(255).regex(/^[^/\\\x00-\x1f]*$/).optional(),
  cursor: z.string().max(4096).optional(),
  folderName: folderName.optional()
}).strict();
const lookupBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("git"), url: remoteUrl }).strict(),
  z.object({ kind: z.literal("github"), repository: remoteUrl }).strict()
]);
const creationBody = z.object({
  requestId,
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("new") }).strict(),
    z.object({ kind: z.literal("clone"), remoteUrl }).strict()
  ]),
  parentPath: projectPath,
  folderName,
  name: z.string().trim().min(1).max(128).optional()
}).strict();

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof ProjectCreationError) return reply.code(error.statusCode).send({ error: error.code });
  if (error instanceof ProjectPathError) {
    const status = error.code === "project_path_not_allowed" || error.code === "project_path_unreadable" ? 403 : 400;
    return reply.code(status).send({ error: error.code });
  }
  reply.log.error("Project creation request failed");
  return reply.code(500).send({ error: "project_creation_unavailable" });
}

export function registerProjectCreationRoutes(secured: FastifyInstance, deps: {
  store: SqliteStore;
  workspaceId: string;
  roots: () => string[];
  remoteHosts: () => readonly string[];
}) {
  const service = new ProjectCreationService({
    ...deps, onStorageFailure: () => secured.log.error("Could not record project creation result")
  });
  secured.addHook("onReady", () => { service.recover(); });

  secured.get("/api/project-folders", async (request, reply) => {
    const parsed = folderQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "validation_error" });
    const query = parsed.data;
    try {
      let continuation: z.infer<typeof cursorSchema> | undefined;
      if (query.cursor) {
        try {
          continuation = cursorSchema.parse(JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8")));
        } catch {
          return reply.code(400).send({ error: "invalid_cursor" });
        }
        if (continuation[1] !== (query.prefix ?? "")) return reply.code(400).send({ error: "invalid_cursor" });
      }
      // A preview may only refer to the single basename under the canonical current folder.
      const page = await listProjectFolders({
        ...query, after: continuation?.[2], roots: deps.roots(),
        registered: (primaryRoot) => {
          const project = deps.store.getProjectByPrimaryRoot({ workspaceId: deps.workspaceId, primaryRoot });
          return project ? { id: project.id, name: project.name } : null;
        }
      });
      if (continuation && page.currentPath !== continuation[0]) return reply.code(400).send({ error: "invalid_cursor" });
      return {
        ...page,
        nextCursor: page.nextCursor
          ? Buffer.from(JSON.stringify([page.currentPath, query.prefix ?? "", page.nextCursor])).toString("base64url")
          : null
      };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  secured.post("/api/project-repositories/lookup", async (request, reply) => {
    const parsed = lookupBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "validation_error" });
    if (accessibleProjectRoots(deps.roots()).length === 0) return reply.code(403).send({ error: "project_path_not_allowed" });
    try {
      return await lookupProjectRepository(parsed.data, deps.remoteHosts());
    } catch (error) {
      return sendError(reply, error);
    }
  });

  secured.post("/api/project-creation/operations", async (request, reply) => {
    const parsed = creationBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "validation_error" });
    try {
      const record = service.submit(actorIdFromRequest(request), parsed.data);
      return reply.code(record.status === "running" ? 202 : 200).send(projectCreationStatus(record));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  secured.get("/api/project-creation/operations/:id", async (request, reply) => {
    const parsed = z.object({ id: requestId }).safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "validation_error" });
    const record = service.get(actorIdFromRequest(request), parsed.data.id);
    if (!record) return reply.code(404).send({ error: "project_creation_not_found" });
    return projectCreationStatus(record);
  });
}
