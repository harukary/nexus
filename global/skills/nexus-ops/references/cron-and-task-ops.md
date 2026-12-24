# Automation And Task Ops

## Task execution

- `nexus task run -- <command...>` resolves the exact current Thread through the authenticated local gateway, not from cwd. The command runs in the caller's working directory unless `--cwd` is supplied. Do not use the removed Thread identity flags.
- Save the UUID printed to stderr before submission; it is also the Task ID. If delivery is unconfirmed, inspect `nexus task status ID` and reuse the same request ID and exact input only while the receipt is retained. Do not generate another request ID for the same operation.
- Use `nexus task list --status running`, `task status ID`, `task logs ID` and `task cancel ID` as needed. Accept the task and end the turn; use the completion notification for follow-up. `task wait ID --timeout N` is only for an explicitly required blocking result. A timeout does not cancel execution.
- For a command that reads stdin, do not rely on an outer redirect; use `sh -lc '<cmd> < /abs/prompt'` or a wrapper script (on `No prompt provided via stdin`, fix only the hand-off form and resubmit).
- When the user pastes a `task completed` / `task failed` notification, do not poll further; treat it as a terminal checkpoint and check log, artifacts, and external state read-only once.
- If there are hard gates such as app version, account, env, or credentials before delegating, the main agent runs a cheap read-only preflight; if unmet, do not start the worker and record why.

## Automation

Use `nexusctl automation` for Schedule and Event triggers. Event definitions use `trigger.kind: "event"`; native lifecycle Hooks belong to Context, not Automation. `features.cron` controls automatic triggering, not definition management or manual run/test.

### Conditional monitoring, creation, and testing

1. Resolve the current conversation ID with `nexus thread current`. The `target` of an agent action can be `{kind:"conversation",conversationId}`, `{kind:"dedicated"}`, or `{kind:"new_each_run"}` (no new Thread is created when a probe does not match).
2. Define conditional monitoring as a schedule trigger plus filter.probe (cwd, timeout, an idempotent script, a persistent checkpoint preventing duplicate firing) plus filter.condition (command_success / command_exit_code / stdout_contains / stdout_regex / always).
3. Validate the definition JSON with `nexusctl automation preview --json-file definition.json` and first `automation create --json-file definition.json` with enabled:false. Check the revision with `automation get ID`, test the registered probe with `automation test ID --expected-revision REV`, then `automation enable ID --expected-revision REV`. test runs the real command for at most 60 seconds and does not dispatch to an agent.

### Updating, stopping, and syncing templates

- Stop with `automation disable ID --expected-revision REV` by default. Use `automation delete ID --expected-revision REV` only when deletion is explicit.
- Get only the writable definition with `automation get ID --definition-only`, change it, and `automation update ID --json-file definition.json --expected-revision REV`. Get the revision with a normal get.
- To permanently change definitions that come from **`global/prompts/**` or `user/prompts/**`**, or that have a hard gate in a repo-local Skill or document, update both the source template or Skill and the runtime prompt, and read back with `automation list` and each `automation get ID` (editing only `generated/cron/*.json` does not count as applied).

### Checking state and run history

- `running:false` means not running now, not that it never ran. lastDispatchStatus is the dispatch result, not domain completion.
- `automation run ID --expected-revision REV` returns only acceptance. The UUID on stderr is the Run ID. When acceptance is unknown, check `automation run-detail RUN_ID`, and resend the same request with the same UUID and revision.
- History: `automation runs [--job-id ID] [--before-seq N] [--limit N]` and `automation run-detail RUN_ID`. Only when more dispatcher detail is needed, read event_log (cron.run_started|finished|skipped) from the sqlitePath of `nexusctl paths`.
- When a new [CRON RUN CONTRACT] arrives, do not repeat the previous run's summary; observe the current state from the named startup gate and execute. A justified stop is recorded as intentionally disabled, distinct from unregistered drift.
