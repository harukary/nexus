import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { hookBackendSchema, hookDigestSchema, hookPackageIdSchema, type HookBackend, type HookPackageSummary } from "./hook-packages.js";
import { assertSyncPathWithinRoot } from "./sync-tree.js";
import { acquireHookLock } from "./hook-lock.js";

const approvalSchema = z.object({
  digest: hookDigestSchema,
  backends: z.array(hookBackendSchema).min(1).refine(values => new Set(values).size === values.length),
  // A fresh activation token prevents cached registrations from becoming live again.
  activations: z.partialRecord(hookBackendSchema, z.string().uuid()),
}).strict().refine(value => Object.keys(value.activations).every(backend => value.backends.includes(backend as HookBackend)));
const registrySchema = z.object({ approvals: z.record(hookPackageIdSchema, approvalSchema) }).strict();
export type HookApprovals = z.infer<typeof registrySchema>;

export function hookApprovalRevision(registry: HookApprovals): string {
  return createHash("sha256").update(JSON.stringify(registry)).digest("hex");
}

export function hookApprovalStatus(registry: HookApprovals, item: HookPackageSummary):
  "unapproved" | "source_changed" | "approved" {
  const approval = registry.approvals[item.id];
  if (!approval) return "unapproved";
  if (!item.digest || approval.digest !== item.digest) return "source_changed";
  return "approved";
}

export class HookApprovalError extends Error {
  constructor(readonly code: "hook_revision_conflict" | "hook_source_changed" | "hook_registry_busy" | "invalid_hook_backend") {
    super(code);
  }
}

/** Host-local authorization evidence only; it is not native trust or activation. */
export class HookApprovalStore {
  readonly file: string;
  constructor(readonly nexusHome: string) {
    this.file = path.join(nexusHome, "hook-approvals.json");
  }

  read(): HookApprovals {
    if (!fs.existsSync(this.nexusHome)) return { approvals: {} };
    assertSyncPathWithinRoot(this.nexusHome, this.file);
    const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
    if (!stat) return { approvals: {} };
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || (stat.mode & 0o077))
      throw new Error("Invalid private Hook approval registry");
    return registrySchema.parse(JSON.parse(fs.readFileSync(this.file, "utf8")));
  }

  approve(input: {
    expectedRevision: string; expectedDigest: string; backends: HookBackend[];
    readCurrentPackage: () => HookPackageSummary; confirm: true;
  }): HookApprovals {
    if (input.confirm !== true) throw new Error("Hook authorization requires confirmation");
    return this.update(input.expectedRevision, registry => {
      const current = input.readCurrentPackage();
      if (!current.definition || current.digest !== input.expectedDigest || current.problem)
        throw new HookApprovalError("hook_source_changed");
      const backends = [...new Set(input.backends)].sort() as HookBackend[];
      if (!backends.length || backends.some(backend => !current.definition!.backends.includes(backend)))
        throw new HookApprovalError("invalid_hook_backend");
      registry.approvals[current.id] = { digest: current.digest, backends, activations: {} };
    });
  }

  setEnabled(input: {
    id: string; expectedRevision: string; backend: HookBackend; enabled: boolean;
    readCurrentPackage: () => HookPackageSummary;
  }): HookApprovals {
    hookPackageIdSchema.parse(input.id);
    return this.update(input.expectedRevision, registry => {
      const approval = registry.approvals[input.id];
      if (!approval) throw new HookApprovalError("hook_source_changed");
      if (!input.enabled) {
        delete approval.activations[input.backend];
        return;
      }
      const current = input.readCurrentPackage();
      if (current.id !== input.id || !current.definition || current.digest !== approval.digest || current.problem)
        throw new HookApprovalError("hook_source_changed");
      if (!approval.backends.includes(input.backend) || !current.definition.backends.includes(input.backend))
        throw new HookApprovalError("invalid_hook_backend");
      approval.activations[input.backend] ??= randomUUID();
    });
  }

  revoke(id: string, expectedRevision: string): HookApprovals {
    hookPackageIdSchema.parse(id);
    return this.update(expectedRevision, registry => { delete registry.approvals[id]; });
  }

  private update(expectedRevision: string, change: (registry: HookApprovals) => void): HookApprovals {
    fs.mkdirSync(this.nexusHome, { recursive: true, mode: 0o700 });
    let release:()=>void;
    try { release=acquireHookLock(this.nexusHome,this.file+".lock.sqlite"); }
    catch (error) {
      if (error instanceof Error && /database is locked/.test(error.message)) throw new HookApprovalError("hook_registry_busy");
      throw error;
    }
    try {
      const registry = this.read();
      if (hookApprovalRevision(registry) !== expectedRevision)
        throw new HookApprovalError("hook_revision_conflict");
      change(registry);
      const valid = registrySchema.parse(registry);
      const tmp = this.file + ".tmp-" + randomUUID();
      try {
        fs.writeFileSync(tmp, JSON.stringify(valid, null, 2) + "\n", { mode: 0o600, flag: "wx" });
        assertSyncPathWithinRoot(this.nexusHome, this.file);
        fs.renameSync(tmp, this.file);
      } finally { fs.rmSync(tmp, { force: true }); }
      return valid;
    } finally {
      release();
    }
  }
}
