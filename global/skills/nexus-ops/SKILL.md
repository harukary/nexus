---
name: nexus-ops
description: "Operate and investigate Nexus itself: tasks, cron, deploy, restart, settings, backends, history, debugging, storage; Context and Skill placement and publishing; explicit goal requests and goal continuations. Use general diagnostics for other incidents."
---

# nexus-ops

## Boundary

- Nexus runtime operation, settings, tasks, cron, maintenance, goals, and Context: this Skill
- Worker delegation: `subagents`; browser, desktop, and device operation: `browser` / `computer` / `mobile`
- Workflows outside the product, such as GitHub ledgers or general incident investigation, use an installed Skill or CLI/API that serves that purpose.

## Preflight & backend homes

Finish simple help or status queries with minimal reads. For operations involving the execution host or the application target, fix the target with `hostname`, `nexusctl paths`, `nexusctl status`, and private config.

When investigating backend CLI authentication or settings, use `$CODEX_HOME`, `$OPENCODE_HOME`, and `$CLAUDE_HOME` (`CLAUDE_CONFIG_DIR`) resolved by `nexusctl paths`, not the normal user home (`$NEXUS_CONTEXT_HOME/user` is the Context source, not a runtime home).

## Core CLI surfaces

- Settings, features, backends: `nexusctl config` / `nexusctl features` / `nexusctl backends` / `nexusctl opencode` / `nexusctl settings`
- Use `nexusctl config` / `features` / `skills set` for static configuration (features, backends, Skills) and `nexusctl settings set` for runtime DB settings; verify by read-back, and do not initialize another runtime without being asked.
- Projects, history, database compaction: `nexusctl project` / `nexus history` / `nexus recall` / `nexusctl compact`
- Host diagnostics, maintenance, MCP: `nexusctl host status|events|devices|check-update|power|update` / `nexusctl mcp`
- Automation and asynchronous tasks: `nexusctl automation` (schedule/event and prompt/script definitions, preview, revisioned CRUD, runs and history) / `nexus task`.

## Provider lifecycle & permissions

- Separate installation, enablement, supported version, and authentication with `nexusctl backends status`, and manage with `nexusctl backends install|enable|update --backend <kind> --apply` (official installer or native updater) and `nexusctl backends operations [id]`. A standalone operation returns only acceptance. Use `--wait [--no-restart]` only to wait synchronously for completion and any needed restart.
- To register an OpenCode API key, check the integration ID with `nexusctl backends login-options --backend opencode` and pass only the secret on stdin to `nexusctl backends login --backend opencode --integration <id> --key-stdin --apply` (distinguish regular OpenCode from Go, and check registration success and a real model response separately).
- Read current native permissions and revision with `nexusctl backends permissions --backend <kind>`, and update only permitted fields with `--set <field=value> --revision <rev> --apply --no-restart` (do not infer effective permissions from `null`; get explicit approval to widen permissions).

## Task execution

Use `nexus task run -- <command...>` for long jobs that terminate and for collecting detached results (run resident dev servers, Metro, and watchers in a separate terminal or OS supervisor). Tasks run with the host's OS permissions and do not inherit a backend sandbox. A new detached task is available on every backend, but only when the current native turn is confirmed unrestricted and needing no approval. The provider's own deny and ask rules are not enforced inside it, so apply them yourself. On `task_delegation_unavailable` no task was created: the `message` names the missing condition, so work within the allowed native tools or report it. Do not use tasks to get around missing permission or a refused operation. Confirm that the command and cwd are within the permitted work, and stop without the needed approval. Permission to connect to the gateway alone is not approval to run a task. Distinguish `thread_preflight` / `not_sent` (this call sent nothing) from `request_delivery_unconfirmed` (acceptance unknown). If a permission problem also prevents updating a goal, do not force it through another path or retry; tell the operator why you stopped and that a pause is needed. Right after submission return `accepted`, `task-id`, and `logPath` and end the turn; do not wait in your own sleep loop. After the completion notification, read back the log, artifacts, and target state, not only the exit code.

## Route (read only the reference you need)

- goal create / check / resume and runtime goal continuations (read before acting; a plain "continue" is not a goal request): `references/goals.md`
- Context ownership and placement, Skill and Prompt publish, reload, audit, migration: `references/context-management.md`
- deploy / restart / host move and env: `references/host-and-restart.md`
- cron and task operations, conditional schedules: `references/cron-and-task-ops.md`
- settings, shared MCP, Context drift reads, repository audit: `references/runtime-sync-and-repo-audit.md`
- Nexus Project and Codex App Projects registration: `references/project-provisioning.md`
- runtime failures by symptom: `references/failure-catalog.md`
- storage investigation and SQLite maintenance: `references/storage-maintenance.md`

## Mutation contract

1. Fix the target host, canonical source, and revision before changing anything.
2. A Prompt or Skill API change is not complete at source save; confirm publish and backend read-back (and runtime reload for Skills). Follow `references/context-management.md` for serializing Context locks.
3. Do not conclude a goal has stopped from `busy: active turn <id>` alone; check provider events, output, and silent time in order.

## Completion

Report the execution host and resolved homes, commands run and targets changed, publish, reload, and restart state, read-back evidence, artifact, task, and log paths, and unverified items or blockers.
