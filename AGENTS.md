## Repository development guide

Nexus is a TypeScript/Node.js orchestration layer for Codex, Claude Code, Antigravity, and OpenCode. This repository contains reusable product source, not individual users' runtime configuration or credentials.

## Source layout

- `src/backends/`: backend adapters and session contracts
- `src/conversations/` and `src/stream/`: native thread operations and assistant output projection
- `src/context/` and `global/`: shared instructions, Skills, and publication
- `src/server/`, `src/runtime/`, `src/storage/`: HTTP API, tasks, scheduling, and SQLite
- `scripts/`: setup, verification, and optional administration
- `tests/`: automated tests and fixtures (`tests/fixtures/`); `tests/formal/` contains bounded TLA+ models and their source mappings
- `docs/`: current specifications and explicitly identified design proposals

Common Context belongs in `global/`; user-specific Context belongs in `$NEXUS_CONTEXT_HOME/user/`; project-local instructions belong in each project's own `AGENTS.md` or `.agents/skills/`. Generated backend Context files are publication outputs, not editable sources.

## Local development

Requires Node.js 22.13+, pnpm 10+, and at least one supported backend CLI.

```bash
pnpm install --frozen-lockfile
pnpm run setup
pnpm lint
pnpm test
pnpm build
pnpm dev
```

`pnpm run setup` creates private configuration in `~/.nexus/` (or explicitly selected `NEXUS_HOME`). The `pnpm start` command runs a compiled server. Keep project-independent defaults in `env.sample` and `templates/config.jsonc`.

## Change rules

- Prefer simple, explicit ownership and error paths. Do not add speculative compatibility aliases, fallback chains, or redundant helpers.
- Preserve external API contracts and persisted SQLite migrations that existing installations need.
- Keep tests next to affected behavior: `tests/unit/`, `tests/integration/`, and `tests/e2e/`.
- Use `pnpm lint`, relevant Vitest suites, and `pnpm build` to verify behavior changes. The public-source gate is `pnpm context:audit:public`.
- Check that setup, public examples, and docs match the actual implementation.
- Keep secrets, credentials, personal paths, account IDs, runtime databases, logs, and generated assets out of commits.
- Treat a source edit, a commit, a Context publication, a running daemon update, and an external release as separate steps; report only what was verified.
- Do not restart a running service or publish changes merely because source files were edited.

## Git and review

For substantive repository development, read and follow [nexus-development](.agents/skills/nexus-development/SKILL.md). Use GitHub Issues as coherent, commit-sized work units, maintain a self-contained Problem / Goal / Approach / Results body, and link verified commits to the Issue. The default is direct integration into `main`; PRs are optional. Preserve unrelated and concurrent changes, verify the affected tests and review the intended public Git file set before pushing.
