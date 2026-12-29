# Scheduled execution history

A scheduled definition specifies when, where and what to run. Each claim creates a separate durable execution record in the same SQLite transaction as the existing definition's exclusive running flag. A probe test uses the same exclusion lock but is not an execution. The run stores a stable ID, original name, target kind, scheduled/manual trigger, scheduled occurrence time, actual claim and dispatch settlement times, a sanitized outcome code and the receipt identity. A stale callback cannot settle a different run. Removing a definition or its Thread does not remove the execution record. Earlier event-only history remains visible as legacy audit events; it is not fabricated into precise run records.

## State and execution

Automatic agent schedules sharing a fixed Thread wait in order of due time, breaking ties by job ID. Each scheduler tick can claim one per available Thread. Waiting jobs retain their due time and do not consume the batch limit. A running or unresolved turn or send in the current generation blocks that Thread even after a one-shot definition has been removed.

If the backend explicitly rejects a send as busy before submission and no send receipt exists, the attempt is recorded as skipped (`cron_target_busy`). The original occurrence remains due for a later tick. Accepted and uncertain sends are never retried on this basis. Manual runs, event triggers and detached commands keep their existing admission rules.

Fresh installations enable automatic dispatch. Existing configurations keep their saved `features.cron` value. Use `nexusctl features enable cron` or `nexusctl features disable cron` to change the running Host without restarting it. Review enabled schedules before turning automatic execution on. When the Host is stopped, the CLI saves the setting for the next start.

`features.cron` controls automatic dispatch. Disabling it stops the scheduler without removing definitions or changing their individual enabled states. Administrators and paired devices can still inspect and manage saved jobs through their authorized operations; explicit Run Now and probe tests remain available. The live Activity projection exposes the effective runtime setting as `cronEnabled`. Mobile Tasks identifies hosts with automatic scheduling off instead of presenting an enabled definition as a forthcoming automatic run.

- Preparing includes condition evaluation. A skipped run never creates a Thread or sends a message.
- Dispatching persists the selected logical conversation and request key before calling the shared ConversationService. Scheduled dispatch requires a new turn and does not silently steer an existing one.
- Accepted means the send was accepted, not that the work finished. The canonical send receipt supplies the original backend, native session, turn ID, generation and observed project provenance. The view reads native status by that exact tuple and links to the original logical input. It never guesses by latest session or a partial turn ID. If the linked turn is missing, the native result remains unknown. The scheduler's duration measures preparation and dispatch, not the total duration of AI work.
- Failed is a known preparation or dispatch failure. Uncertain means acceptance could not be confirmed; Interrupted means preparation was abandoned. Terminal scheduler outcomes and definition state are settled atomically.
- At recovery, a stale claim that is no longer owned by the current runtime is checked against its persisted receipt. Accepted receipts are retained; abandoned preparation is interrupted; dispatch without a confirmed receipt is uncertain. Recovery pauses the definition and does not re-execute the previous occurrence. A live runtime's own claims are not recovered. On an ordinary ambiguous send, the schedule pauses and requires explicit operator action. Legacy orphan claims without run identity are also paused. Re-enabling a definition schedules future occurrences; explicit Run Now creates a new occurrence, not a replay.
- A one-shot definition is removed only after acceptance if configured to delete. A one-shot condition skip is retained and disabled. Recurrent known failures retain the existing retry schedule. Raw probe output, command text, instructions and exception text are not returned in the execution projection.
- Scheduler preparation has no cancellation endpoint. For an accepted active native turn, use the Thread's existing abort contract. Do not infer that aborting one turn stops the schedule.

## Operator surfaces

| Operation | HTTP | CLI |
| --- | --- | --- |
| List definitions | GET /api/automation/definitions | nexusctl automation list |
| Saved definition | GET /api/automation/definitions/:id | nexusctl automation get ID |
| Test saved trigger | POST /api/automation/definitions/:id/test | nexusctl automation test ID --expected-revision REV |
| History | GET /api/system/activity/runs?jobId=ID&beforeSeq=N&limit=30 | nexusctl automation runs --job-id ID --before-seq N --limit 30 |
| Detail | GET /api/system/activity/runs/:id | nexusctl automation run-detail RUN |
| Run now | POST /api/automation/definitions/:id/run | nexusctl automation run ID --expected-revision REV [--request-id UUID] [--reset-interval] |

`list` reads metadata without instructions or probe bodies. `get ID` reads the exact authorized definition, including its revision and registered probe. `get ID --definition-only` produces editable definition JSON. `test` requires the reviewed revision and is an explicit side-effecting operation. It executes only the paused, registered probe (up to 60 seconds), returning `status`, `matched` and `exitCode`; it does not dispatch an agent, create a Thread or modify schedule history. The probe itself may have side effects. A changed version, enabled definition, missing probe, ongoing claim or maintenance state is rejected.

The state-only pause/resume operation rejects stale revisions and running jobs. It preserves the definition and does not replay past occurrences. CLI and client operations use the same definition revision. Paired operators can create a schedule targeting an active Thread using its existing agent settings, and PATCH a saved agent schedule's name, timing, enabled state, prompt and existing probe condition; full PUT, executable probes, backend/work-target overrides, commands and event trigger authoring remain administrator-only. Automation is the sole definition-management API.

Use `nexus thread current` to resolve an exact existing Thread when registering a conversation-target schedule. Missing or ambiguous identity must not be inferred from the working directory.

History is workspace-scoped and newest-first with an exclusive sequence cursor, up to 100 entries per page. The same projection is used by Activity, run detail and the CLI. Activity includes bounded active/recent runs even if their definitions are removed. The operator can browse the complete recorded history in the Tasks sheet, including per-definition history. Mobile shows the observed native status separately from dispatch, and uses the existing Thread anchor navigation. Status reads do not fetch probe logs or send a new message.

### Manual acceptance and retry

Run Now preserves the next recurring occurrence, even if it falls due during the manual run. For an enabled `every` schedule, pass `--reset-interval` (HTTP `resetInterval: true`) to calculate the next occurrence from dispatch settlement using the usual success, skip or failure timing. Other schedules reject this option. One-shot disposition, probe baselines and safety pauses still apply.

Run Now accepts `{expectedRevision, clientRequestId}` and returns HTTP 202 with `{status:"queued", runId}`. The UUID is the Run ID. This acknowledges the original request; it does not report the current execution state. The CLI prints the UUID to stderr before submission. The shared SDK accepts `runAutomation(id, expectedRevision, clientRequestId)`. Older unkeyed requests still work, but cannot recover a lost response by replay. Probe tests do not use Run identities.

- If the response is lost or does not identify the requested Run, check Run history or `nexusctl automation run-detail UUID` first. Do not submit a new UUID blindly. Retrying the same retained request as the same authenticated actor returns its receipt even after the definition changes or is deleted. A different actor, definition, interval option or revision using that UUID receives HTTP 409 (`client_request_id_conflict`). This does not grant permission to start new runs.
- Desktop and Mobile keep an unconfirmed UUID per host, device, definition and revision in the session cache. **Retry same request** requires confirmation; there is no automatic replay. A retry can start the action if the original request never arrived. Inactive entries normally expire after 15 minutes and can be evicted sooner. Do not rely on recovery after cache eviction, disconnection or an app/window restart.
- Server-side replay protection lasts only while the execution record exists. Settled run metadata uses the configured operational/event-log retention age, in bounded batches; active scheduler work and exact running/unknown linked turns are retained. Retention never replays a run or removes logical Thread history. Native backend and device verification remains separate from source/integration tests.
