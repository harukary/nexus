# Continuation State And Completion/Blocked Audits

## Event normalization and stale payloads
- When `goal started/resumed`, `task finished`, `Cron contract`, and old notifications are mixed in one conversation, fix a single current goal ID from the latest user instruction and `nexus goal get --goal-id`, and do not use old task results or invalidated Cron contracts as evidence or continuation conditions of the current goal.
- When cohorts, artifacts, or remaining tasks in a continuation message disagree with the canonical ledger in the repository or runtime state, the canonical ledger wins.

## Auditing explicit prerequisites, queue replenishment, and evaluation lifecycle
- **Named prerequisites**: when the objective states things like "at least N successful workers" or "a specific batch passes", do not treat an unmet prerequisite as met just because `remaining_unfinished_goal_tasks: 0` or a later task succeeded.
- **Queue replenishment**: for objectives of the form "consume tasks → replenish → until exhausted", an open queue of zero is a trigger to replenish, not completion; set `complete` only after a replenishment run yields zero new tasks.
- **Evaluation lifecycle**: meaningless reruns of the same cohort are not progress; if the next cohort cannot be built without external data or a user decision, set `blocked` without lowering thresholds.
- **Resuming a blocked goal**: reread `agent-get` and the latest state; if a blocker waiting on time or external action is unresolved, stay `blocked` rather than moving to `complete` or repeating the same attempt from the resume text alone.
