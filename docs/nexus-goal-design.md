# Nexus Goal Design

Last updated: 2026-06-23
Status: Current

## Purpose

A Nexus goal keeps the orchestration state of long-running work on a native Thread inside Nexus.

The Codex native goal is tightly bound to automatic continuation inside a Codex thread. Nexus moves work forward across `nexus task run`, `nexus subagent run`, Codex, and OpenCode, so the source of truth for a goal is the Nexus runtime database, not the Codex native goal.

## Constraints learned from the Codex native goal

The `active` state of a Codex native goal is not a display status but permission to start turns automatically.

- When `thread/goal/set` makes the status `active`, Codex calls `continue_if_idle()`.
- `continue_if_idle()` calls `try_start_turn_if_idle()` only for an `active` goal and starts an automatic continuation turn. It starts no turn while busy, with a pending user turn, or in plan mode.
- `paused`, `blocked`, `usageLimited`, and `complete` clear active goal accounting and cause no automatic continuation.
- After resume, `restore_after_resume()` restores only an `active` goal as idle active.
- The model-visible `create_goal` is used only on explicit request. `update_goal` allows only `complete` and `blocked` in principle.

Nexus goals inherit these semantics.

- `active`: the Nexus runtime may send an explicit continuation message to the backend conversation.
- `waiting`: only a task completion notification triggers continuation. There is no idle continuation.
- `paused`: a person stopped it. Task completion sends no goal continuation input to the main agent.
- Continuation passes through a goal-specific idle gate. While the main agent is running, the active turn is not steered; the request stays pending and the runtime retries on a later poll.
- While a native approval is unsettled, new continuation is held. A denial or expiry settled in the latest goal-owned turn blocks automatic continuation. Finalizing an accepted receipt is distinct from a new send.
- Completion of the current authoritative turn on Codex, OpenCode, or Claude reserves one idle continuation in the same transaction. Old turns, duplicate completions, and assistant text are never grounds for a reservation. The existing Antigravity continuation trigger is unchanged.
- Except for confirmed direct execution, accepted automatic idle continuations are limited to three. The count is stored in SQLite and incremented together with the acceptance receipt. It is reset only by an explicit resume or by the first terminal checkpoint of a task attached to the current goal. Unaccepted retries, duplicate notifications, approvals, and process restarts do not reset it. The limit does not apply to direct execution, which every backend can confirm under the conditions in `docs/task-execution.md`.
- Thread recovery checks and stable send receipts are shared with ordinary tasks. Unaccepted goal continuation requests and attached task results that are waiting for recovery are excluded from periodic processing candidates, and individual processing also holds claims, quota and idle queries, and new sends. Accepted receipts can be finalized while waiting for recovery. If recovery is discovered during a quota query, the goal does not transition to usage_limited by mistake. When the last attached task becomes terminal, the goal returns to active even while waiting for recovery and remains a continuation target once recovery is resolved.
- A goal continuation request picked up by periodic processing can be replaced by a newer request for the same goal. A claim succeeds atomically only when the request ID at pickup equals the current one. An old accepted receipt does not settle a new request, and if the request is replaced after the claim, the old token can neither settle nor release it.

## Non-goals

- Do not make the Codex native goal the source of truth.
- Do not mirror to the Codex native goal.
- Do not enable the `experimentalApi` goal capability of the Codex app-server.
- Do not add required options such as `nexus task run --goal current --resume-main`.
- Do not assume the main agent keeps polling to watch for task completion.

## Scope

The scope of a Nexus goal is `workspace_id + conversation_id`.

- `conversation_id` is the opaque Nexus conversation ID (including system conversations).
- There is at most one unfinished goal per conversation.
- `complete` and `cancelled` goals can remain as history.

## Goal status

Stored statuses:

- `active`: the goal is in progress with no task to wait for. Explicit continuation by the runtime is allowed.
- `waiting`: the goal is in progress but has unfinished tasks. Automatic idle continuation is suppressed and only task completion notifications wake the main agent.
- `paused`: the user explicitly stopped it. Task completion sends no goal continuation input to the main agent.
- `blocked`: the agent declared that it is waiting for external input or state, or the runtime stopped because of an approval denial or expiry in the latest goal-owned turn (`native_approval_denied`) or the automatic continuation limit (`restricted_goal_idle_limit_reached`). An approval that is being forwarded or has an unknown result is held, not treated as a denial.
- `complete`: achieved.
- `cancelled`: discarded by the user or runtime.
- `usage_limited`: continuation stopped because the remaining Codex or Antigravity quota is at or below the threshold, the stored reset time was reached, or the quota could not be read.

A Codex goal reads the primary and secondary windows again with `account/rateLimits/read` before every continuation. The threshold is 10% by default and changed with `--min-usage-remaining-percent`. If either remaining value (`100 - usedPercent`) is at or below the threshold, the goal becomes `usage_limited`. The first successful read stores the quota bucket and the earliest reset time; after that time the goal stops even if the remaining quota has recovered. It also stops on an unreadable or invalid window. A running turn is not interrupted. An explicit resume clears the stored boundary and evaluates the new quota period. Antigravity checks per-model limits with the official CLI's `/usage` JSON and applies the same threshold and deadline to valid limits only. A missing reset time for an unused limit is allowed. Setting a threshold for backends other than Codex and Antigravity is an explicit error.

`waiting` is stored as a first-class status, not derived for display, because `active` permits automatic kicks and they must stop while a task is running.

## Status transitions

Basic transitions:

```text
active -> waiting    a task was attached to an active goal
waiting -> active    no unfinished attached tasks remain
active -> paused     /goal-pause
waiting -> paused    /goal-pause
paused -> active     nexusctl goal resume with no unfinished tasks
paused -> waiting    nexusctl goal resume with one or more unfinished tasks
active/waiting -> usage_limited  quota at or below the threshold, or unreadable
usage_limited -> active|waiting  nexusctl goal resume (quota is re-evaluated first)
active -> blocked    the agent declares blocked, or the runtime confirms an approval denial/expiry or the continuation limit
blocked -> active|waiting  explicit resume. It resets the continuation budget but does not permit re-running the denied operation.
waiting -> blocked   the agent declares blocked
paused -> blocked    the agent declares blocked
active/waiting/paused/blocked/usage_limited -> complete
active/waiting/paused/blocked/usage_limited -> cancelled
```

`waiting -> active` happens when the last attached task becomes terminal. The last completion notification returns the goal to `active` and then delivers it to the main conversation.

## Task attachment

`nexus task run` resolves `conversationId` from the current thread and creates the task with `POST /api/tasks/agent`. The host management endpoint `POST /api/tasks` is not a fallback when permission is missing. Goal attachment is performed automatically by the task create API.

Automatic attachment requires all of:

- the task's `conversationId` has an unfinished Nexus goal;
- the goal status is `active` or `waiting`;
- the task create payload does not contain `noGoal: true`.

On attachment:

- Store `goal_id`, `goal_generation`, and `task_id` in `goal_task_attachments`.
- When the first task is attached to an `active` goal, change it to `waiting`. In the same transaction, invalidate the unaccepted automatic idle request and its claim, preventing a double start from an old request in a quota query and the task completion notification. Accepted records and explicit requests are kept.
- If the goal is already `waiting`, leave it.
- If the goal is `paused`, `blocked`, `usage_limited`, `complete`, or `cancelled`, do not attach automatically.

`nexus subagent run` uses the same processing as `nexus task run`, so it shares this rule.

## Multiple tasks

Parallel tasks can be attached to one goal.

`each_terminal` is the default and, initially, the only resume policy.

- Each time a task becomes terminal, its result is delivered to the main conversation.
- While other tasks are running or queued, the goal stays `waiting`.
- If the terminal task was the last unfinished one, the goal returns to `active` before delivery.
- If the main agent is already running, the completion continuation is left pending, not marked sent. The runtime retries after the backend conversation becomes idle.

`goal_generation` is compared so that old tasks cannot wake a new goal. If the goal is replaced or cancelled after attachment, completion of the old attachment sends no continuation input.

## Task completion input

On the finished notification, `nexus task` delivers goal continuation input to the target backend conversation. Goal continuation is separate from the normal inbound message and steer paths and starts a new turn only when the backend conversation is confirmed idle.

An API to inject ResponseItems identical to Codex native `try_start_turn_if_idle()` is not exposed by the Nexus app-server facade, so Nexus goals use model-visible continuation text. The start condition is idle-only, as with the native goal, and a busy active turn is not steered.

The finished message of a goal-attached task is goal-aware input rather than an ordinary background notification.

Example:

```text
[nexus goal task finished]
Goal: <objective>
Goal status before this notification: waiting
Task: <task-id>
Role: <role or empty>
Status: succeeded
Exit code: 0
Cwd: <cwd>
Command: <command display>
Logs: <log path>

Use this task result to continue the goal. If the goal is now done, mark the nexus goal complete.
```

A failed task is delivered the same way. The agent decides between retry, another task, blocked, and complete.

## Paused behavior

`paused` differs from `waiting`.

- `waiting`: task completion automatically sends goal continuation input to the main agent.
- `paused`: task completion is persisted and nothing is sent to the main agent.

When a task completes while paused:

- `goal_task_attachments.resume_sent_at` is not updated.
- How `nexusctl goal resume` handles unsent terminal attachments is explicitly specified.

`nexusctl goal resume` sends unsent terminal attachments one at a time, oldest first. With unfinished tasks remaining the goal returns to `waiting`, otherwise to `active`. If the backend conversation is busy, the item stays pending.

## Agent tool policy

Agents can use Nexus goals too, under the same constraints as Codex native goals.

Allowed:

- `get_nexus_goal`: always.
- `create_nexus_goal`: only when the user or a system/developer instruction asks explicitly.
- `update_nexus_goal`: `complete` and `blocked` only. `blocked` only when the same blocking condition has persisted for at least three consecutive goal turns and the agent cannot make meaningful progress.

Forbidden:

- Inferring and creating a goal from an ordinary task.
- Setting `paused`.
- Setting `waiting` directly through task attachment.
- Returning to `active` directly.
- Setting `cancelled`.

Runtime and user responsibilities:

- `waiting`: managed by the task attachment and completion runtime.
- `paused`: managed by user actions such as `/goal-pause`.
- Return to `active`: managed by the task runtime or `nexusctl goal resume`.
- `cancelled`: managed by user actions or runtime cleanup.

## Data model

Tables:

```sql
CREATE TABLE nexus_goals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'active',
    'waiting',
    'paused',
    'blocked',
    'usage_limited',
    'complete',
    'cancelled'
  )),
  created_by TEXT NOT NULL CHECK(created_by IN ('user', 'agent', 'system')),
  min_usage_remaining_percent INTEGER,
  usage_reset_at INTEGER,
  usage_limit_id TEXT,
  blocked_reason TEXT,
  idle_continuation_count INTEGER NOT NULL DEFAULT 0 CHECK(idle_continuation_count >= 0),
  continuation_request_id TEXT,
  continuation_claimed_at TEXT,
  continuation_requested_at TEXT,
  continuation_reason TEXT,
  continuation_sent_at TEXT,
  continuation_last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT,
  cancelled_at TEXT
);

CREATE UNIQUE INDEX idx_nexus_goals_unfinished
  ON nexus_goals(workspace_id, conversation_id)
  WHERE status IN ('active', 'waiting', 'paused', 'blocked', 'usage_limited');

CREATE TABLE nexus_goal_task_attachments (
  goal_id TEXT NOT NULL,
  goal_generation INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  role TEXT,
  attached_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_at TEXT,
  resume_sent_at TEXT,
  detached_at TEXT,
  detach_reason TEXT,
  PRIMARY KEY(goal_id, task_id)
);

CREATE INDEX idx_nexus_goal_task_attachments_task
  ON nexus_goal_task_attachments(task_id);
```

`generation` prevents an old task completion from waking a new goal after a replace or cancel.

`continuation_*` holds the pending and idempotency state of `nexusctl goal start` and `nexusctl goal resume` continuations that are not tied to a task. Task completion continuation uses `resume_sent_at` of each attachment.

## API and CLI surface

CLI:

```bash
nexusctl goal show
nexusctl goal start --objective <text>
nexusctl goal pause
nexusctl goal resume
nexusctl goal complete
nexusctl goal block --reason <text>
nexusctl goal cancel
nexusctl goal tasks
nexus goal get
nexus goal create --objective <text>
nexus goal update --status <complete|blocked> [--reason <text>]
```

`agent-*` commands use `/api/goals/agent`, not `/api/goals/current`.

- `agent-create` stores `created_by = 'agent'` and fails if an unfinished goal exists.
- `nexus goal update` accepts only `complete` or `blocked`.
- `nexus goal update --status blocked` requires `--reason`.
- `pause` / `resume` / `cancel` stay user/runtime operations.

`nexus task run` gains only override options.

```bash
nexus task run [--cwd <path>] [--no-goal] [--goal-role <role>] -- <command...>
```

`--goal current` and `--resume-main` are not needed. The runtime decides attachment and resume from the conversation context.

## Idempotency

- Task start and finish notifications use the existing `notified_started_at` and `notified_finished_at`.
- Goal continuation input uses `resume_sent_at` of each attachment.
- The persistent completion state of a task and the backend goal continuation input are separate facts.
- If the backend conversation is busy or the send fails, `resume_sent_at` is not updated. Task-less continuations of `nexusctl goal start` and `nexusctl goal resume` do not update `nexus_goals.continuation_sent_at`.
- No continuation input is sent when the goal is `blocked`, `complete`, or `cancelled`, or when `goal_generation` differs.
- `src/goals/continuation.ts` manages eligibility, reservation, and retry, and passes `requireStart: true` to `ConversationService.sendRuntimeInput()`. Steering an active turn is only for normal messages and is forbidden for automatic goal continuation.

## Settled implementation points

- `nexusctl goal resume` sends only one task completed while paused, oldest first.
- A task completed while `blocked` sends no automatic continuation.
- Goal-aware task finished input is separate from the task's display state.
