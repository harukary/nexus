import { z } from "zod";

const evidence = z.object({ description: z.string().min(1), path: z.string().startsWith("/"), observedAt: z.string().datetime() }).strict();
export const taskHandoffSchema = z.object({
  version: z.literal(1), objective: z.string().min(1), projectRoot: z.string().startsWith("/"),
  sourceRevision: z.string().min(1), constraints: z.array(z.string().min(1)),
  decisions: z.array(z.object({ statement: z.string().min(1), source: z.string().min(1) }).strict()),
  completed: z.array(evidence), remaining: z.array(z.string().min(1)),
  jobs: z.array(z.object({ id: z.string().min(1), status: z.enum(["accepted", "running", "succeeded", "failed"]), artifact: z.string().startsWith("/").nullable() }).strict()),
  blockers: z.array(z.string().min(1)), updatedAt: z.string().datetime()
}).strict();
