import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { resolvePathLike } from "../../../config/paths.js";
import { loadNexusConfig, nexusConfigSchema, resolveDeviceProjectRoots, writeNexusConfig } from "../../../config/product-config.js";
import { isProtectedProjectPath } from "../../../projects/workspace-reader.js";

const root = z.string().trim().max(1024).regex(/^(?:\/|~(?:\/|$))/);
const updateSchema = z.object({ expectedRoots: z.array(z.string()), roots: z.array(root).min(1).max(16) }).strict();

function usable(value: string): boolean {
  try {
    const real = fs.realpathSync.native(resolvePathLike(value));
    return fs.statSync(real).isDirectory() && real !== path.parse(real).root && !isProtectedProjectPath(real);
  } catch {
    return false;
  }
}

/** The parent folders devices may browse and add projects under. Read on every request, so no restart is needed. */
export function registerProjectRootsRoutes(secured: FastifyInstance, deps: { nexusHome: string }): void {
  const url = "/api/system/host/project-roots";
  secured.get(url, async () => ({ roots: resolveDeviceProjectRoots(loadNexusConfig({ nexusHome: deps.nexusHome }).config) }));
  secured.put(url, async (request, reply) => {
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "project_roots_invalid" });
    const loaded = loadNexusConfig({ nexusHome: deps.nexusHome });
    if (!loaded.config) return reply.code(409).send({ error: "nexus_config_unavailable" });
    if (!isDeepStrictEqual(resolveDeviceProjectRoots(loaded.config), parsed.data.expectedRoots)) {
      return reply.code(409).send({ error: "project_roots_changed" });
    }
    const roots = [...new Set(parsed.data.roots)];
    if (!roots.every(usable)) return reply.code(400).send({ error: "project_root_not_usable" });
    const next = structuredClone(loaded.config);
    next.security.deviceProjectRoots = roots;
    writeNexusConfig(loaded.path, nexusConfigSchema.parse(next));
    return { roots };
  });
}
