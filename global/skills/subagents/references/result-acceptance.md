# Worker Result Acceptance

## Contract drift

When the goal or user contract specifies the worker entrypoint, model, sandbox, or threading, check the metadata against the actual command.

The following are not contract evidence even with exit code 0.

- a direct worker used instead of the required `nexus subagent run`
- silent fallback from the requested model
- wrong sandbox or writable scope
- threaded / no-thread boundary mismatch
- edits outside the source of truth

Keep reusable output separately as reference material, and rerun through the required path or explicitly update the contract.

## UI and mobile review

Do not accept on worker opinion alone. Artifacts required:

- target device/window/page
- reproduction steps
- screenshot path
- DOM/element/state read-back
- before/after evidence

A report that only says it was touched or looked at, with no artifact, is unverified.

## Failure and timeout

Even on worker failure, timeout, or manual stop, check:

- output path and partial artifact
- child process / delayed write
- wrapper status versus domain result
- rejected or scope-exceeding side effects
- cleanup/isolated state

Do not equate a runner failure such as `task_runner_process_missing` with a domain artifact failure.

## Domain done before worker terminal

When an external side effect or an artifact done-condition is satisfied first, do not run the same mutation again.

1. read back domain state independently through a status URL, API, DOM, artifact manifest, and so on
2. record `domain complete` and `worker terminal pending` separately
3. if only final verification is stuck, the main agent performs an equivalent read-only check
4. take a late terminal notification as a checkpoint and do not start a duplicate job

## Project-bound artifacts

File existence alone is not completion.

- expected count / format / dimensions
- hash/byte equality when applicable
- visual or DOM acceptance
- `git status` / `git check-ignore`
- tracked/untracked/ignored
- commit/deploy inclusion

If an artifact is correct but not part of delivery, report it as a blocker.
