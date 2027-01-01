# Skills Ownership, Runtime Scope, and Distribution

## Canonical sources

- common product Skills: `<nexus-repo>/global/skills/` (nexus-ops, nexus-bots, subagents, rich-response, browser, computer, mobile)
- private user Skills: `${NEXUS_CONTEXT_HOME:-$NEXUS_HOME}/user/skills/`
- project Skills: `<repo>/.agents/skills/`
- system Skills: backend-owned `$CODEX_HOME/skills/.system/`

Only common, locally authored private-user, and project sources are edited directly. Installed external Skills are read-only private-user snapshots, with source URL or local directory, package path, Git commit (when applicable), and content digest stored in `user/config/installed-skills/<name>.json`. This metadata is not published to backend homes.

## Generated backend surfaces

- Codex: `$CODEX_HOME/skills/`
- OpenCode: `$OPENCODE_HOME/skills/`
- Claude: `$CLAUDE_HOME/skills/`

Nexus works without any optional Skills. Select independent packages or author user Skills as needed; no optional repository, instruction preset or review automation is installed automatically. Common and private-user Skills are composed and published into backend homes. Antigravity receives enabled common and private-user Skills through its managed native plugin. System, project, and unmanaged backend-local Skills keep their native ownership and configuration.

## Invocation modes

The product configuration (`$NEXUS_HOME/config.jsonc`) controls the discovery of managed common and private-user Skills:

| Mode | Behavior |
|---|---|
| `auto` | Available for model selection and explicit invocation. |
| `manual` | Published for explicit invocation, with implicit model invocation disabled through native metadata. |
| `disabled` | Excluded from managed publication. |

`skills.defaultMode` is `auto` by default; `skills.overrides` selects the mode for an individual Skill. A disabled owning feature takes precedence: the `browser` feature is on by default, `computer` and `mobile` are off until enabled with `nexusctl features enable <name>` on the Host. Existing boolean settings are normalized to `auto` or `disabled` when read and saved in canonical form on the next configuration write. Project-local Skills use their backend-native metadata.

Publication sets `policy.allow_implicit_invocation: false` in Codex `agents/openai.yaml` for manual Skills. Claude, OpenCode and Antigravity receive `disable-model-invocation: true` in generated Skill frontmatter. OpenCode's vendor-specific autoinvocation override is normalized in managed output. Source files remain unchanged. Manual mode is a discovery policy, not an authorization boundary; the Skill remains readable and explicitly invocable.

The native Context and CLI surfaces expose enabled Skills, including those marked Manual. Codex receives a native structured Skill reference; Claude, Antigravity and OpenCode receive an explicit instruction to use the selected Skill. External MCP servers are configured through the [shared MCP registry](mcp.md), independently of Skill modes; authentication and invocation remain native to each backend.

The mobile Home tab manages shared Skills per paired host. It reads only managed Skill names, effective `auto` / `manual` / `disabled` modes, applicable configured backends, and a revision. Every update supplies that revision, saves the canonical host config, publishes generated Context to all configured backend surfaces, and reports runtime catalog state separately. Codex and Claude can refresh their Skill catalogs when supported; OpenCode and Antigravity changes apply to new sessions. Active sessions may retain cached Context. Mobile changes never restart the host, never expose the full config or generated files, and never implicitly enable a disabled host feature. A Skill blocked by a disabled feature is shown as such.

## Runtime scope versus source origin

These are different fields.

Runtime scope reported by Codex:

- `user`
- `repo`
- `system`

Source origin reported by nexus/local-dev:

- `common`
- `private_user`
- `project`
- `system`
- `unmanaged`

Common and private-user Skills are both usually reported by Codex as `scope:user`. Ownership must be determined from `origin`, not from runtime scope.

The publisher writes `.nexus-context-origins.json` to backend homes. Managed generated files are separately listed in `.nexus-sync-manifest`.

## Placement

- Nexus operation required by the product → common Skill
- optional reusable workflow → independently distributed Skill, installed into private-user Context
- user-specific cross-project workflow → private user Skill
- project-specific workflow or command → project Skill
- host, port, account, workspace mapping, machine path → private config
- reproducible implementation defect → code and tests
- detailed knowledge/variants → `references/`
- deterministic repeated work → `scripts/`
- static output assets → `assets/`

Use `nexus-ops` (its Context reference) when placement is unclear.

Common Skills are flat under `global/skills/<skill-name>/`. Category namespaces such as `skills/claw/` are not used: ownership is already expressed by the source root (`common`, `private_user`, `project`, `system`), and nested category directories create a second classification that does not affect runtime Skill names.

## Required shape

```text
skill-name/
├── SKILL.md
├── agents/
│   └── openai.yaml
├── references/
├── scripts/
└── assets/
```

- directory basename must match frontmatter `name`
- `description` defines trigger and non-trigger boundaries
- common/private-user Skill names must not collide
- system Skill names are reserved
- source symlinks are not allowed
- source trees are not merged by silent precedence
- project shadowing is reported through runtime origin analysis

## Commands

```bash
nexusctl context publish
nexusctl context check
nexusctl context audit
nexusctl skills reload --cwd <repo>
nexusctl skills list --cwd <repo>
nexusctl skills list --all
nexusctl skills set verify manual
nexusctl skills install owner/repository --path skills
nexusctl skills install owner/repository --path skills --skill verify
nexusctl skills install owner/repository --path skills --all
nexusctl skills install /absolute/path/to/skills --all
nexusctl skills update verify --preview
nexusctl skills update verify
nexusctl skills uninstall verify --confirm true
nexusctl skills audit --cwd <repo> --strict true
```

Responsibilities:

- `context publish`: validate sources and write backend files; does not reload runtime Skill caches
- `context check`: validate composition, generated parity, manifests, origins, unmanaged Skills, and legacy-surface removal
- `context audit`: public boundary + common/private Skill structure + semantic content + Context parity
- `skills reload`: Context publish + backend runtime Skill reload
- `skills list`: runtime entries with both `scope` and `origin`; `--all` reports managed modes and effective configuration
- `context shared`: inspect the host's managed shared Skill catalog, identity, mode and revision.
- `skills set <name> <auto|manual|disabled>`: apply the same revisioned host-wide managed Skill operation as Mobile; `enable` and `disable` are aliases for `auto` and `disabled`. Optional `--expected-revision REV` binds the change to an earlier inspection. Read the returned save/publication/runtime lifecycle; future-session application is not current-session reload. A disabled host feature or ambiguous name is rejected.
- `skills audit`: structural/content audits + Context parity + forced runtime reload/list + shadow/unmanaged report

## External Skills

The CLI, Mobile and Desktop use the same host API. Preview a Git repository or a local directory before selecting packages to install. Git sources use HTTPS and the configured remote-host allowlist; device access to local directories uses the authorized project roots. No source scripts are executed during installation. Install and update validate the selected package digests and catalog revision; Git installs additionally bind to the previewed commit. Updates use the original source and retain invocation mode. Optional workflow packages are independent of product feature flags; only the owning built-in operation Skills follow their host feature. A modified installed snapshot is not overwritten or removed by the external package manager. Uninstall removes the confirmed installed snapshot, not the original repository or directory. Existing common, system, unmanaged and locally authored user packages are not overwritten.

Install and uninstall responses distinguish saved source, generated publication, and runtime catalog reload; use the existing publication retry if publishing fails. Running sessions may retain older Context.

## Semantic content audit

Structural audit verifies files, metadata, size, references, and provenance. Semantic content audit separately checks active common/private Skill contracts for:

- deprecated Context commands and retired private routes
- broken Skill-local references
- concrete user path/account leakage in shared Markdown
- deleted public mapping paths
- Browser arbitrary-script commands without explicit unsafe opt-in
- truncated picker metadata
- explicit boundary, safety/gate, and completion/output sections for mutation-capable Skills

```bash
pnpm skills:audit:content
python3 scripts/audit-skill-content.py --strict --json
```

`nexusctl context audit` and `nexusctl skills audit` include this check.

## Mutation and read-back

After creating, updating, deleting, or renaming a Skill:

1. verify canonical source path
2. run `nexusctl skills reload --cwd <repo>`
3. verify publish result and `runtimeReloaded:true`
4. inspect origin counts, shadows, unmanaged entries, and backend errors
5. read back the generated backend path
6. confirm stale managed paths were removed

Private Skill API mutations must not report success after only writing the source. Publish and backend runtime read-back are part of completion.

## Asset and contamination rules

Common Skills must not contain:

- actual user home paths
- personal host-role assumptions
- workspace/account mappings
- private project IDs or history
- protected values
- binary assets without provenance or retained license/notice files

## Structural audit limits

Common Skills follow the shared distribution contract:

- description: at most 300 characters
- `SKILL.md`: at most 250 lines
- one Skill tree: at most 20 MiB
- one file: at most 5 MiB
- `agents/openai.yaml` must contain `display_name`, `short_description`, and `default_prompt`
- referenced local paths must exist
- binary assets require provenance or retained license/notice files
- generated residue, restricted-use markers, duplicate names, and repo-local `.system` copies are errors

Private-user and project profiles may report some size issues as warnings. `--strict true` makes warnings fail the audit.
