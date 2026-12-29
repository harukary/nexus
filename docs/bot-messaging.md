# Bot messaging on a local Host

A workspace starts at revision zero with no routes. The default action is always deny. Each rule names two distinct, active Bot IDs. Slugs are resolved before approval. A new Bot never inherits an existing permission. See the [Bot Skill](../global/skills/nexus-bots/SKILL.md) for CLI commands and the handoff format.

## Operator access

Set `NEXUS_BOT_MESSAGING_OPERATOR_DEVICE_IDS` in the Host process environment to a comma-separated list of trusted paired device IDs. Leave it unset to deny all messaging management requests. Obtain IDs from an independently verified pairing. Keep the device credentials separate from agent processes. The ordinary gateway credential can start device enrollment, so pairing alone is insufficient. The Host and its local OS account remain trusted. The shared local gateway credential does not isolate hostile local processes from one another.

Under `/api/bots/messaging` only pinned devices can use these operations.

| Method and path | Behavior |
| --- | --- |
| GET `/routes` | Read the current settings and revision. |
| PUT `/routes` | Apply an operator edit or return a preview with `dryRun: true`. |
| GET `/changes` | Inspect the audit trail and pending proposals with their exact effective documents. |
| POST `/proposals/:id/approve` | Apply a reviewed proposal once while its Home turn remains live. |
| POST `/changes/:id/revert` | Restore the snapshot preceding the latest edit at a new revision. Deletion cannot be reverted. |

All writes require a stable `requestId` and the current `expectedRevision`. These two fields alone form the body for approval or revert. After a conflict, fetch the settings again and review a new diff. When a response is lost, retry the identical request under the original ID.

For example, an operator could PUT this initial document after substituting two existing IDs.

```json
{
  "requestId": "initial-edit",
  "expectedRevision": 0,
  "enabled": true,
  "defaultAction": "deny",
  "routes": [
    { "from": "bot_a", "to": "bot_b", "enabled": true, "kinds": ["question"], "allowReply": true }
  ]
}
```

Replacement removes omitted directions. For a protected stop, use `action: "deny"` with `from` and `to`, or include the disabled direction in the replacement. An operator rule with replies off also locks that restriction. Global stop uses `enabled: false` with the complete route set. Only the operator can lift these restrictions. Omit server-generated fields from write requests.

## Agent requests and delivery

The Host-only POST endpoints under `/api/bots/agent` resolve `conversationId` against the current Home. `routes/list` reads the document. `routes/update` accepts `allow`, `deny` and `replace`. A direct operator turn may propose an edit for approval. A proposal expires after 15 minutes or on turn end, Bot revision change, Home replacement, or a conflicting settings write. Wake turns cannot propose edits. An operator answer to an ask cannot authorize a change.

Use `send` with `to`, `text`, `requestId`, optional `kind` and `subject`. Questions and handoffs require a subject. Use `reply` with `inReplyTo`, `text` and `requestId`. Only participants may call `message-status` with `messageId`. An answer inherits the original kind and correlation. Its single reply slot closes 72 hours after delivery. A peer wake can only answer its own eligible messages. Work Threads and Automations retain restrictions across reuse. Missing ancestry, including legacy jobs without recorded provenance, cannot authorize communication.

The sender limit is 60 messages per local day, six per direction in ten minutes and five new messages per start. Each recipient may have 20 undelivered messages. A wake carries at most four messages and 12 KiB of body data. Both sends and replies use the recipient's autonomous wake budget. Pauses defer existing deliveries. Deletion, permission loss and 72-hour expiry cancel unsent messages. Re-enabling a rule never resends an old message. An uncertain delivery requires investigation.

The Host clears redundant peer batch prompts on settlement and redacts message bodies and subjects from the messaging table 30 days after settlement. Request hashes, IDs, causal records and audit metadata remain for deduplication and review without automatic removal. Conversation and provider histories have separate lifetimes.
