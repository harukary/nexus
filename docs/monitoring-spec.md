# Native runtime monitoring

## Purpose

Investigate execution results, response times, observable tool and token usage, and failures of Threads for each Nexus backend. Metrics are derived from diagnostic data and are kept separate from the source of truth for persistent history and execution state. A completed model answer, a finished task, and an achieved business objective are not the same thing.

## Data owners

- `codex_backend_events`, `claude_backend_events`, `opencode_backend_events`, `antigravity_backend_events`: backend-specific diagnostic events.
- `monitoring_turn_dimensions`: associates the backend, model, provider, and reasoning effort with a turn.
- `conversation_send_requests`: maps accepted input to the native session and turn.
- `conversation_backend_sessions`: relates Nexus Threads to backend sessions.
- `event_log`: operational records such as runtime failures, authentication, approvals, and settings.
- `conversations`, `conversation_messages`, `conversation_turns`, `conversation_question_progress`: persistent conversation state read by clients.

`src/server/backend-monitoring-recorder.ts` records backend events and `src/storage/monitoring-repository.ts` aggregates them. Aggregation filters by backend and time range and does not fetch the bodies of large streaming deltas. Retention periods and row limits apply to diagnostic logs, not to conversation history.

## Turn status and metrics

Events of the same backend session and turn are matched, and the status is derived from the terminal event.

| turnStatus | Observed condition |
| --- | --- |
| failed | backend failure |
| abandoned | backend interruption |
| succeeded | backend completion |
| waiting_input | an unresolved input request exists |
| running | started, with no terminal or input request observed |

A turn without an observed terminal event is not considered successful. If diagnostic events are missing, also check the persisted Thread state.

- `turnLatencyMs`: from the reservation time of the first accepted input to the backend terminal event. For history without a reservation record, the observed input or start time is used.
- `backendProcessingTimeMs`: from backend start to the terminal event.
- `successRate`: the share of succeeded among terminal turns (succeeded, failed, abandoned); 0 when there are none.
- `toolCalls`: observable tool calls for Codex and Antigravity.
- `tokenInput`, `tokenOutput`, `tokenTotal`: observed native usage. Unsupported metrics return null with a reason.

P50 and P95 are derived from observed turn values; missing values are not counted as zero. Native usage has different scopes such as turn, message, and thread cumulative. Do not add values across scopes.

## HTTP API

All endpoints require authentication. The common query parameters `workspaceId`, `backend`, `from`, and `to` are optional. Backends use the implemented IDs for Codex, Claude, Antigravity, and OpenCode.

| GET path | Content |
| --- | --- |
| `/api/monitoring/overview` | turn count, success rate, latency P50/P95, incidents, summary per backend |
| `/api/monitoring/turns` | Thread/session/turn, model, effort, status, latency, tool and token metrics |
| `/api/monitoring/backends` | turn count, success rate, latency, tool, and token totals per backend |
| `/api/monitoring/models` | totals per workspace, backend, model, provider, and effort |
| `/api/monitoring/incidents` | counts for the last hour and 24 hours and the latest time per canonical incident |
| `/api/monitoring/usage` | observed native usage records with scope and trigger purpose |

`turns`, `backends`, and `models` accept an additional `model` filter. `turns` supports `status`, `limit` (1–200, default 50), and `cursor`, and returns `nextCursor` for the next page. `usage` requires a backend, reads diagnostic events with optional `workspaceId`, `threadId`, and `limit` (1–1000, default 200), and returns the latest observation per scope. `scanLimit` and `possiblyTruncated` describe the observed range.

Incidents are aggregated from recorded events such as backend failure or exit, loss of approval context, rejected input, and failed drain on restart.

## Operation and verification

Read the overview, per-backend and per-model totals, turn lists, and incidents from the authenticated `/api/monitoring/*` endpoints. Read host logs with `nexusctl logs`. For a detailed investigation, fix the target Thread ID, native session ID, and turn ID and compare diagnostic logs with persisted history.

- Detection of native completion, failure, and interruption, and of waiting for input.
- Latency calculation when an input reservation waits for native readiness.
- Query separation by backend and time range, and exclusion of streaming deltas from aggregation.
- Persistent history remains after diagnostic logs expire.
- Filtering, pagination, and missing-value contracts of the authenticated API.

Related tests: `tests/unit/monitoring-turn-lifecycle.test.ts`, `tests/unit/monitoring-query-scope.test.ts`, `tests/integration/routes/cron-monitoring-routes.test.ts`, `tests/unit/storage-retention.test.ts`.
