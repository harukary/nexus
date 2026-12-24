# Task Run Lifecycle

## Purpose

`nexus task run` is the hand-off boundary for long work. Start and completion are stored in SQLite without the main agent watching, and on completion the backend agent can decide what to do next.

## CLI contract

```bash
nexus task run [--cwd <path>] [--no-goal] [--goal-role <role>] -- <command...>
nexus task status <task-id>
nexus task logs <task-id> [--tail <lines>]
```

- `task run` resolves `conversationId` from the current Codex or OpenCode thread.
- Automatic attachment to an active Nexus goal, the waiting transition, and the continuation after completion are defined in [Nexus Goal Design](./nexus-goal-design.md).
- `--no-goal` explicitly does not attach the task to the current goal.
- `--goal-role` stores role metadata on the attachment.
- `--current-thread` was removed because it is the default.
- `--conversation-id` and `--session-key` were removed.
- Passing a removed option fails before the task is submitted.
- If the current thread cannot be resolved, the command fails before the task is submitted.
- `status` and `logs` are read-only.

## Execution and continuation contract

`src/runtime/task-launcher.ts` and `src/runtime/task-reconciler.ts` own task launch, reconciliation with persisted results, and completion notification. Continuation decisions for goal-bound tasks live in `src/goals/continuation.ts`; notifications and continuation input are delegated to `ConversationService.sendRuntimeInput()`. HTTP routes are only the acceptance and response boundary and have no separate execution path.

- The runner records start and end on the task row; clients and the CLI read the current state and logs.
- No agent turn is created at start.
- On completion, continuation input is sent to the target native conversation. Goal-bound tasks follow the goal's continuation contract, and continuation is held while the goal is paused.
- A finished task is not the same as a finished request.

## Idempotency

- A task row has `notified_started_at` and `notified_finished_at`.
- A temporary token is stored while a notification is being sent and becomes the timestamp after a successful send.
- After a transient send failure the token is released so the next reconcile can retry. While a Thread is waiting for recovery, unaccepted completion notifications of tasks that send continuation input directly (including Subagents that belong to no goal) are excluded from periodic processing, and an individual reconcile holds them without claiming or sending. Finalizing accepted receipts, recording terminal state for goal-bound tasks, Automations, and terminating Subagents of an old parent continue. Held notifications become eligible again once recovery is resolved.
- `task.start_notify_failed` and `task.finish_notify_failed` remain in the event log.
- If a completion notification was already accepted, the existing send receipt is finalized. An unknown acceptance is never resent. When a Thread's execution is explicitly ended, unconfirmed completion notifications are recorded with `finish_notification_abandoned_at` and a reason. Abandoning is different from a successful send and from stopping the task. Unknown completion notifications of past runs are abandoned with the same meaning during migration.

## Main agent behavior

- `nexus task run` is a hand-off boundary.
- After acceptance, do not keep `sleep` and polling going in the same turn.
- Check `status` or `logs` explicitly only when the result is required in the same turn.
- For long work, wait for the completion notification and handle it in a later turn if needed.

## Failure conditions

- The command is empty.
- The current thread or `conversationId` cannot be resolved.
- The runtime database is not found.
- The gateway auth token cannot be resolved.
- A notification that fails to send to the backend remains in the event log and returns to the incomplete state. Direct continuation input that is waiting for recovery is not retried until recovery or an explicit end of execution.
