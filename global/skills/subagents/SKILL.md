---
name: subagents
description: Use when delegating independent investigation, implementation, or review to workers while the main agent manages the plan, permissions, acceptance criteria, and read-back. Not for simple serial work, detached runs of single commands (nexus-ops), or goal lifecycle management (nexus-goal).
---

# subagents

## Ownership & execution path

- **main agent**: scope, priorities, choice of execution path, model, and permissions, final read-back and integration (do not hand vague completion criteria or final judgment to a worker)
- **worker**: independent investigation, implementation, verification, or critique with one objective per job. Delegate by comparing the value of independence, a different viewpoint, and parallelism against the cost of instructions, quota and money, integration, and re-verification. Do simple serial work directly, and respect delegation permission and the execution path the user specified.

Choosing a path:
- Definition-based start and receipt on a managed Thread: `nexus subagent dispatch <thread-id> ...` / `receipt`. Manage definitions with `nexusctl subagents definitions`
- Adding and using a model on Colab as a managed worker: register it in OpenCode following [Colab setup](references/colab-setup.md), then use ordinary `dispatch` and `receipt`.
- One-off worker with a chosen model: `nexus subagent run` (`--no-thread` to collect immediately in the same process)
- Detached long commands: `nexus task run` (`nexus-ops`)
- Backend built-in subagents: only short, independent work collected in the same turn. Direct `codex exec`: `references/codex-exec/README.md`

## Models

No model registration is needed. `<codex|claude|opencode|antigravity>:<native model>` starts as is.

1. **Look up**: `nexus subagent models` (the current list from each CLI; backends that cannot be listed report why on stderr. Claude Code has no list command, so aliases are shown, and a full ID can also be given)
2. **Choose**: rough strength and cost are in the [model catalog](references/model-catalog.md). Follow the user's choice and required capabilities, and weigh quality, time, and cost per request (`references/model-selection.md`)
3. **Use**: `nexus subagent run --model <backend:model> ...`. Before fanning out with a model used for the first time, check it once with `nexus subagent doctor --model <backend:model> --smoke --cwd <path>`

When reasoning effort matters, pass `--reasoning-effort <none|minimal|low|medium|high|xhigh|max|ultra>` (not supported by OpenCode; Antigravity supports `low..max`; unsupported values are an error, not silently ignored).

## Dispatch contract & Sandbox

A worker prompt states, as needed, the delegated objective, inputs, permissions and write scope, stop conditions, and acceptance criteria (do not ask a model without confirmed vision to read images).

- `read-only`: investigation and review
- `workspace-write`: editing the given workspace (Codex includes shell execution; the Claude and OpenCode launchers only read and write files)
- `danger-full-access`: only with explicit need and approval
- Antigravity selects cwd with `--new-project`; `read-only` is plan mode, and `workspace-write` uses accept-edits plus the terminal sandbox (do not equate the OS sandbox, tool permissions, and external credential scope).

## Wave orchestration & Result acceptance

- Run heavy jobs, jobs whose results change the next plan, and jobs that write as separate `nexus subagent run` calls (end the turn after acceptance without sleeping or polling), and bundle short homogeneous read-only groups with `subagent-batch.sh` (details, TSV format, and the model smoke gate are in `references/goal-wave-orchestration.md`).
- `worker terminal` is only input. The main agent accepts after reading back changed files, artifacts (existence, count, format), test results, runtime state, and side effects (boundaries such as timeouts and delayed writes are in `references/result-acceptance.md`, and independent critique patterns in `references/objectivity-patterns.md`).

## Completion

Report the execution path and model, delegated objective, sandbox and write scope, worker terminal state, artifacts and the main agent's read-back evidence, application state, and remaining risks.
