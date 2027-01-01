# Task Result Integration

## Reading completion notifications and resolving `--out` paths
- Do not roll the contract back to an old `goal_objective` or a start-time memo inside a completion notification; use the latest user instruction, `agent-get`, and the canonical ledger. `remaining_unfinished_goal_tasks: 0` means zero runtime tasks attached to the goal, not a finished project backlog.
- `--out` / `--out-dir` in a notification can be off because of a `cd` inside the command or workspace-relative resolution; use only paths confirmed to exist as evidence.
- Even with a `failed` notification, if logs are empty or contradict the output location, check read-only whether the process still exists and the manifest; if running, wait for it and then separate notification failure, domain failure, and success.

## Accepting code-change and evaluation batch tasks
Even when a worker or task committed, pushed, updated a ledger, or aggregated an evaluation, the main agent reads back the following before the next step (see also the acceptance contract of the `subagents` Skill):
1. Check claimed commits, push state, out-of-scope differences, and stray generated files with `git status`, `git log -1`, and `git show --stat --name-status` (if the contract records the commit SHA in a ledger, check it matches the real SHA after commit).
2. For evaluation batches, check that dataset, model, denominator, and missing or failed counts match the objective's conditions; do not splice partial samples or runs under other conditions into evidence of overall achievement. On inconsistencies, separate usable results from remaining work and move to the next small checkpoint.
