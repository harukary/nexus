# Codex Exec Reference

Use this reference after `subagents` has selected the direct `codex exec`
execution path.

## Role

`codex exec` is not the routing layer. `subagents` decides whether to use
`nexus task run`, `nexus subagent run`, or direct `codex exec`.
This reference only covers prompt templates, JSON contracts, preflight, and
timeouts for direct `codex exec` jobs.

## Principles

1. Limit each job to one purpose.
2. Decide the output contract first; prefer JSON schema when practical.
3. Use `read-only` for investigation and `workspace-write` only when edits are required.
4. Keep model selection in `subagents`; do not hard-code a permanent default here.
5. Split exploration from convergence. The main agent or user makes the final judgment.
6. Set the parent timeout to at least 1800 seconds.

## Context Preflight

Jobs that depend on GUI sessions, macOS Keychain, browser profiles, simulators,
local daemons, or account state must run a minimal preflight in the same
execution context. Include non-secret evidence such as account handle, device
ID, reachable URL, or artifact path in the output contract.

If the same execution context cannot reach the credential store, do credential
setup in the foreground helper and pass only ready-state artifacts to
`codex exec`. Do not log secret values, Keychain output, browser cookies, or
tokens.

## Command Shapes

Read-only:

```bash
codex exec -s read-only --skip-git-repo-check \
  -C /ABS/PATH/TO/REPO \
  - < prompt.txt
```

JSON contract:

```bash
codex exec -s read-only --skip-git-repo-check \
  --output-schema schema.json \
  -o result.json \
  -C /ABS/PATH/TO/REPO \
  - < prompt.txt
```

Editing:

```bash
codex exec -s workspace-write \
  -C /ABS/PATH/TO/REPO \
  - < prompt.txt
```

Detached/lifecycle-tracked via `nexus task run`:

```bash
nexus task run --cwd /ABS/PATH/TO/REPO -- \
  sh -lc 'codex exec -C /ABS/PATH/TO/REPO -s workspace-write --skip-git-repo-check - < /ABS/PATH/TO/prompt.txt'
```

Keep stdin redirection inside the shell wrapper. Do not rely on the outer
`nexus task run -- codex ... -` argv to receive the prompt file; otherwise
the worker can start with empty stdin or block/fail before reading the prompt.

For parallel direct jobs, use `../../scripts/parallel-exec.sh`.
The helper requires Python 3 and rejects collisions among all log files,
explicit output files, and the summary before starting any worker. Relative
output paths are relative to the helper's invocation directory, not each job's
`-C` directory. Use distinct destinations, including after name sanitization
and symlink resolution.

## Failure Triage

1. Output does not converge: shorten the prompt and split the purpose.
2. JSON is invalid: use `--output-schema`.
3. Scope is too broad: specify subsystem, time range, file set, or allowed commands.
4. Runtime is long: switch to `nexus task run` and read back logs/artifacts later.
