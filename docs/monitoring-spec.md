# Native runtime monitoring

## Purpose

Keep backend-specific diagnostic records for investigating execution results and failures of Threads, and as input to [usage analytics](design/usage-analytics.md). They are kept separate from the source of truth for persistent history and execution state. A completed model answer, a finished task, and an achieved business objective are not the same thing.

## Data owners

- `codex_backend_events`, `claude_backend_events`, `opencode_backend_events`, `antigravity_backend_events`: backend-specific diagnostic events.
- `monitoring_turn_dimensions`: associates the backend, model, provider, and reasoning effort with a turn.
- `conversation_send_requests`: maps accepted input to the native session and turn.
- `conversation_backend_sessions`: relates Nexus Threads to backend sessions.
- `event_log`: operational records such as runtime failures, authentication, approvals, and settings.
- `conversations`, `conversation_messages`, `conversation_turns`, `conversation_question_progress`: persistent conversation state read by clients.

`src/server/backend-monitoring-recorder.ts` records backend events and `src/storage/monitoring-repository.ts` stores and reads them. Retention periods and row limits apply to diagnostic logs, not to conversation history.

## Investigation

Read token, cache and Skill usage from `/api/monitoring/analytics/*`. Read host logs with `nexusctl logs`. For a detailed investigation, fix the target Thread ID, native session ID, and turn ID and compare diagnostic logs with persisted history.

Native usage has different scopes such as turn, message, and thread cumulative. Do not add values across scopes. A turn without an observed terminal event is not considered successful; if diagnostic events are missing, also check the persisted Thread state.

Related tests: `tests/unit/storage-migrations.test.ts`, `tests/unit/storage-retention.test.ts`, `tests/unit/usage-analytics-repository.test.ts`.
