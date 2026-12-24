import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ProjectCreationRecord } from "../storage/project-creation-repository.js";
import type { SqliteStore } from "../storage/sqlite.js";
import { ProjectPathError, resolveProjectDirectory } from "./project-directory.js";
import { projectDestinationExists } from "./project-folders.js";
import { registerProjectDirectory } from "./project-registration.js";
import { normalizeProjectRemote, prepareProjectRepository, ProjectCreationError } from "./project-remotes.js";

export type ProjectCreationRequest = {
  requestId: string;
  source: { kind: "new" } | { kind: "clone"; remoteUrl: string };
  parentPath: string;
  folderName: string;
  name?: string | undefined;
};

function destinationConflict() {
  return new ProjectCreationError("project_destination_exists", 409);
}

export function projectCreationStatus(record: ProjectCreationRecord) {
  return {
    id: record.id,
    status: record.status,
    stage: record.stage,
    destination: record.destination,
    retainedDirectory: Boolean(record.retainedDirectory),
    error: record.errorCode,
    project: record.projectId && record.projectName ? { id: record.projectId, name: record.projectName } : null
  };
}

export class ProjectCreationService {
  constructor(private readonly deps: {
    store: SqliteStore;
    workspaceId: string;
    roots: () => string[];
    remoteHosts: () => readonly string[];
    prepare?: typeof prepareProjectRepository;
    onStorageFailure: () => void;
  }) {}

  recover() {
    const { store, workspaceId } = this.deps;
    store.projectCreations.transaction(() => {
      store.projectCreations.interruptRunning(workspaceId);
      store.projectCreations.prune(workspaceId);
    });
  }

  get(actorId: string, id: string) {
    const record = this.deps.store.projectCreations.get({ workspaceId: this.deps.workspaceId, actorId, id });
    return record ? this.observeRetainedDirectory(record) : null;
  }

  submit(actorId: string, input: ProjectCreationRequest) {
    const { store, workspaceId, roots } = this.deps;
    const repository = store.projectCreations;
    const key = { workspaceId, actorId, id: input.requestId };
    const fingerprint = createHash("sha256").update(JSON.stringify([
      input.source.kind, input.source.kind === "clone" ? input.source.remoteUrl : null,
      input.parentPath, input.folderName, input.name ?? null
    ])).digest("hex");

    const receipt = repository.transaction(() => {
      const previous = repository.get(key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new ProjectCreationError("project_request_conflict", 409);
        return { operation: previous };
      }
      if (input.source.kind === "clone") normalizeProjectRemote(input.source.remoteUrl, this.deps.remoteHosts());
      const parent = resolveProjectDirectory(input.parentPath, roots());
      const destination = path.join(parent, input.folderName);
      if (projectDestinationExists(destination) || repository.isReserved(workspaceId, destination) ||
          store.getProjectByPrimaryRoot({ workspaceId, primaryRoot: destination })) throw destinationConflict();
      repository.prune(workspaceId);
      repository.reserve(key, fingerprint, destination);
      return { operation: repository.get(key)!, parent };
    });

    if (receipt.parent) {
      void this.run(key, receipt.parent, receipt.operation.destination, input).catch(this.deps.onStorageFailure);
    }
    return this.observeRetainedDirectory(receipt.operation);
  }

  private observeRetainedDirectory(record: ProjectCreationRecord): ProjectCreationRecord {
    if (record.status !== "interrupted") return record;
    try {
      const authorizedDirectory = resolveProjectDirectory(record.destination, this.deps.roots());
      if (authorizedDirectory === record.destination) return { ...record, retainedDirectory: 1 };
    } catch (error) {
      if (!(error instanceof ProjectPathError)) throw error;
    }
    return record;
  }

  private async run(
    key: { workspaceId: string; actorId: string; id: string },
    parent: string,
    destination: string,
    input: ProjectCreationRequest
  ) {
    const { store, roots, remoteHosts, prepare = prepareProjectRepository } = this.deps;
    const repository = store.projectCreations;
    let created: fs.Stats | undefined;
    let prepared = false;
    let stage: "preparing" | "initializing" | "cloning" | "registering" = "preparing";
    const ownsDirectory = () => {
      const current = fs.lstatSync(destination, { throwIfNoEntry: false });
      return Boolean(created && current?.isDirectory() && current.dev === created.dev && current.ino === created.ino);
    };
    const revalidateDestination = () => {
      if (resolveProjectDirectory(destination, roots()) !== destination || !ownsDirectory()) {
        throw new ProjectPathError("project_path_not_allowed");
      }
    };

    try {
      const remote = input.source.kind === "clone" ? normalizeProjectRemote(input.source.remoteUrl, remoteHosts()).remoteUrl : undefined;
      if (resolveProjectDirectory(input.parentPath, roots()) !== parent) throw new ProjectPathError("project_path_not_allowed");
      try {
        fs.mkdirSync(destination, { mode: 0o755 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw destinationConflict();
        throw error;
      }
      created = fs.lstatSync(destination);
      revalidateDestination();
      stage = remote ? "cloning" : "initializing";
      repository.setStage(key, stage);
      await prepare(destination, remote);
      prepared = true;
      stage = "registering";
      repository.setStage(key, stage);
      repository.transaction(() => {
        revalidateDestination();
        const { project } = registerProjectDirectory(store, key.workspaceId, destination, input.name);
        repository.succeed(key, project);
        repository.prune(key.workspaceId);
      });
    } catch (error) {
      let retained = false;
      if (created) {
        try {
          revalidateDestination();
          if (!prepared) fs.rmdirSync(destination);
        } catch {
          // A partial checkout or a changed path must be left alone.
        }
        try {
          revalidateDestination();
          retained = true;
        } catch {
          // No owned and currently authorized directory can be offered for recovery.
        }
      }
      const code = error instanceof ProjectCreationError || error instanceof ProjectPathError
        ? error.code
        : stage === "registering" ? "project_registration_failed" : "project_prepare_failed";
      repository.transaction(() => {
        repository.fail(key, code, retained);
        repository.prune(key.workspaceId);
      });
    }
  }
}
