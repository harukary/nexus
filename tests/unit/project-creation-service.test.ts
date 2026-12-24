import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectCreationService } from "../../src/projects/project-creation-service.js";
import { normalizeProjectRemote, prepareProjectRepository, ProjectCreationError } from "../../src/projects/project-remotes.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

const owner = "device:one";
const workspaceId = "default";
const remoteUrl = "https://github.com/owner/example.git";
let root: string;
let fixture: string;
let dbPath: string;
let store: SqliteStore;

beforeEach(() => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-creation-")));
  root = path.join(base, "projects");
  fixture = path.join(base, "fixture.git");
  dbPath = path.join(base, "test.sqlite");
  fs.mkdirSync(root);
  fs.mkdirSync(fixture);
  store = new SqliteStore(dbPath);
  applyTestMigrations(store);
});

afterEach(() => {
  store.close();
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

const deps = () => ({
  store, workspaceId, roots: () => [root], remoteHosts: () => ["github.com"], onStorageFailure: vi.fn()
});

describe("project creation operations", () => {
  it("accepts a basename beginning with two dots when it is a single folder name", async () => {
    const service = new ProjectCreationService(deps());
    const input = { requestId: "dot-prefix", source: { kind: "new" } as const, folderName: "..example", parentPath: root };
    service.submit(owner, input);
    await expect.poll(() => service.get(owner, input.requestId)?.status).toBe("succeeded");
    expect(store.listProjects({ workspaceId })).toMatchObject([{ primaryRoot: path.join(root, "..example") }]);
  });

  it("reserves a canonical destination across concurrent requests and clones an empty fixture", async () => {
    execFileSync("git", ["init", "--bare", "--template="], { cwd: fixture, stdio: "ignore" });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const prepare = vi.fn(async (destination: string, remote?: string) => {
      expect(remote).toBe(remoteUrl);
      await barrier;
      execFileSync("git", ["clone", "--template=", "--", fixture, "."], { cwd: destination, stdio: "ignore" });
    });
    const service = new ProjectCreationService({ ...deps(), prepare });
    const input = { requestId: "first", source: { kind: "clone", remoteUrl } as const, folderName: "empty", parentPath: root };
    service.submit(owner, input);
    expect(service.submit(owner, input)).toMatchObject({ status: "running", stage: "cloning" });
    expect(() => service.submit("device:two", { ...input, requestId: "second" })).toThrow("project_destination_exists");
    expect(service.get("device:two", input.requestId)).toBeNull();
    expect(store.listProjects({ workspaceId })).toEqual([]);
    release();
    await expect.poll(() => service.get(owner, input.requestId)?.status).toBe("succeeded");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(store.listProjects({ workspaceId })).toMatchObject([{ primaryRoot: path.join(root, "empty") }]);
  });

  it("cleans an owned empty failure and keeps partial data and registration failures recoverable", async () => {
    const service = new ProjectCreationService({
      ...deps(),
      prepare: async (destination) => {
        if (path.basename(destination) === "unregistered") return prepareProjectRepository(destination);
        if (path.basename(destination) === "partial") fs.writeFileSync(path.join(destination, "keep"), "partial");
        throw new ProjectCreationError("project_init_failed", 502);
      }
    });
    const input = { source: { kind: "new" } as const, parentPath: root };
    for (const folderName of ["empty", "partial"]) {
      service.submit(owner, { ...input, folderName, requestId: folderName });
      await expect.poll(() => service.get(owner, folderName)?.status).toBe("failed");
      expect(service.get(owner, folderName)?.retainedDirectory).toBe(Number(folderName === "partial"));
    }
    expect(fs.existsSync(path.join(root, "empty"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "partial", "keep"), "utf8")).toBe("partial");
    const failure = vi.spyOn(store, "createProject").mockImplementationOnce(() => { throw new Error("fixture storage failure"); });
    service.submit(owner, { ...input, folderName: "unregistered", requestId: "unregistered" });
    await expect.poll(() => service.get(owner, "unregistered")?.status).toBe("failed");
    expect(service.get(owner, "unregistered")).toMatchObject({ errorCode: "project_registration_failed", retainedDirectory: 1 });
    expect(fs.statSync(path.join(root, "unregistered", ".git")).isDirectory()).toBe(true);
    expect(store.listProjects({ workspaceId })).toEqual([]);
    failure.mockRestore();
  });

  it("marks unfinished durable operations interrupted on startup without replay or deletion", () => {
    const destination = path.join(root, "interrupted");
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, "keep"), "partial");
    const operation = { workspaceId, actorId: owner, id: "interrupted" };
    store.projectCreations.reserve(operation, "fingerprint", destination);
    store.projectCreations.setStage(operation, "cloning");
    store.close();
    store = new SqliteStore(dbPath);
    const prepare = vi.fn();
    const service = new ProjectCreationService({ ...deps(), prepare });
    service.recover();
    expect(service.get(owner, operation.id)).toMatchObject({
      status: "interrupted", stage: "cloning", errorCode: "project_creation_interrupted", projectId: null, retainedDirectory: 1
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(destination, "keep"), "utf8")).toBe("partial");
    expect(store.listProjects({ workspaceId })).toEqual([]);
  });

  it("rechecks current destination authority after preparation and retains the checkout on access change", async () => {
    let roots = [root];
    const service = new ProjectCreationService({
      ...deps(), roots: () => roots,
      prepare: async (destination) => {
        await prepareProjectRepository(destination);
        roots = [];
      }
    });
    const input = { requestId: "changed-authority", source: { kind: "new" } as const, folderName: "kept", parentPath: root };
    service.submit(owner, input);
    await expect.poll(() => service.get(owner, input.requestId)?.status).toBe("failed");
    expect(service.get(owner, input.requestId)).toMatchObject({ errorCode: "project_path_not_allowed", projectId: null });
    expect(store.listProjects({ workspaceId })).toEqual([]);
    expect(fs.statSync(path.join(root, "kept", ".git")).isDirectory()).toBe(true);
  });
});

describe("project remotes", () => {
  it("accepts only configured HTTPS and SSH endpoints, including Git SCP syntax", () => {
    const hosts = ["github.com", "git.example.test:2222"];
    for (const remote of [
      remoteUrl, "git@github.com:owner/example.git", "github.com:owner/example.git",
      "ssh://git@git.example.test:2222/owner/example.git"
    ]) expect(normalizeProjectRemote(remote, hosts)).toEqual({ remoteUrl: remote, folderName: "example" });
    for (const remote of [
      "--upload-pack=command", "ext::command", "https://user:pass@github.com/owner/repo",
      "https://github.com/owner/../repo", "https://github.com/owner/repo?token=example",
      "ssh://git@github.com/owner/%2e%2e/repo"
    ]) expect(() => normalizeProjectRemote(remote, hosts)).toThrow("project_remote_invalid");
    for (const remote of ["https://github.com.example.test/owner/repo", "https://github.com:8443/owner/repo"]) {
      expect(() => normalizeProjectRemote(remote, hosts)).toThrow("project_remote_host_denied");
    }
  });
});
