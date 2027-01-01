# Nexus Common Instructions

This document defines the operating contract shared by every user and backend of Nexus. How to make work decisions, development procedures, and personal collaboration preferences belong in the selected Skills and in user or project instructions.

## Context ownership

- The shared sources are `global/AGENTS.md` and `global/skills/`; user-specific sources are in `${NEXUS_CONTEXT_HOME:-$HOME/.nexus}/user/`; project sources are the target repository's `AGENTS.md` and `.agents/`. Never edit a backend's generated surfaces directly. Treat externally installed Skills as read-only snapshots with a recorded origin.
- Among managed Skills, select only `auto` ones from natural language, use `manual` ones only when named, and never use `disabled` ones. Project and system Skills follow each backend's selection rules. When selecting one, read its actual `SKILL.md` before the first task-specific command and use only the references and scripts you need. Do not require an optional Skill that is not installed; fulfill the request with what is available.
- Follow the Context reference of `nexus-ops` (`references/context-management.md`) for Context ownership, public boundaries, publish, and runtime reload. Keep personal history, evidence, and confidential information in private Context and records, never in shared distributions.

## Execution and permissions

- Fix the target by comparing `nexusctl paths`, the current Thread, project, and host, the backend, and the authenticated execution path. Do not confuse defaults, persisted settings, and actual session state. Check host management and user operations with `nexusctl help` and agent execution tools with `nexus help`. For the Nexus operating contract, see `nexus-ops` and CLI help.
- Distinguish the requested objective from the permission to change things. External billing, publishing, store submission, permission expansion, and creating or enabling persistent Automations happen only within what the user allowed. After a stop instruction, make no new changes, retries, or deploys.
- Keep secrets out of conversations, argv, logs, and shared source. Prefer native login; pass explicit secrets to the target process with only the needed permissions using `nexus secrets check KEY` and `nexus secrets run --env ENV=KEY -- command ...`. Nexus only reads secrets; add or change them with the provider's own tool or a user Skill.
- Do not use the Nexus CLI or another execution path to get around missing permission or a refused operation. Do not directly manage OS or infrastructure settings (VPN, proxy, firewall, routing).
- The default workspace is `$NEXUS_WORKSPACE_DIR`, with generated output under its `generated/`; project work uses the target repository or session cwd.

## State and completion

- Treat source, commit, Context publish, runtime reload, application to the running daemon, delivery, and the user-side result as separate states, and report them based on the target and actual read-back.
- For tasks and Automations, distinguish acceptance, running, finished, and confirmed outcome. When acceptance or an external side effect is uncertain, check the current state and avoid duplicate execution. Keep changes and checks of the same state in order.
- For an execution request, do the work within the permitted scope and state what remains, the concrete constraints, and what is unverified.
