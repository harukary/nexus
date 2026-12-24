# Context Source and Backend Publication

## Ownership

```text
<nexus-repo>/global/
├── AGENTS.md
├── skills/**
└── prompts/**

${NEXUS_CONTEXT_HOME:-$NEXUS_HOME}/user/
├── USER.md
├── skills/**
├── prompts/**
├── config/**

$CODEX_HOME/
├── AGENTS.md
├── skills/**
├── prompts/**
├── .nexus-sync-manifest
├── .nexus-prompts-sync-manifest
└── .nexus-context-origins.json

$OPENCODE_HOME/
├── AGENTS.md
├── skills/**
└── .nexus-context-origins.json

$CLAUDE_HOME/
├── CLAUDE.md
├── skills/**
└── .nexus-context-origins.json
```

`memory/`, `wiki/`, runtime DB, logs, and artifacts are private state and are never published into `global`.

Legacy `${NEXUS_CONTEXT_HOME}/{AGENTS.md,skills,prompts}` intermediate surfaces are removed after migration.

## Runtime scope and source origin

Runtime scope is supplied by a backend. Source origin is supplied by nexus.

```text
runtime scope: user | repo | system
source origin: common | private_user | project | system | unmanaged
```

Codex `scope:user` does not mean private-user ownership. It contains both common and private-user generated Skills.

## Commands

```bash
nexusctl context migrate --dry-run [--full] [--pretty]
nexusctl context migrate [--full] [--pretty]
nexusctl context publish [--full] [--pretty]
nexusctl context check [--full] [--pretty]
nexusctl context audit [--full] [--pretty]
nexusctl skills reload --cwd <repo>
```

- `migrate --dry-run`: report legacy actions and conflicts without writing
- `migrate`: one-time legacy layout migration; only exact matches are skipped automatically
- `publish`: validate and compose sources, then publish generated backend files; runtime Skill caches are not reloaded
- `check`: run composer-equivalent source validation and verify managed files, manifests, origin metadata, unmanaged entries, and legacy-surface removal
- `audit`: run public-boundary, common/private Skill structure/content, and Context parity checks
- `--full` restores complete reports or the detailed diagnostic lines; `--pretty` only changes JSON indentation. Default output is compact and command-specific.
- `skills reload`: publish plus runtime Skill reload
- `context shared`: read managed shared Skill/MCP identities, effective modes, backend projection states and revisions from the same host API as Mobile. No publication.
- `skills set NAME MODE` (or `skills enable|disable NAME`): resolve an unambiguous managed shared Skill, then apply the revision-checked Mobile operation. `--expected-revision REV` binds the mutation to an earlier inspected catalog. The result distinguishes source save, publication, per-backend catalog reload and future-session application. These are host-wide operations, not cwd-specific Skill overrides.

### AGENTS and user instructions

Resolve the actual host and installation with `hostname`, `nexusctl paths` and `nexusctl host status`. On the authorized checkout, use `git rev-parse --show-toplevel` and the applicable parent/child instruction files to identify the repository instruction scope. Common instructions are `global/AGENTS.md` in the Nexus product checkout; private cross-project instructions are `user/USER.md` under the resolved `nexusContextHome`. Read and edit those exact source files through ordinary local file tools with the user's authorization. Repository instructions stay in the actual checkout (including its worktree); do not edit a generated backend copy or the Nexus repository's AGENTS.md to change another project. No extra AGENTS store or remote shell is needed.

For a common source change, validate and commit before publishing; for a private source change, validate the source and use `nexusctl context publish` followed by `nexusctl context check`. Check generated files in the actual backend homes and start a new native session when its instructions are loaded only at session start. Publication is not proof that a running Thread has reloaded AGENTS.

## Native lifecycle Hook packages

[Hook packages](hooks.md) use Common, User and registered Project sources with explicit Host-local digest approval, backend enablement and native publication. Use `nexusctl context publish --hooks --expected-revision REV --confirm true` after review and `nexusctl context check --hooks` for read-only verification (equivalent to the dedicated `nexusctl hooks publish|check` operations). Both target the explicit scoped Host Hook contract; ordinary Context synchronization does not implicitly activate executable code. Native registration read-back is not proof of runtime execution. Hooks are separate from asynchronous Automation Event triggers.

## Migration safety

- same-name Skills are compared by complete tree digest
- same-path Prompts are compared by file digest
- exact matches may be skipped
- differing content and symlinks become explicit conflicts
- conflict reports include legacy, existing-source, and archive paths
- migration marker is not written while conflicts remain
- legacy Context is archived before successful mutation

## Collision and publication rules

- common/private-user Skill names must be unique by frontmatter `name`
- system Skill names are reserved
- common/private-user Prompt relative paths must not collide
- source symlinks are rejected
- source composition happens in a temporary staging tree; each backend receives a projection of the configured managed Skill invocation modes (see [Skills](skills.md))
- parity checks compare each backend against its own generated projection, not against another backend's metadata
- each generated file is updated through temp-file + rename
- backend homes are not one cross-backend transaction; partial backend publication must be reported and followed by `context check`
- managed manifests restrict deletion to nexus-owned generated files
- unmanaged backend files are reported but not deleted
- publication validates links on managed paths; unrelated system and unmanaged links are left alone

## Prompt and Skill mutations

API mutation completion is:

```text
validate input
→ mutate canonical source
→ publish
→ generated backend read-back
→ runtime reload when required
```

Prompt mutations attempt conditional source rollback on publication failure. Skill package file operations instead confirm the saved source separately from publication: a move to Trash or another file operation must not be silently undone. If publication fails, the source remains saved and publication alone can be retried. Generated tree publication checks the actual output bytes and the absence of removed managed paths; runtime catalog reload is a separate result.

Skill package management uses the canonical source folders and the existing scoped Files API:
- Home Context lists built-in Common packages, externally Installed packages (read-only snapshots), and locally authored User packages (writable). Project Context lists packages in the selected authorized checkout. Creation uses the catalog's root capability and exclusive directory/file creation; names owned by Common, User or system Skills cannot be reused by a new User Skill.
- POST to `/api/context/shared/skills` or `/api/projects/:id/context/:checkoutId/skills` with name, description, instructions and rootToken creates a complete SKILL.md. Repository definitions remain native source files; they are not copied into provider-specific project Skill folders.
- The same base plus `/:name/files` provides the existing revision-checked file viewer/editor, including User associated files. SKILL.md edits preserve the package identity and require valid frontmatter; moving, duplicating or removing the entry file through the package file editor is forbidden.
- GET `/:name/package` returns a whole-package deletion revision when the host supports safe Trash and the subtree is writable. DELETE requires that revision and explicit confirmation. Deletion moves the entire package to the host Trash; protected descendants, stale revisions and unsupported hosts fail closed.
- User mutations return a distinct generated-publication/runtime result. POST `/api/context/shared/skills/publish` retries publication without repeating a source mutation. Running sessions may retain earlier Context. The Common source remains read-only in mobile.
- Shared Skill catalog entries expose a stable packageId derived from the origin and path relative to the canonical skills directory. Shared file, package and mode endpoints use that ID, not the invocation name. Conflicting or malformed readable definitions remain individually accessible for repair; mode changes are rejected for ambiguous identities. Common and system names remain reserved.
- Shared package detail reports per-configured-backend generated-file state: current, out_of_sync, excluded, unverified or conflict. The check compares source bytes, the same invocation-policy projection used by publication, ownership manifests and actual generated files (including the managed Antigravity plugin). Inaccessible or oversized packages are unverified. It does not claim native session reload or write files while inspecting.

Prompt management uses one authenticated Context API:
- `GET /api/context/prompts?scope=shared` lists Common and User source identities; `scope=repo&projectId=...&rootId=...` lists the selected authorized checkout. Repository editing requires an exact Git checkout, not an ancestor inferred from a nested project.
- `GET /api/context/prompts/entry?scope=user&name=project%2Fupdate` reads one definition; repository reads additionally require projectId and rootId. Common is read-only.
- `PUT` to the entry URL requires `{content,expectedRevision}` (null means exclusive creation). `DELETE` requires `{expectedRevision,confirm:true}`. Stale revisions return a conflict. The previous source is restored only if the exact applied revision is still present; ambiguous mutations must be read back, not retried blindly.
- Responses expose source origin, editable state, nested relative name, source content/revision on detail, and observed generated file parity (Codex for shared, Codex and OpenCode for repository). They do not expose absolute source/generated paths to mobile. Generated-file parity does not assert live-session reload. Source restoration and generated publication may fail independently.
- Home Context and Project Context share the Prompt editor and definition list. The source Markdown remains the authority; no duplicate Prompt store. Repository prompts use the selected Worktree.

The CLI uses exactly these endpoints, including publication and rollback semantics:

```sh
nexusctl context prompts --scope shared
nexusctl context prompt review --scope user
printf '%s' '{"content":"Review the changes.\\n","expectedRevision":null}' |
  nexusctl context prompt-save review --scope user --stdin
nexusctl context prompt-delete review --scope user --expected-revision REV --confirm true
```

For an edit, supply the revision returned by the exact detail read in the JSON body. For repository operations use `--scope repo --projectId ID --rootId ROOT`, never a guessed cwd. Standard input avoids placing definition bodies in process arguments (the contents are still private and must not be logged). The server validates bounded input; Common is read-only here. After uncertain delivery, read the exact source and publication state before deciding whether another mutation is needed.

## Custom Subagent definitions

Subagents are named worker roles, independent of any individual task or native backend session. Their canonical source is a flat Markdown file in `global/subagents/` (Common), `$NEXUS_CONTEXT_HOME/user/subagents/` (User), or `.agents/subagents/` in the selected Repository checkout. The filename is the identity. No generated provider copy or separate definition database is used. Prompt and Subagent files share the same bounded, revision-checked Markdown source store.

A definition has explicit YAML frontmatter followed by Markdown instructions:

```yaml
---
description: Independent code review
backend: codex
model: exact-host-model-id
reasoningEffort: high
sandbox: read-only
---
Review the supplied change independently and report findings with evidence.
```

A null reasoningEffort uses the worker backend's default. Model identifiers are exact, not preferences or fallback chains. The schema rejects unsupported launcher settings (including an explicit OpenCode worker effort); the detail endpoint reports observed model/effort availability separately from source validity. Saving a syntactically valid definition does not authorize a worker launch. Even a definition requesting full access must be constrained by the parent execution permission at dispatch.

The authenticated Context API uses the same shared/repo scope and checkout identifiers as Prompts:
- GET `/api/context/subagents?scope=shared` (or `scope=repo&projectId=...&rootId=...`) lists identities, metadata and source problems.
- GET `/api/context/subagents/entry?scope=user&name=reviewer` reads the source, revision, parsed definition and availability. Invalid or conflicting readable sources remain accessible for repair.
- PUT on the entry URL accepts `{metadata,instructions,expectedRevision}`, with null revision for exclusive creation; DELETE accepts `{confirm:true,expectedRevision}`. Common is read-only, User names cannot overwrite Common, and Repository may have a separate definition of the same name. An explicit reference never falls back to a different scope.
- The mobile Context Subagents tab uses the same catalog and source editor lifecycle as Prompts, with explicit role description, Backend, model, effort and sandbox fields. Actual launch and task provenance are separate from definition CRUD.
- `nexusctl subagents definition-save NAME --scope user --stdin` accepts the same JSON body (`metadata`, `instructions`, `expectedRevision`). `definition-delete NAME --scope user --expected-revision REV --confirm true` deletes the exact definition. Repository selection uses the explicit project and root IDs. `definitions` and `definition` remain the list/detail commands. Definition CRUD never launches a worker.

### Managed Subagent runs

`POST /api/conversations/:id/subagents` submits one worker to the existing Task runner. The request contains a UUID `clientRequestId`, `objective`, optional `noGoal`, and either a named selection (`{kind:"named",scope:"common"|"user"|"repository",name,revision}`) or direct selection (`{kind:"model",settings:{backend,model,reasoningEffort,sandbox}}`). The server resolves the parent's registered working target (an explicit No project directory is also valid); arbitrary cwd and command arguments are not accepted.

- The exact selected source revision and host model/effort catalog are validated before task reservation; after the asynchronous catalog probe, source, target, execution authority and permission are revalidated. No model, definition, effort or scope fallback is performed. Only the exact CLI model argument is recorded; acceptance does not establish the provider's actual resolved model or eventual success.
- Managed runs reuse the legacy CLI's native worker argument builder without loading gateway dotenv/secret files into the launcher. The prompt is a private transient task file, removed when the launcher reads it; Task metadata contains selection, settings and parent Thread identity, not the definition body or objective. Native output remains in the existing Task log. The 96 KiB combined prompt limit protects native argv limits.
- Managed runs support native read-only worker profiles on all four backends. Workspace-write currently requires a Codex parent and worker, the running and saved host policy to permit it without approval escalation, and an authorized writable checkout with no protected nested roots. Full-access managed launches and unverified writable profiles are rejected, not silently downgraded. These are native tool/sandbox profiles, not a claim of uniform OS-level isolation. The separate legacy local direct worker path remains unchanged.
- The Task ID is the supplied request UUID; same actor, Thread and request replay the existing receipt while its Task is retained. A different request using that UUID is rejected. An incomplete reservation is never overwritten. After operational retention expires, clients must not retry old IDs. `GET /api/conversations/:id/subagents/:taskId` reads the linked Task status without relaunching it. Fork never transfers Task ownership. Historical retired-context worker results remain source-owned and cannot acquire current execution authority.
- `nexusctl subagents definitions`, `nexusctl subagents definition`, `nexus subagent dispatch` and `nexus subagent receipt` use the same gateway contracts. The parent is responsible for assigning the objective, reading and evaluating the result, and integrating it.

## Explicit Composer invocation

- The Thread completion API accepts `kind=context` and returns Skill/Prompt names, descriptions when available, exact scope, source identity and revision. Repository definitions belong to the selected authorized checkout; shared definitions are available without a Project. Shared conflicts, disabled Skills and excluded managed Antigravity Skills cannot be invoked.
- `kind=subagent` (mobile `&`) uses the same completion endpoint and the managed worker launcher's validation. A registered Thread work target is required. It returns scoped named roles with exact revision or explicit backend/model selections; direct models use read-only and default effort. Unavailable valid roles/models are not selectable; provider discovery failures are distinct from an empty search.
- The `invocations` array in the common conversation input is ordered and independent of ordinary text, file references and uploaded artifacts. Mobile and CLI use the same references. Before execution, the server resolves each selected canonical source again; a missing or changed definition is an error, not a fallback to another scope. The revision identifies the selected Markdown entry, not a snapshot of every associated package file. Subagent references use `{kind:"subagent",selection:...}`, with the exact selection object of the managed dispatch API.
- Subagent selection instructs the parent to delegate a bounded objective using the selected revision/model and `nexus subagent dispatch`. Sending a message is not itself a worker launch. The parent receives the exact selection and validated settings, not the worker's instructions; actual launch resolves the definition and policy again and records Task provenance. No implicit substitution or permission downgrade occurs in the managed launcher. Parent model compliance and actual worker execution are distinct from send acceptance.
- Explicit Skill/Prompt invocation sends the verified Markdown instruction bodies in a bounded JSON-quoted block through the common backend text contract, with their source directories for relative references. It is not native slash-command execution, template-variable evaluation, or a generated-file publication operation. Backend permissions still apply; normal native Skill discovery and publication remain separate. Total selected instruction bodies are limited to 256 KiB.
- History and uncertain receipts retain source identity/revision, not copied private definition bodies. Edit/retry retain the selected definitions unless the client explicitly supplies a replacement array; an empty array removes them. Handoff records the historical invocation identities without re-executing them. A repeated accepted request does not reread the definition.

## Optional improvement workflows

Context ownership, publication and verification apply equally to manual edits and agent-authored automation. Improvement workflows are user-defined; Nexus does not schedule or apply Context changes automatically.

## Validation

```bash
nexusctl context publish
nexusctl context check
nexusctl context audit
nexusctl skills reload --cwd <repo>
nexusctl skills audit --cwd <repo> --strict true
```

Always report canonical source, generated backend path, runtime scope, source origin, publish/reload result, and unresolved unmanaged/shadow/conflict state.
