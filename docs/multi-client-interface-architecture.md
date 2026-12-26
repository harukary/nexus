# Multi-client architecture

## Purpose and principles

The Nexus Desktop, iOS/Android clients, and CLI refer to the same logical conversations, stored messages, execution state, pending interactions, and AI settings. Clients share data and operation contracts, not screen components.

The requirements are:

- A new conversation can be created, sent to a backend, and its result persisted.
- When several screens open the same conversation, sending, answering questions, changing settings, and ending execution stay consistent.
- Recreating a backend session or switching backends does not lose stored history.
- Completion of backend execution, saving to the conversation, and retrieval by a client are separate facts.
- Permission to change a conversation is decided from a trusted principal, never granted by the shape of a conversation ID or a client's claim alone.

## Responsibilities and layout

| Implementation | Responsibility |
|---|---|
| `src/conversations/service.ts` | logical conversation creation, send reservation for user and runtime input, idempotency, per-conversation serialization of send, stop, and execution end |
| `src/conversations/backend-policy.ts` | backend selection, effective AI settings, settings validation, execution metadata |
| `src/conversations/interactions.ts` | approval and question matching, persisted forwarding reservation, settled and uncertain states |
| `src/conversations/native-idle.ts` | native state checks needed for queue, maintenance, and session recovery |
| `src/conversations/events.ts` | backend event interpretation, turn state, common answer persistence, reprojection |
| `src/storage/conversation-repository.ts` | SQLite conversations, sends, messages, turns, settings, operation progress, events |
| `src/server/http/routes/conversation-routes.ts` | authenticated HTTP boundary, DTOs, input validation, REST/SSE |
| `src/server/http/app.ts` | HTTP server, common authentication and error boundary, domain assembly, route registration, lifecycle |
| `src/server/index.ts` | connects backend events to common projection and runtime to the send entry point; startup recovery |
| `src/stream/` | backend output interpretation and file and media reference extraction |
| `apps/desktop/` | Desktop client using the common API |

No common agent loop is added. Execution, steer, stop, and compaction of Codex, OpenCode, and Claude are left to the existing backend ports.

Common answers are persisted directly from backend events, and clients retrieve them over REST/SSE.

Send confirmation, turn, session binding, and input message are saved together in the existing SQLite transaction. Refetching a settled receipt does not change the current session binding. Fork and history inheritance keep the existing transaction boundaries.

## Conversations, sessions, and working locations

### Identifiers

- `workspaceId`: the workspace decided by the server. The current common HTTP API is limited to the default workspace operated by the authenticated administrator.
- `conversationId`: the logical conversation ID shared by clients. New conversations use `conv_<uuid>`.
- `backendKind` and `backendSessionId`: the execution context on the backend side. It can be safely reconnected or switched and is distinct from the conversation ID.
- `turnId`: the backend execution ID. A conversation can have several turns, and a turn several additional inputs.
- `messageId`: the persistent message ID derived from `conversation_messages.id`.
- `executionClosedAt`: the irreversible time execution authority ended, independent of the visual Archive. Old execution context numbers are internal data that keep history boundaries and native ownership and are not part of the public API.
- `seq`: a monotonically increasing cursor of stored conversation events.

Conversation IDs are opaque; the common service never infers permission from their format.

### Projects and execution ownership

A new conversation names an allowed `projectId` or uses the server's default project. `projects`, `project_roots`, and `conversation_project_bindings` are used; there is no API for a client to change a conversation's working location to an arbitrary absolute path.

Projects are registered, edited, and removed with `POST /api/projects`, `PATCH /api/projects/:id`, and `DELETE /api/projects/:id`. `PATCH` also takes `pinned`, which keeps a Project in the clients' filtered list while it has no Threads.

- Paired devices can only name existing folders under `security.deviceProjectRoots` in `config.jsonc` (default `["~/workspace"]`), checked against the real path after resolving symlinks. An empty array forbids paths from devices. The limit does not apply to the local administrator. The list can also be changed from a device in host management (`PUT /api/system/host/project-roots`) without a restart. Because a device can widen its own reach, pair only devices you trust.
- The name can be changed at any time. The path can be changed only while the project has no conversations.
- Removal deletes only the registration, additional roots, and conversation bindings; folders and conversations remain. A conversation that lost its binding may use the default working folder from its next send.
- `path` in `GET /api/projects` is `null` for projects outside `deviceProjectRoots`.

A conversation's working location is resolved from its Project binding. An allowed root and working directory inside the Project are stored, and the same root ID is used for backend sends, Files, and Git. Execution and changes use the current execution owner; different hosts writing the same conversation concurrently is not allowed.

### Worktrees and working locations

- Git is the source of truth for worktrees and branches. Only existing checkouts inside registered roots are resolved from `git worktree list`; Git output alone never grants access to unregistered external paths.
- `GET /api/projects/:id/worktrees` returns available roots, checkouts and root IDs, branch, HEAD, lock, change count, whether creation is possible, removal constraints, and a confirmation revision. `GET /api/projects/:id/roots` includes worktree root IDs.
- `POST /api/projects/:id/worktrees` with `requestId`, `folderName`, `branch`, and `createBranch` creates a new checkout under `.worktree`. It never overwrites an existing directory or retries automatically.
- `DELETE /api/projects/:id/worktrees/:rootId` requires `{requestId,confirm:true,expectedRevision}`. Only managed, unlocked checkouts are removed, and removal is refused if there are changes, untracked or ignored files, or references from conversations, stored history, execution sessions, running tasks, or registered roots. A checkout or HEAD different from the one confirmed is refused. There is no force removal or branch deletion.
- Operation request IDs are unique per principal and Project, and acceptance is stored before the Git operation. A resend of the same request returns the in-progress state (202) or the stored result. The same ID with different input is 409. After a disconnect, check `GET /api/projects/:id/worktree-operations/:requestId`. Requests still running at startup become interrupted and are not re-run; check Git state separately. Changing a Project path or unregistering it is refused while an operation runs. Operation receipts are not a checkout ledger.
- A No project Thread has the host default or an explicit `cwd` in an allowed folder. Creating or forking does not register the folder as a Project. An explicit cwd is persisted and its allowed root and canonical path are re-validated just before execution and inheritance. After a move, link replacement, or revoked permission there is no fallback to another location. A fork that explicitly changes the working location is a Context hand-off. Executed turns and messages keep the actual working location. An explicit cwd returns a file root ID independent of Projects. Files and the Composer use the same cwd scope and file operation contract. The No project scope refuses secrets and private host paths and does not implicitly widen access to other registered roots or worktrees.
- Creating a Thread from a GitHub Issue or PR also requires `requestId` and checks the result with the same operation receipt. The fetched PR HEAD is verified against the API SHA, and the same exclusive managed directory creation as ordinary worktrees is used. After an interruption the checkout and Thread remain and the same request is not re-run automatically.
- In the mobile Project detail Files, choosing the working location and managing worktrees happen in the same sheet. Create and remove requests are stored per host, device, and Project and their results queried. New Threads and explicit forks share the working location picker. Edit, Retry, and Regenerate inherit the original location. The CLI uses the common HTTP API through `nexusctl project` and `nexus thread`.
- Conversation creation and fork accept `target:{rootId,workingDirectory?}`. The working directory is relative to the root, and the checkout's real path is fixed in the same transaction as the conversation. A fork inherits the original location when omitted; a different location carries over finalized history.
- If a fixed checkout disappears, sending is refused. Even if an ordinary folder appears at the old path, there is no automatic switch to the main checkout. New turns and messages record the working location used. Reaching another checkout by way of the main root's Files is not allowed.

## Sending to a conversation

All ordinary conversation input reaches `ConversationService.send`. Desktop, Mobile, CLI, Chat API, task notifications, goal continuation, Cron, Heartbeat, and conversation review pass their source and idempotency key to the same acceptance path.

1. The server checks the conversation, working location, whether input may be sent, and backend settings.
2. It enters the per-conversation exclusive section and records the send request in SQLite as `reserved`.
3. It selects the backend session and asks the backend port for a first send or a steer.
4. After the backend accepts, the request becomes `accepted`, and session binding, input, turn, and common events are recorded in a transaction.
5. Backend output and terminal events go to the common projection, and the stored results are subscribed over HTTP/SSE.

The lock is held only during acceptance, not until the model finishes. Different first sends to the same empty conversation are serialized by this lock.

### Idempotency and uncertain acceptance

`conversation_send_requests` treats `workspaceId + conversationId + actorId + clientRequestId` as a unique request.

- Resending the same request ID with the same body returns the stored acceptance result.
- The same request ID with a different body is `409 conflict`.
- The original text, references, and attachment ownership are stored at reservation and moved to common messages once acceptance is settled.
- If acceptance cannot be settled after submitting to the backend, the request is `uncertain` and the original text is stored as unconfirmed history. It is not resubmitted without evidence.
- `reserved` requests remaining at service startup are conservatively moved to `uncertain`. While the current execution context has an unsettled send or turn, new sends from other clients and automated runs are refused.
- Unconfirmed history is not included in the finalized boundary for hand-off or fork.
- Cron uses job ID and slot, task notifications use task ID and notification stage, and Heartbeat uses tick and target conversation as the send key.

`accepted` does not mean the model has answered; it means the backend accepted the input and that result was stored.

### Interrupted execution and recovery

A Thread is immutable as an execution owner. A new Thread starts a new context, and a fork creates an independent Thread from a finalized history boundary. Backend switching and reconnecting to the same native session happen inside the Thread.

When a native session cannot be resumed, no new session is created implicitly and no input is resent. An unrecoverable Thread refuses new execution; `POST /api/conversations/:id/forks` with `intent:{kind:"fork"}` and a finalized boundary creates another Thread. Recovery does not use a native fork and carries over only finalized history. If stopping or idleness of the old execution cannot be confirmed, or the ID of an unaccepted native start is unknown, a non-overlapping working location must be specified. A fork does not move unsettled input, Queue, Goal, Task, approvals, questions, or Automation execution authority, and does not roll back files or external side effects.

`abort` resolves its target from the stored turn's `backendKind + backendSessionId + turnId`, never guessing from the last selected backend alone. An already finished turn is not stopped again.

## Messages and events

### Source of truth for messages

Messages of a Nexus Thread are identified in `conversation_messages` by logical conversation ID, history membership, output item, and revision. Temporary output and references to finalized bodies are distinct; finalized bodies and media references are in `conversation_message_bodies` and finalized revisions in `conversation_message_snapshots`. Branches share bodies and keep the original execution information but do not inherit execution authority. `artifacts` owns uploads and `conversation_message_artifacts` references from messages.

- Each user send is stored as its own message row; steers to the same backend turn do not overwrite it.
- The same assistant output item is upserted under a stable `item_key`, advancing `revision`.
- Displayable answers are stored independently of client connections.
- Temporary and completed output are distinguished by `phase`.
- Public attachment URLs are limited to HTTPS. There is no path to fetch arbitrary local attachment paths from the shared API.

### Turns, events, and restarts

`conversation_turns` stores `running / completed / failed / interrupted / unknown`. After a restart, unfinished turns are recovered and reconciled; a turn whose execution cannot be confirmed is `unknown`. A later authoritative terminal event can move it to a terminal state.

`conversation_events` appends state changes per conversation with `seq` and a source key. Persistent updates of messages and turns and their events are committed in the same SQLite transaction. Main events:

- `message.upserted`, `turn.started`, `turn.completed`, `turn.failed`, `turn.interrupted`, `turn.unknown`
- `compaction.started`, `compaction.completed`
- `interaction.opened`, `interaction.updated`, `interaction.resolved`, `interaction.uncertain`
- `settings.changed`, `conversation.execution_closed`

Backend events that arrive before the send API responds are held per session ID until they can be correlated with the acceptance result. Stored backend events are also reprojected. A backend session whose owner cannot be uniquely determined is not assigned to another conversation by guesswork.

### Snapshot and SSE

`GET /api/conversations/:id/snapshot` reads the conversation, recent messages, turns, pending interactions, AI settings, and latest `seq` in one SQLite read transaction.

Clients subscribe from that `seq` with `GET /api/conversations/:id/stream`. The SSE `id` is the persistent `seq`; reconnect with `Last-Event-ID` or `after`. Display is upserted by the refetched `messageId` and `revision`. SSE also polls the database, so a lost in-process notification is covered. Sync events for intermediate output and turn measurements are kept up to the latest 512 per Thread combined, and a cursor outside that range is notified with `sync.reset_required`. `GET /api/conversations/:id/sync` returns `resetRequired: true` in that case, so the client refetches the snapshot. Finalized bodies and history revisions are independent of this limit.

State change events other than intermediate output and turn measurements currently have no retention limit. Deleting diagnostic logs does not delete finalized bodies or revisions.

## Thread lifecycle

Changes to title, pin, and archive check the attribute revision, and send, fork, attribute change, and delete are serialized per Thread. Normal Archive and Delete are refused while there is unsettled execution, Queue, approval, question, Goal, Task, or an attached scheduled task. Archiving an unrecoverable Thread accepts `archived:true, abandonExecution:true, expectedRevision` on `PATCH /api/conversations/:id` after explicit confirmation. It irreversibly ends execution authority when known native execution has stopped or is certainly gone and no send, forwarding, Task, or Automation is in progress. An unsettled acceptance is not treated as success or as not sent; unsent Queue entries and unfinished goals are ended and unsettled task notifications recorded as abandoned. Unarchiving does not restore execution authority. Existing schedule attachments must be removed under the normal Archive conditions.

Delete confirms that backend execution has stopped and removes the Thread's Nexus history and associations. The backend's own history, project files, and independent execution history remain. Finalized bodies and attachments referenced by messages of other Threads are kept; unneeded bodies and attachments of deleted owner Threads are collected when the last reference is removed. A deleted Thread ID cannot be recreated.

## Questions and approvals

`GET /api/conversations/:id/interactions` returns current unresolved questions and approvals and recent history as a common DTO. Page all history with `GET /api/conversations/:id/interactions/history?kind=approval|question&limit=50`. History with `actionable` false offers no operations.

- Questions keep multiple prompts, multiple selection, and free input; the server handles option identity and value conversion. Partial answers and results are kept in `conversation_question_progress`.
- Settling checks `expectedRevision` and current execution authority and refuses conflicting answers. While forwarding the state is `forwarding` to prevent duplicates, and an unknown outcome is stored as `uncertain`.
- `pending_approvals` is the source of truth for approval results, tied to the exact native turn. Backend restarts, diagnostic log retention, and execution end do not erase settled history.
- Execution authority cannot be ended while a response is being forwarded. Unresolved requests of a closed Thread remain as history without forwarding authority.

## AI settings

Common settings are the set of `backend`, `model`, and `reasoningEffort`. The server validates the backend's available range and model list and uses `expectedRevision` to detect conflicting changes from other clients.

- Per-conversation overrides in `conversation_ai_settings` are merged with server defaults. The revision is numeric.
- The last execution target of a backend session is not confused with the backend settings the user chose explicitly.

## Common HTTP API

All routes are on the existing authenticated Fastify server.

| Operation | Method / Path |
|---|---|
| list and create conversations | `GET /api/conversations`, `POST /api/conversations` |
| detail and sync | `GET /api/conversations/:id`, `GET /api/conversations/:id/snapshot` |
| change attributes, delete | `PATCH /api/conversations/:id`, `DELETE /api/conversations/:id` (`expectedRevision` in the body) |
| history and send | `GET /api/conversations/:id/messages`, `POST /api/conversations/:id/messages` |
| abort | `POST /api/conversations/:id/turns/:turnId/abort` |
| AI settings | `GET /api/conversations/:id/settings`, `PATCH /api/conversations/:id/settings` |
| model list | `GET /api/conversations/models?backend=...` |
| questions and approvals | `GET /api/conversations/:id/interactions`, `POST /api/conversations/:id/interactions/:requestId/resolve` |
| event history and SSE | `GET /api/conversations/:id/events?after=...`, `GET /api/conversations/:id/stream?after=...` |

A send passes `clientRequestId` and `text` (empty is allowed for attachment-only input). Attachments are referenced by authenticated artifact IDs, and the server verifies the file and permission.

Desktop and Mobile create, list, and send conversations through the common API and handle history, questions and approvals, AI settings, and stop in the chat. Conversation events are subscribed with the authenticated `GET /api/conversations/:id/stream`. The CLI uses the same operation contract.

## Persistence and migration

The result of the applied SQLite migrations defines the following structure.

| Table | Content |
|---|---|
| `conversations` | existence, times, and execution-end state of logical conversations |
| `conversation_backend_sessions` | backend session bindings |
| `conversation_project_bindings` | project and working location |
| `conversation_inputs` | input accepted by a backend, its origin, and Automation causality |
| `conversation_messages` | Thread message membership and temporary output |
| `conversation_message_bodies`, `conversation_message_snapshots` | shared finalized bodies and revisions |
| `artifacts`, `conversation_message_artifacts` | uploads and message references |
| `deleted_conversations` | IDs of deleted Threads (prevents recreation) |
| `conversation_turns` | execution state of backend turns |
| `conversation_send_requests` | send reservation and idempotency |
| `conversation_events` | persistent events and SSE cursor |
| `conversation_ai_settings` | per-conversation AI overrides |
| `conversation_question_progress` | questions, partial answers, forwarding state |
| `pending_approvals` | source of truth for approvals |

Ownership by a conversation is decided from reliable metadata. History with ambiguous association is not attached by guesswork. New messages attached to a logical conversation are not deleted by discarding a backend session.

## Authentication and exposure

The common API is protected by administrator gateway authentication or paired device authentication. What can be operated follows the principal's permissions.

The administrator gateway token is not distributed to mobile devices. Revocable per-device pairing, authorization of working locations and attachments, and input size limits apply.

Network reachability or the format of a conversation ID is never treated as access permission.

## Verification

- Migration of existing SQLite data, message retention, execution authority end, and backend binding consistency
- Native conversation creation, send, early backend output, persistence, reconnection
- Resend of the same request ID, concurrent first sends with different IDs, no resend on unknown response
- Reset races with several backends in progress, and stopping the correct backend turn
- Multiple questions, partial answers, approvals, refusal of revision conflicts
- Per-conversation AI settings and refusal of revision conflicts
- History retention on client disconnect and reconnection
- Cron, Heartbeat, conversation review, and task notifications go through the common service without duplicating on retry
- Full build, related tests, public source audit
- End-to-end with real backends and a copy of existing SQLite data, and manual operation of Desktop, Mobile, and CLI

## Out of scope

- Screen implementation, distribution, and notifications of the iOS/Android apps
- A shared client UI renderer or generic UI AST
- Changes to backend agent loops
- Mobile billing and public multi-tenant authentication
