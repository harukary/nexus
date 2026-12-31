---
name: context-management
description: Design and verify ownership, publish, runtime reload, audit, and migration of AGENTS.md, shared, private-user, and repo-local Skills and Prompts, and backend generated surfaces. Not for daemon operation, tasks, cron, or runtime operations (nexus-ops).
---

# context-management

## Ownership layers

- common product source: `<nexus-repo>/global/{AGENTS.md,skills,prompts}`
- private user source: `${NEXUS_CONTEXT_HOME:-$NEXUS_HOME}/user/{USER.md,skills,prompts,config}` (externally installed Skills are kept as read-only snapshots; origin metadata is in the private `user/config/installed-skills/<name>.json`)
- project source: `<repo>/AGENTS.md`, `<repo>/.agents/{skills,commands}/**`
- private evidence/state: `${NEXUS_CONTEXT_HOME:-$NEXUS_HOME}/{memory,wiki}/**`, runtime DB/log/artifacts
- generated surfaces (direct publish targets — never edit directly):
  - Codex: `$CODEX_HOME/{AGENTS.md,skills,prompts}`, `<repo>/.codex/prompts`
  - OpenCode: `$OPENCODE_HOME/{AGENTS.md,skills}`, `<repo>/.opencode/commands`
  - Claude: `$CLAUDE_HOME/{CLAUDE.md,skills}`
  - Antigravity: `<nexusHome>/.gemini/config/plugins/nexus-interactive/` (all enabled shared Skills + optional `${NEXUS_CONTEXT_HOME}/user/config/antigravity/mcp_config.json`)

Codex runtime `scope:user` contains both `common` and `private_user` Skills. Always resolve ownership from `.nexus-context-origins.json` or the API `origin` field (`common | private_user | project | system | unmanaged`); report `unmanaged` entries without deleting them.

## Placement gate

- Contracts every user needs before Skill selection → `global/AGENTS.md`. Usage contracts specific to a Nexus feature → common Skill (`global/skills/`). Optional work workflows are Skills that can be installed externally.
- User-specific cross-cutting collaboration rules → `USER.md`; user-specific workflows → private user Skill (`user/skills/`)
- Requirements and procedures of one repository → `<repo>/AGENTS.md` or `<repo>/.agents/{skills,commands}/`
- Structured settings such as host, port, path, ID, and mappings → private config (do not embed in prose)
- History, tentative notes, evidence → `memory/`, `wiki/`. Reproducible product bugs → code and tests (do not hide them with Context workarounds)

## Publish contract

- Duplicate Skill names (frontmatter `name` collision or a reserved system name), Prompts with the same relative path, and source symlinks are all errors (no merge or silent precedence). The old intermediate surfaces `${NEXUS_CONTEXT_HOME}/{AGENTS.md,skills,prompts}` must not exist after migration.
- `<repo>/.agents/commands` is mirrored by project sync to `<repo>/.codex/prompts` and `<repo>/.opencode/commands` under a manifest.
- **Clean common-source gate**: while there are uncommitted changes under `global/`, `publish` / `reload` are refused and `context check` fails (at first startup without generated surfaces this fails; with existing surfaces the previous ones are kept and the service runs).
- The manifest bounds the generated files Nexus owns. Generated files are updated by renaming a temporary file in the same directory, and only unneeded files recorded in the previous manifest are removed. Unmanaged files are left to their owners. Backends are not updated in one transaction, so after a partial failure establish each backend's state with `context check`.

## Skill selection and application

- `auto` is selectable from natural language, `manual` only when named, `disabled` is not distributed. manual is not an access control. Disabling an owning feature takes precedence; project settings follow each backend.
- `skills set` saves and distributes a host-wide setting. Read the revision and the save, distribution, and application results; after a failure, check the current value before retrying.

## Command responsibilities

```text
nexusctl context migrate [--dry-run]
nexusctl context publish
nexusctl context check
nexusctl context audit
nexusctl context shared
nexusctl skills list [--backend <codex|opencode|claude|antigravity>] [--cwd <path>] [--force-reload true|false]
nexusctl skills list --all
nexusctl skills explain <skill-name>
nexusctl skills set <skill-name> <auto|manual|disabled> [--expected-revision REV]
nexusctl skills install <repo-or-dir> [--path <dir>] [--skill <name> | --all]
nexusctl skills update <skill-name> [--preview]
nexusctl skills uninstall <skill-name> --confirm true
nexusctl skills reload [--backend <codex|opencode|claude|antigravity>] [--cwd <repo>]
nexusctl skills audit [--backend <codex|opencode|claude|antigravity>] [--cwd <repo>] [--json] [--strict true|false]
nexusctl context prompts --scope shared | prompt|prompt-save|prompt-delete NAME --scope user ...
nexusctl subagents definitions --scope shared | definition|definition-save|definition-delete NAME --scope user ...
```

- `context publish` only distributes files and does not refresh runtime Skill caches. `skills reload --backend <kind>` returns the selected backend's result after distribution. Codex reloads its cache where supported; Claude confirms recognition in a new process. OpenCode and Antigravity are distributed for the next session, with the runtime unconfirmed. For each backend check status, reason, runtimeReloaded, originCounts, and the list for the same cwd; do not assume an in-progress turn sees the change.
- `skills audit` and `skills list --force-reload true` publish and reload at run time, so do not use them for read-only checks before applying.
- **Exclusive lock**: `context check`, `context audit`, `context publish`, `skills reload`, and `skills audit` share one lock, so never run them in a parallel batch; **run them serially**.
- Prompt API save and delete update the source, publish, and read back as one unit and roll back on failure. Skill package operations distinguish saving from publication and are not undone automatically. Subagent definitions have no generated surface. Keep private bodies out of argv and logs.

## Migration

- `references/migration-and-review.md` describes the legacy layout migration.

## Validation and completion

Judge source edit, commit/push, publish, and runtime reload as separate stages. Check the whole Skill reference graph (references between documents, scripts and assets, and references from external docs) against the execution contract, and confirm it holds in the source and the required generated surfaces. For merges and deletions, check ownership, the runtime list, and the physical generated directories. Distinguish a successful structural audit from verifying that a principle actually improves decisions.
