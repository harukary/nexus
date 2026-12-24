# Nexus Project and Codex App Projects registration

The GitHub Projects task ledger belongs to `project-ops`. This covers registering local working folders as Nexus Projects and, when asked, Codex App Projects.

## Nexus Project registration
1. Check existing registrations and paths with `nexusctl project list`; do not treat different folders as the same by name alone (do not implicitly add creation of a GitHub repository or visibility settings).
2. Register an existing or new target folder with `nexusctl project add [path] [--name <name>]` and read back ID and real path with `nexusctl project list`, `nexusctl project roots <projectId>`, and `nexusctl project worktrees <projectId>`.

## Codex App Projects API (explicit request only)
Do not edit the database or `.codex-global-state.json` directly. On the same `CODEX_HOME` as the target app, confirm the current contract with the installed Codex's `codex app-server generate-json-schema --experimental --out <tmp-dir>` and use JSON-RPC (`initialize` with `experimentalApi:true` → `initialized` → `project/list` → `project/create` with a stable `idempotencyKey`). API registration, display in the app, and membership of existing Threads are separate.
