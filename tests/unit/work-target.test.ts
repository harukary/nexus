import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { sameExecutionTarget } from "../../src/projects/work-target.js";
import { resolveWorkTarget } from "../../src/projects/worktrees.js";
import { createTestStore } from "../helpers/createTestStore.js";

describe("execution target identity", () => {
  const projectId = "recipe";
  const checkoutRoot = "/work/recipe";
  const workingDir = checkoutRoot + "/api";
  const target = { projectId, workingDir, checkoutRoot };

  it("compares execution fields, not serialization order or binding metadata", () => {
    const binding = { updatedAt: "yesterday", checkoutRoot, workingDir, projectId };
    expect(sameExecutionTarget(binding, target)).toBe(true);
    expect(sameExecutionTarget(target, { ...target, projectId: "other" })).toBe(false);
    expect(sameExecutionTarget(target, { ...target, workingDir: checkoutRoot })).toBe(false);
    expect(sameExecutionTarget(target, { ...target, checkoutRoot: workingDir })).toBe(false);
  });

  it("never treats an absent legacy checkout as a wildcard", () => {
    const legacy = { projectId, workingDir };
    expect(sameExecutionTarget(legacy, { workingDir, projectId })).toBe(true);
    expect(sameExecutionTarget(legacy, target)).toBe(false);
    expect(sameExecutionTarget(target, legacy)).toBe(false);
  });

  it("distinguishes backend defaults, unassigned paths and registered projects", () => {
    const unassigned = { projectId: null, workingDir };
    expect(sameExecutionTarget(undefined, null)).toBe(true);
    expect(sameExecutionTarget(unassigned, null)).toBe(false);
    expect(sameExecutionTarget(unassigned, { workingDir, projectId: null })).toBe(true);
    expect(sameExecutionTarget(unassigned, { ...unassigned, workingDir: checkoutRoot })).toBe(false);
    expect(sameExecutionTarget(unassigned, { workingDir, projectId })).toBe(false);
  });

  it("resolves a registered secondary root without implicit registration or rebinding", () => {
    const store = createTestStore();
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-")));
    try {
      const primaryRoot = path.join(base, "repo");
      const secondary = path.join(base, "other");
      const nested = path.join(secondary, "app");
      fs.mkdirSync(primaryRoot);
      fs.mkdirSync(nested, { recursive: true });
      const scope = { workspaceId: "default", projectId };
      store.createProject({ workspaceId: scope.workspaceId, id: projectId, name: "Fixture", primaryRoot });
      const request = { ...scope, workingDir: nested };
      expect(() => resolveWorkTarget(store, request)).toThrow("project_working_dir_outside_roots");
      store.upsertProjectRoot({ ...scope, path: secondary, access: "read_write" });
      expect(resolveWorkTarget(store, request)).toEqual({ projectId, workingDir: nested, checkoutRoot: secondary });
      expect(() => resolveWorkTarget(store, { ...request, expectedCheckoutRoot: primaryRoot }))
        .toThrow("work_target_unavailable");
      expect(store.listProjects({ workspaceId: scope.workspaceId })).toHaveLength(1);
    } finally {
      store.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
