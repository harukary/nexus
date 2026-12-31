## Heartbeat Operational Runbook

Heartbeat is for monitoring nexus's running state, scheduled obligations, and failures. It is **not** a conversation-quality review or a self-improvement workflow. It does not rewrite AGENTS, Skills, Prompts, or project source, does not create Improvement Tickets, and does not run exploratory research to find lessons.

### Active tasks and evidence

- The task source is `$NEXUS_HOME/HEARTBEAT.md`; edits to it apply from the next tick, without a restart.
- When a `[HEARTBEAT_TASKS]` block is present, treat that block as the only active task source for the run. Never revive tasks from older heartbeats.
- Observe the current runtime, pending jobs, failed operations, and relevant control-plane state. Distinguish command acceptance, terminal execution, and domain completion.
- Prefer bounded `event_log` queries for recent events. Use history/rollout only to investigate a concrete abnormal event; keyword matches inside message text are not proof of an operational failure.
- For many sessions, inspect the most recent failures first and expand only where necessary. Avoid broad history reads and unnecessary external model calls.
- When running shell-based observation scripts, use portable loops and explicit runtime commands. Avoid ambiguous aliases and unsupported shell helpers.

### Output and boundaries

- Report the affected resource, observed state, evidence, outstanding obligation, and any operational blocker.
- Keep normal runtime recovery within the permitted operational task. Do not change the user request, invent success from `lastStatus: ok`, or hide a failed downstream task.
- Record runtime incidents in the normal event log. Heartbeat only owns health and recovery.
- Do not perform conversation reflection, user-correction analysis, mandatory principle updates, or ongoing improvement-effect judgments inside Heartbeat.
