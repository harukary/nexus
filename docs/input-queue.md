# Thread input queue

The host owns one durable ordered queue per Thread. A queued input is a future turn, not a message already sent to the backend. An accepted input moves into existing logical history; the queue retains a small receipt and removes its copy of the input body. No additional native session or execution engine is created.

## Execution contract

- Explicit Send requests a new turn; Steer targets a currently running native turn if supported. Queue waits for the next eligible idle boundary and always requests a new turn. Legacy requests without explicit intent retain their existing behavior.
- Queue entries carry a stable ID, revision, original request identity, owning Thread, exact working target, selected Backend/model/effort and the common typed input. The model must be found in the host catalog; an unspecified model is resolved to the unique catalog default. A null effort retains the backend-default effort semantics. A Thread without an explicit work target uses the native backend default cwd, as in ordinary sends.
- File revisions are captured when an input is enqueued or edited; file references, artifact access, invocation revisions, target, model and permissions are validated again at dispatch. Queue attachments are retained by relational membership, not by duplicating bytes.
- The scheduler acquires the same Thread lock as manual sends and conflicting operations. Persisted running turns, active/waiting Goals, pending/forwarding/uncertain approvals or questions, reserved sends, and unverified native state prevent dispatch. The scheduler verifies existing sessions' native idle state. It stops admitting work during Host drain or provider maintenance.
- Each head is claimed durably before the ordinary send service is called with a stable internal send ID. The queue records queued, dispatching, accepted, failed and uncertain. Accepted is native acceptance, not turn completion. Failure or uncertain acceptance pauses the queue. Failed or interrupted latest turns pause later input until explicit resume. Abort pauses before interruption. No uncertain input is replayed. Startup settles interrupted claims from the existing send receipt; unconfirmed claims stay uncertain.
- Normal archive and deletion require the active queue to be cleared. Explicit execution abandonment through Archive removes unsettled queue entries without replaying inputs or claiming uncertain sends succeeded. Forks never inherit pending queue entries. Paused queues survive restart.
- Editing and reordering use the queue revision. A failed entry can be corrected or removed; an edit does not change its original Thread, target or selected settings. Edits do not silently resume a paused queue. The original actor is retained; revoked devices cannot cause queued native execution.

## API and CLI

All routes are authorized through the same Thread operator boundary. Queue snapshots contain the ordered active items and revision. Queue changes emit a compact `queue.changed` event; snapshot and incremental sync include the authoritative queue. Accepted and removed receipts are available separately.

| Operation | HTTP | CLI |
| --- | --- | --- |
| List | GET /api/conversations/:id/queue | nexus thread queue ID |
| Enqueue | POST /api/conversations/:id/queue | nexus thread enqueue ID --input-json OBJECT |
| Receipt | GET /api/conversations/:id/queue/:itemId | nexus thread queue-receipt ID ITEM |
| Registration receipt | GET /api/conversations/:id/queue/requests/:clientRequestId | nexus thread queue-request ID REQUEST |
| Mutate | PATCH /api/conversations/:id/queue | nexus thread edit-queue ID --input-json OBJECT |

Enqueue body:

```json
{"clientRequestId":"caller-generated-stable-id","input":{"text":"Review the changes","fileRefs":[],"artifactIds":[],"invocations":[]}}
```

The same actor and request ID with the same request returns the original queue item, including accepted or removed receipts. A different input conflicts. Mutations require `expectedRevision`, and an `action` of `pause`, `resume`, `clear`, `remove`, `reorder`, `edit`, or `steer`. Remove, edit, and steer require `itemId`; edit requires the full typed `input`; reorder requires every current item ID exactly once. Clear removes removable items and pauses. Steer atomically claims a `queued` item under the Thread lock and forwards it with `intent: "steer"` into the active running turn (using the active turn's running model/settings); it requires matching backend, native `turnSteer` support, no uploaded attachments, and no active approvals or questions. A proven unsent steer error reverts the claim back to `queued`; an uncertain outcome pauses the queue without replay. A stale revision is rejected; clients must read current state, not blindly refresh the revision and repeat a mutation. A failed or unconfirmed operation is not proof that a worker started.

The host stores up to 30 active entries per Thread. Native model/effort support is verified using the current catalog; acceptance does not guarantee subsequent execution success. Enqueue may include `expectedSettings:{backend,model,reasoningEffort,revision}` to guard the user's selected settings. A matching existing receipt is returned before current settings or reference validation, including after removal or acceptance. The registration lookup is actor-scoped; a missing receipt is not proof that a previously sent request cannot still arrive.

## Bot Home refresh

The standalone `/refresh` command in Bot Home and the Refresh control both start a Home with fresh context and retain past chat history. Desktop and Mobile call `POST /api/bots/:id/reset-home` with the original `expectedHomeConversationId`. If that Home has already been replaced, the Host returns the current `homeConversationId` without another replacement. A retry sends the original ID. Older clients may omit the field and continue to refresh the current Home.

The Bot Home composer offers `/refresh`, `/compact` and `/btw`. `/new` and `/fork` are not Home commands (the Host rejects forking a Home), so typed text is sent as ordinary input.

## Mobile

The Composer renders a single icon-only action button (`send` for a verified idle Thread without pending inputs, `queue` when busy or when inputs are already waiting, and the local Thread action for standalone `/new` or Bot Home `/refresh`). Queue entries appear directly above the Composer in a compact inline tray rather than in a separate bottom sheet. Each queued row supports icon-only steer (`ArrowUp`, only when the item's Backend matches the active turn, the host reports native steer support, no uploaded attachments are present, and no active interactions block it; confirming when the queued model/effort differs from the running turn) and remove (`X`). Row tap toggles full-text expansion. When paused, a compact header row displays the pause reason alongside icon-only resume (`Play`) and clear (`Trash2`) actions. Recovery-required and archived Threads cannot submit from the Composer. Queue changes merge by authoritative revision through the Thread snapshot/sync contract.

A pending queue registration uses the existing host-local pending input record with the originating device, expected settings, original draft timestamp and stable request ID. The record is durable before clearing its original draft or calling POST. Mount/foreground reconciliation reads the actor-scoped registration receipt, including terminal receipts. A missing or unavailable receipt retains the input and original ID. A manual registration retry sends exactly that persisted request; pre-cutover requests can be checked by ID but are not replayed using a changed request body; there is no automatic POST replay. Explicit restoration of an unconfirmed registration warns that resubmitting as a new input could duplicate a previously accepted request. Newer drafts are not consumed by an old receipt. Native end-to-end/device verification is separate from source-level tests.
