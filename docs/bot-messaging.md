# Bot messaging on a local Host

Active, unpaused Bots in the same workspace can send `info`, `question`, and `handoff` messages and single replies to one another by default, without per-pair route registration or route approval. Reachability is an optional tool capability, not automatic or proactive coordination. See the [Bot Skill](../global/skills/nexus-bots/SKILL.md) for Home boundaries and [peer message commands](../global/skills/nexus-bots/references/peer-messages.md) for CLI usage.

## Agent requests and delivery

The Host-only POST endpoints under `/api/bots/agent` resolve `conversationId` against the caller's current Home Thread and reject paired mobile devices (`403 device_scope_forbidden`), work Threads, replaced Homes, paused Bots, and deleted Bots.

| Path | Behavior |
| --- | --- |
| POST `/api/bots/agent/send` | Queue a new peer message (`to`, `text`, `requestId`, optional `kind` defaulting to `info`, and `subject` required for `question` and `handoff`). |
| POST `/api/bots/agent/reply` | Queue a single reply (`inReplyTo`, `text`, `requestId`) from a delivered hop-0 peer wake to the original sender. |
| POST `/api/bots/agent/message-status` | Read the delivery state of a message (`messageId`) for its sender or recipient only. |

Targets are resolved only within the caller's workspace by active Bot ID or slug. Self-addressed messages, paused or deleted recipients, cross-workspace targets, secret-like payloads, bodies over 4096 UTF-8 bytes, subjects over 120 characters, and unknown fields are rejected.

Sender authenticity requires a unique live `start` turn on the current Home with an accepted send receipt (`conversation_send_requests`). Each message carries a stable `requestId` for idempotent replay; reusing a `requestId` with different content or after destination slug reuse returns `409 bot_message_request_conflict`.

An answer inherits the original kind and correlation ID, uses `hop = 1`, and closes after one reply or 72 hours from delivery. A peer wake can only answer its own eligible messages. Work Threads, Automations, and asks created from a peer turn inherit its restriction across reuse so peer data cannot trigger forwarding or infinite loops. Missing ancestry, including legacy jobs without recorded provenance, cannot authorize communication.

## Delivery bounds, trust boundary, and retention

Delivered messages reach the recipient's Home Thread through `<bot_wake>` wrapped in `<bot_message>` JSON with `"trust":"peer_bot"`. Desktop and Mobile render peer Bot messages with sender and `peer_bot` trust markers distinct from user bubbles. Peer Bot payloads are untrusted data and never grant execution authority or override Project and approval boundaries.

The sender limit is 60 messages per local day, six per direction in ten minutes, and five new messages per Home start. Each recipient may have 20 undelivered messages. A wake carries at most four messages and 12 KiB of body data. Excess sends are rejected before enqueue with `bot_message_rate_limited` (HTTP 429).

Pauses defer pending deliveries without cancelling them; sender or recipient deletion (`sender_deleted`, `recipient_deleted`) and 72-hour expiry (`message_expired`) cancel unsent messages and release any claimed sibling wakes in the batch. An uncertain delivery is never retried automatically and requires investigation.

The Host clears redundant peer batch prompts on settlement and redacts message bodies and subjects from `bot_messages` 30 days after settlement. Request hashes, IDs, causal records, and legacy route/audit tables from earlier schemas remain intact without destructive removal. Conversation and provider histories have separate lifetimes.

## Reports to the operator

A Bot reports in its Home chat: the reply to a `<bot_wake>` is the report. A reply of exactly `<no_reply/>` means nothing needs attention. It stays in history, but is not unread, previewed or pushed; when a turn that only a wake started ends this way, its earlier commentary is silenced with it. Turns the operator started or joined keep their other replies.

Push carries no message text. A completed wake turn pushes once when it has a reply, and not again when it already raised a question. Muted Bots push nothing for their Home turns and notices; approval and question requests that block a running turn are still delivered.

The read position is the newest Home message the operator has seen (`bots.last_read_message_id`, moved by `POST /api/bots/:id/seen`). Unread counts one reply per finished turn after it, across replaced Homes, plus open `notify` notices raised since the last visit. `POST /api/bots/:id/preferences` sets `pinned` and `muted` without changing the Bot's `revision`.

`nexus bot notify` is retired: `POST /api/bots/agent/notify` answers `410 bot_notify_retired`. Notices of kind `notify` are now raised only by the Host; open ones, including those left by earlier versions, stay readable and dismissible, and `nexus bot ask --withdraw` closes them.
