# Context loading and instruction ownership

## Canonical sources

| Scope | Source | Applies to |
| --- | --- | --- |
| Shared product rules | `global/AGENTS.md` | All backends and projects |
| User-private rules | `$NEXUS_CONTEXT_HOME/user/USER.md` | The configured user |
| Project rules | `<session-cwd>/AGENTS.md` and project-local Skills | The active project |
| Backend integration | `src/server/developer-instructions.ts` and adapter settings | The relevant execution backend |

The public repository does not contain user-private instructions, credentials, persistent conversation history, or runtime state. In particular, repository `AGENTS.md` is not a duplicate of `global/AGENTS.md`: the former is project-specific, while the latter is product-wide.

## Backend instruction publication

`nexusctl context publish` composes `global/AGENTS.md` and the private `USER.md` into backend-specific generated files:

```text
global/AGENTS.md + $NEXUS_CONTEXT_HOME/user/USER.md
  -> $CODEX_HOME/AGENTS.md
  -> $OPENCODE_HOME/AGENTS.md
  -> $CLAUDE_HOME/CLAUDE.md
```

Common and private-user Skills are published under each backend's `skills/` directory. Common and private-user prompts are published into Codex's `prompts/` directory. Generated files are not editable sources.

Within this repository, the root `CLAUDE.md` contains only `@AGENTS.md`, so Claude Code can load the same project rules as Codex and OpenCode without maintaining a second copy of them. The root `CLAUDE.md` is distinct from the generated user-level `$CLAUDE_HOME/CLAUDE.md`.

## Backend execution

### Codex

Nexus's Codex app-server adapter supplies the stable `APP_SERVER_DEVELOPER_INSTRUCTIONS` for thread start and resume. The backend reads its generated `$CODEX_HOME/AGENTS.md` and discovers project instructions for the active working directory. Developer instructions define execution/runtime contracts and do not replace project AGENTS.

### Claude Code

The Claude client sets `CLAUDE_CONFIG_DIR` to the configured Claude home, where the generated `CLAUDE.md` is stored. The project-level `CLAUDE.md` imports `AGENTS.md`. An explicitly configured `CLAUDE_APPEND_SYSTEM_PROMPT` is passed separately through `--append-system-prompt`; it is not part of Context publication.

### OpenCode

The OpenCode client uses the configured `OPENCODE_HOME` and publishes its generated `AGENTS.md` there. Project-level AGENTS and native Skills are resolved by the backend. OpenCode configuration and other tools' XDG configuration are separate boundaries; see `opencode-config-isolation.md`.

## Conversation messages and supplemental context

- A new user turn supplies its own text and the selected session/project settings.
- Native inputs carry the authenticated conversation identity needed for routing; another conversation's history is not implicitly merged into the text.
- Cron and heartbeat runs issue explicit task messages. They are not automatic additions to every user turn.
- Skills are selected from enabled runtime Skills; an index or Skill name is not proof that its full instructions were read.
- Prompt and history lookup use explicit backend/API or tool operations, not a shared implicit document injection.

## Editing, publication, and verification

Edit only the canonical source for the relevant ownership scope. `nexusctl context check` validates generated-file parity without publishing. `nexusctl context publish` writes generated files but does not automatically reload the runtime Skill cache. `nexusctl skills reload --cwd <repo>` publishes and requests a backend Skill reload. These operations must not be run concurrently, and common Context publication must use clean committed common source.

Implementation entrypoints: `src/context/context-composer.ts`, `src/context/shared-context-sync.ts`, `src/backends/claude/client.ts`, `src/backends/opencode/client.ts`, and `src/server/developer-instructions.ts`.
