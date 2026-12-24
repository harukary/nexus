import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { createSkillPackage, type SkillCatalogRoot, type SkillCreation } from "../../../context/skill-package-management.js";
import type { SkillPackage } from "../../../context/skill-files.js";
import { isWithinRoot, WorkspaceReadError } from "../../../projects/workspace-reader.js";
import { trashWorkspaceTree, workspaceTreeTrashRevision } from "../../../projects/workspace-writer.js";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const createBody = z.object({
  name: z.string().min(1).max(128), description: z.string().min(1).max(2000),
  instructions: z.string().min(1).max(128*1024), rootToken: revision,
}).strict();
const deleteBody = z.object({ expectedRevision: revision, confirm: z.literal(true) }).strict();

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkspaceReadError) {
    const code = error.code;
    const status = code === "root_changed" || code === "revision_mismatch" || code === "destination_exists" ? 409 :
      code === "forbidden_path" || code === "symlink_blocked" ? 403 :
      code === "not_found" || code === "root_not_found" ? 404 :
      code === "write_unsupported" ? 501 : code === "write_uncertain" ? 503 : 400;
    return reply.code(status).send({error:code});
  }
  return reply.code(503).send({error:"skill_package_unavailable"});
}

export function registerSkillPackageRoutes<T extends SkillPackage>(secured: FastifyInstance, base: string, deps: {
  catalog: (request: FastifyRequest) => SkillCatalogRoot | null;
  skill: (request: FastifyRequest) => T | null;
  validateCreation?: (input: SkillCreation) => void;
  onChanged?: (name: string) => Promise<Record<string, unknown>>;
  inspect?: (skill: T) => Record<string, unknown>;
}): void {
  const locate = (request: FastifyRequest, skill = deps.skill(request)) => {
    const catalog = deps.catalog(request);
    if (!skill) throw new WorkspaceReadError("not_found", "Skill package not found");
    if (!catalog || skill.root.access !== "read_write" || skill.origin === "common" ||
        !isWithinRoot(path.join(catalog.root.canonicalPath, catalog.directory), skill.root.canonicalPath)) {
      throw new WorkspaceReadError("forbidden_path", "Skill package is read-only");
    }
    return {catalog, skill, relative: path.relative(catalog.root.canonicalPath, skill.root.canonicalPath).split(path.sep).join("/")};
  };
  secured.post(base, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const body = createBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({error:"invalid_skill_request"});
    try {
      const catalog = deps.catalog(request);
      if (!catalog || catalog.root.access !== "read_write") return reply.code(403).send({error:"skill_read_only"});
      deps.validateCreation?.(body.data);
      const result = createSkillPackage(catalog, body.data);
      const outcome = deps.onChanged ? await deps.onChanged(result.name) : {};
      return reply.code(201).send({...result, ...outcome});
    } catch (error) { return fail(reply, error); }
  });
  secured.get(base + "/:name/package", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    try {
      const skill = deps.skill(request);
      if (!skill) throw new WorkspaceReadError("not_found", "Skill package not found");
      let deleteRevision: string | null = null;
      try {
        const {catalog, relative} = locate(request,skill);
        deleteRevision = workspaceTreeTrashRevision(catalog.root, relative);
      } catch (error) {
        if (!(error instanceof WorkspaceReadError) || error.code !== "forbidden_path") throw error;
      }
      return {deleteRevision, ...deps.inspect?.(skill)};
    } catch (error) { return fail(reply, error); }
  });
  secured.delete(base + "/:name/package", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const body = deleteBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({error:"invalid_skill_request"});
    try {
      const {catalog, skill, relative} = locate(request);
      trashWorkspaceTree(catalog.root, relative, body.data.expectedRevision);
      const outcome = deps.onChanged ? await deps.onChanged(skill.name) : {};
      return {name:skill.name, ...("packageId" in skill ? {packageId:skill.packageId} : {}), ...outcome};
    } catch (error) { return fail(reply, error); }
  });
}
