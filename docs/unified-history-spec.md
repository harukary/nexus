# Shared Thread history

## Source of truth

A Nexus logical Thread (`conversationId`) is a unit of conversation and work that is independent of the backend and native session in use. The history stored in SQLite is the source of truth for clients, the CLI, and search. A backend's own execution history and diagnostic logs are handled separately.

- `conversations`: Thread identifier, attributes, execution-end state, execution head, and branch information. Context boundaries of old history are kept internally.
- `conversation_messages`: order within the Thread, kind, revision, input boundary, execution origin, latest temporary output, and reference to the finalized body.
- `conversation_message_bodies`: finalized bodies and HTTPS media references.
- `conversation_message_snapshots`: finalized revision and finalization order. Branches share bodies.
- `artifacts` and `conversation_message_artifacts`: attachment files and message references.
- `conversation_turns` and `conversation_backend_sessions`: native execution state and current mapping.
- `conversation_send_requests` and `conversation_send_request_artifacts`: send reservations, acceptance results, and the input and attachment references until acceptance is settled.

The execution origin records the known backend, native session, turn, and item identifiers. Branch history keeps the original execution information, but that information never authorizes operating on the execution from the branch.

`conversation_turns` keeps the model and effort requested at acceptance separate from the model, effort, and token measurements reported by the backend. Context usage is computed without reading diagnostic logs, from the latest valid terminal measurement of the current generation, session, and model. Reported usage distinguishes the latest sample from the turn total; when caches and similar values may overlap, context usage is not estimated. Values a backend does not report are unknown.

For the working location, the turn and message record the cwd given at send time and its relation to the project. Clients receive a path relative to the registered root. Backend switching and hand-off style forks store on the turn the boundary seq of the history actually sent, each message ID and revision, and the included character count. The history bodies are not duplicated.

Existing turns that lack newer fields stay unknown. Past execution models and working locations are not guessed from diagnostic logs or current settings.

## Normalizing backend events

Execution notifications from Codex, Claude Code, Antigravity, and OpenCode are converted to a common `BackendEvent` at the backend boundary. Thread projection and persistence handle facts (assistant output, work item, turn state, compaction, measurement), not native event names or JSON payloads. Normal notifications and recovery from retained diagnostic events use the same conversion.

Saving output or a work item requires the native session and turn identifiers. A notification missing identifiers is not assumed to belong to the current turn. Finalized assistant output is distinguished from intermediate output, and a notification whose finalized state cannot be determined in the old diagnostic format is not restored as a finalized body. Only observed states are stored for work items; tool arguments, tool output, and internal reasoning are not included in the worklog. A terminal work result is not overwritten by a delayed notification.

Work items are built from native item types for Codex, root tool_use/tool_result for Claude Code, tool success and failure notifications for OpenCode, and tool state and plan progress for Antigravity. For OpenCode, a start state is not invented for a tool whose start was not observed.

All four backends accumulate observed assistant text per item and save intermediate checkpoints at intervals of at least 300 ms. Codex uses agentMessage/delta, Claude Code uses text blocks in the root stream_event, OpenCode uses session.text.delta, and Antigravity uses agent_message_chunk. A finalization notification finalizes the body of the same item; on failure or interruption the remaining text is saved first and treated as partial. Intermediate checkpoints are not duplicated into diagnostic logs.

Checkpoint throttling happens on receipt, and the remainder is written when the item or execution ends and on a normal backend exit. There is no timer-based write, so an abrupt process stop can lose the latest unsaved difference. When results must be fetched again, only information whose native execution ownership can be confirmed is used.

## Execution acceptance and reconciliation

When sending input fails, a rejection that the backend can confirm as not sent is distinguished from a failure with an unknown outcome. The shared send path allows a retry only when it receives a typed not-sent error from the backend. Codex JSON-RPC rejections and OpenCode HTTP rejections are classified only after confirming that a native response was received. Not-sent is never inferred from the wording of a transport error. If the target turn of a Steer has changed, it is not moved to the new turn automatically. On backends that support Steer, if the target of an explicit Steer is gone, it is not sent as a new turn.

Reconciliation after startup uses the `observeTurn` contract, which names the stored backend, session, and turn, not whether the whole session is busy. Codex reads the matching turn state from native history. OpenCode checks the persistent queue and the corresponding running execution; Claude Code and Antigravity check executions owned by running processes. Without clear terminal evidence the state is unknown, and an accepted queue entry is not treated as lost. If the query itself fails, the existing state is unchanged. A late terminal notification of the same turn can resolve the unknown state. Reconciling state from native history does not mean that missing output bodies were restored.

Responses to Codex approvals and questions return after the local stdio write completes. A write error is treated as an unknown outcome, and the same local RPC context is not reused. There is no peer ACK for a JSON-RPC response, so a successful local write does not guarantee that the peer applied it.

## Usage

List Threads with `GET /api/conversations`. Get individual messages with `GET /api/conversations/:id/messages`. The mobile conversation screen reads history per input with `GET /api/conversations/:id/timeline`. Thread list search uses stored bodies and titles. Stored history is available even when a backend is stopped.

A reader that already holds blocks may send `X-Nexus-Timeline-Blocks: <id>.<digest>,...` (at most 20; a digest is 32 lowercase hex characters). The cursor, range and order do not change. The answer then carries `view: "delta"`, and each block is `{id, digest, unchanged: true}` when the digest of the whole returned block matches, or `{id, digest, block}` otherwise. Send 32 zeros for a block whose digest is not known. Without the header, or with a malformed one, the full page is returned as before.

The timeline projects, in message ID order, one block from an input up to just before the next input. The default is the latest single block; `before` and `after` take a block's first ID, and `limit` sets the number of blocks (5 on mobile). `around` returns the one block containing the given message. `hasMoreOlder` and `hasMoreNewer` mark the ends of history. Input boundaries are kept even when Steer puts several inputs in one native turn.

Consecutive work items are returned only as an aggregate: range IDs, count, running count, and revision. Details are loaded 50 at a time with `GET /api/conversations/:id/timeline/work?first=<id>&last=<id>`, passing `nextAfter` as `after`. Ranges containing another Thread's IDs or normal messages are rejected. Intermediate assistant bodies keep their order.

The conversation screen's `snapshot?view=timeline` and `sync?after=<seq>&view=timeline` return state and the event cursor without transferring history bodies. On update, refetch the visible range with the timeline's `from` and `through` (omit `through` to follow the latest). Work item bodies are not loaded before a detail is expanded. The timeline is a read-only projection of the existing database and has no separate persistent history.

`sync?view=timeline` also returns `extrasRevision`, a digest of its current state (settings, execution context, project, work target, goal, recovery flag, queue, turn steering and interactions). A reader holding that state may send `X-Nexus-Extras-Revision: <digest>`. The Host reads the current state on every call, and only when the digest matches does it leave out all of those keys; a cleared value is sent as `null`. Without the header, or with a different or malformed one, everything is returned.

A Bot's current Home also shows the messages of the Homes it replaced, so resetting a Home does not empty the visible chat. Only `timeline`, `timeline/work`, `search`, and `input-target` read across them, and no marker shows where a reset happened. Messages from a replaced Home have `inContext: false`: the current session received only the reset summary, not those messages. The summary quotes the last six inputs a person sent with their replies, plus the two latest replies; automated inputs are left out. The Bot reads anything older with `nexus bot history`, which uses the same scope. A replaced Home stays an archived Thread; opened directly it shows only its own messages, and deleting it removes them from the Bot's chat.

The Host also replaces an oversized Home by itself, with the same summary. It checks before it starts a `<bot_wake>` turn and on each wake sweep while no wake is in flight, using the latest measured turn of the current Home (a later unmeasured turn does not hide it). A message from a person never triggers the replacement. Wakes that only report finished work (`turn_*`) wait up to 45 seconds from the oldest one while another of the Bot's work turns is running, so one Home turn can take them together. There are three limits:

- Idle, 60,000 peak context tokens after more than 60 minutes since the last ended turn finished: prevents cold-cache rewrites of idle mid-sized Homes while leaving warm Homes in place. The Home stays while the person was actively there within the last 5 minutes, and a Home the Host created must finish two turns first.
- Soft, 120,000 peak context tokens: the Home stays while the person wrote to it within the last 30 minutes, or was actively viewing it within the last 5 minutes, and a Home the Host created must finish two turns first.
- Hard, 180,000: the Home stays only for a message the person sent within the last 2 minutes, and one finished turn is enough.

At any level the Home is left in place while a turn or send is in progress, recovery is required, the Thread lock is held, queued input, an open request, a goal or an unreported task is bound to it, or the Bot is paused. A new Home must finish one turn before it can be replaced. Actively there means a message, or `POST /api/bots/:id/seen` without `passive` (opening the Home or returning to it). `passive: true` (a client refreshing an open Home) and answering or closing a notice count as read only. Each replacement is recorded as a `bot.home_auto_reset` system event, and a change in why a large Home stays as `bot.home_auto_reset_deferred`; no notification is pushed. Clients refetch the Bot when the Home they show becomes archived. A Home turn that reaches 15 steps or 200,000 peak context tokens is recorded as `bot.home_heavy_turn`; nothing is added to the prompt. A send that still names a replaced Home fails with `conversation_archived`.

Message text can link a Thread on the same Host with `[label](nexus://thread/<conversationId>)`, or one message with `?message=<messageId>`. Desktop and Mobile open these links inside the app. `[label](nexus://page/<path>)` opens a page in the same way; see [Pages](pages.md). Other `nexus://` URLs are not links.

The host CLI reads the same messages and finalized bodies from SQLite.

```sh
nexus history render --conversation-id <id> --full
nexus history search --keyword <word> --conversation-id <id>
```

`--workspace-id` names the workspace explicitly; otherwise `NEXUS_WORKSPACE_ID` from the environment or `default` is used. Search and retrieval are keyed by Thread ID, not native session ID.

`nexus recall import` indexes finalized user input and assistant bodies per Thread for search. The index is derived data; re-importing reflects updates and deletions.

To find which Thread owns a native session, use `GET /api/conversations/resolve-native-session?sessionId=<id>&backend=<kind>`. If the same identifier points to several Threads, it returns an error instead of guessing.

## Approval and question history

The owner of an approval is determined from the execution record of the Thread matching workspace, backend, native session, and turn. A Nexus identifier separate from the RPC request ID is used, and a settled approval result is not overwritten by redelivery of the same key. A question keeps its execution, text, choices, answer, and result. Questions of old history or of Threads whose execution has ended are read-only and carry no forwarding authority.

Approvals and questions belonging to a Thread are independent of diagnostic log retention. A snapshot includes the current actionable items and recent history. Page the full history with `GET /api/conversations/:id/interactions/history?kind=approval|question&limit=50`, passing the returned `nextCursor` as `before`.

An unanswered approval is neither denied nor expired by the passage of time; it stays `pending` until the user answers or the provider ends it. Before sending, the approval stores the intended operation (`attemptedDecision`: `accept` or `decline`) and a sending state. If a transport error or server interruption makes the result unverifiable, it becomes `uncertain` and the same approval is not resent. If the provider states that the approval context is gone, it becomes `orphaned`. An uncertain approval remains as non-actionable history and is shown in the current execution as needing attention. Once execution is confirmed stopped, an Archive with explicit abandonment can end the execution authority.

## Threads and Projects

A Thread created without a Project is independent. Execution uses the backend's default working location, and having a working location does not register or associate a Project. When a Project is specified, the working location inside a registered root is associated. A branch inherits the original Thread's explicit Project association.

## Data lifetime

The original text and attachment references are persisted before sending. Input with an unknown acceptance result is finalized as `unconfirmed` history, but it is not treated as accepted by the backend and is excluded from fork and hand-off. While the current execution context has an unconfirmed send or turn, further sends are stopped, for clients and automated runs alike.

When a native session is confirmed lost, input is not automatically resent to a new session; fork a separate Thread from the finalized history. To continue without history, create a New Thread. The original Thread's history and execution ownership do not change. A recovery fork is allowed when there is no known execution confirmed stopped or unconfirmed unregistered execution in the way, or when a non-overlapping working location is chosen. See [Thread execution ownership](./thread-execution-ownership.md) for ending and storage.

Streaming output is saved as the latest checkpoint of the same item. Receiving identical content again adds no revision or sync event. Output whose turn ended before finalization is finalized as `partial` with its body and revision; it stays in history and forks but is not included in a hand-off to a backend as a completed answer. An explicit end of execution also finalizes saved intermediate output as partial.

Sync events for intermediate output and turn measurements are kept up to the latest 512 per Thread combined. An expired cursor is reported as `sync.reset_required` (SSE) or `resetRequired` (sync API), and the client refetches the persistent snapshot. Events for finalized bodies, finalized revisions, and other state changes are not subject to this limit.

Switching or ending native sessions and diagnostic log retention do not remove stored Thread history. Deleting a Thread removes its history membership. Bodies, attachments, and origin turn records referenced by other Threads are kept and are collected when the last reference disappears. Origin records of a deleted Thread are only for display and are not used for new execution or event projection.

When migrating past history, records with confirmed ownership, finalized bodies and revisions, and attachment references are preserved. Records of old transports that cannot be associated with a logical Thread are not assigned to a new Thread by guesswork. A backend's own history, credentials, and project files are not migrated.
