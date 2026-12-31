# Automation

Automation runs a user-defined action at a scheduled time or in reaction to a committed event. Definitions and their run history are owned by the selected Nexus host. The canonical administration API is `/api/automation/definitions`; the administrator CLI uses that API. Existing Cron and paired-client schedule views remain projections of schedule definitions.

Manual runs preserve recurring due times by default. See [manual execution and interval reset](scheduled-executions.md#manual-acceptance-and-retry).

## Resuming Bot work

When a Bot starts work and the agent in that work Thread schedules an `at` action back to the same Thread with `nexusctl automation create`, the resumed turn wakes the Bot’s Home on completion, failure or interruption. This also applies to chained one-shots and Task or Goal continuations. Steering a turn does not change who started it.

The CLI identifies the calling turn or managed Task. The Host resolves the requester from accepted sends and saves it with the job, then copies it to the scheduled run before dispatch. Deleting the job after acceptance leaves that evidence intact. Changing the target, timing, prompt or action options clears the association. Pausing and enabling preserve it. Paired devices cannot supply a caller. Operator starts, manual runs, repeating schedules and jobs without recorded attribution do not produce this wake. Automation ancestry for Event filtering is unchanged.

## Definitions

Schedule and Event are trigger kinds for one Automation definition store. Context Hooks are separate backend-native lifecycle packages; Automation is asynchronous, never published to native hook configuration, and cannot intercept native tool execution. A run records both its definition's trigger kind and its actual execution mode (scheduled, event, or manual).

The Event contract replaces the former Automation `hook` discriminant. Migration 041 preserves existing definition/run IDs, revision hashes, request keys, queue order, idle candidates, and immutable historical snapshots; historical snapshots are translated on read. New requests use `event`. Upgrade Host, CLI, Desktop and Mobile together before using the new Event UI; older clients may omit Event rows and are not compatible with the new discriminator.

A definition has a name, enabled state, trigger, optional filter, and action. For example:

```json
{
  "name": "Check changes",
  "enabled": false,
  "trigger": {
    "kind": "schedule",
    "schedule": {"kind": "every", "everySec": 3600},
    "deleteAfterRun": false
  },
  "action": {
    "kind": "agent",
    "target": {"kind": "dedicated"},
    "backend": "codex",
    "prompt": "Inspect current changes and report any important problems."
  }
}
```

Schedules support one-time, elapsed interval, hourly, anchored interval, daily and weekly execution. Timezone and next-run timing belong to the schedule, not the action.

### Event triggers

Replace the trigger and optionally add an event filter:

```json
{
  "trigger": {"kind": "event", "event": "turn.completed"},
  "filter": {"origins": ["human"], "projectIds": ["<project-id>"]}
}
```

Event triggers react asynchronously to canonical Thread, Turn and Task events across backends:

- `thread.created`: explicit operator creation of a new Thread, including a human-initiated Fork, Edit or Retry branch. It is committed with the child's initial project, title, AI settings and history boundary. Internal registrations, automatically created Threads and agent-originated creations or branches do not qualify. Backend/model may be configured selections rather than observed execution; no native turn is implied.
- `input.accepted`: a durable accepted input, including eligible steering inputs.
- `turn.started`: observed native turn start, not merely input acceptance.
- `turn.completed`, `turn.failed`, `turn.interrupted`: matching confirmed terminal transition. Unknown is not completion.
- `thread.idle`: the latest eligible accepted input has settled and the Thread has remained quiescent for the configured `idleSeconds` (1–86400). Specify that field only for this event, for example `{"kind":"event","event":"thread.idle","idleSeconds":300}`.
- `task.completed`: a managed Task with a confirmed successful terminal result (exit code zero). It carries the Task ID, launch-time source input/history boundary and recorded working directory. Launch, failed or cancelled results, completion notification delivery and direct automation Commands are not completion events.

Event filters may select `conversationIds`, `projectIds`, `backends` or `origins`. Origins default to human; bot is an explicit option. System/automated inputs and turns with automation ancestry are excluded. Task and Goal launch records capture the initiating execution of the current Thread execution. Nested Tasks (including managed Subagents) and agent Goals invoked within a managed Task bind to its exact active execution, rather than the newest Thread input. A reserved or uncertain newer input cannot be mistaken for a previous accepted human turn. Completion notifications and Goal continuations recover that captured causal origin and automation identity from the owning records. A Task rooted in automation does not cause Event-triggered runs even if a new human input arrived while it was running. A new independent human turn may qualify. Thread creation, send, steer, enqueue, queue-content edit and fork operations invoked through the Thread CLI carry the verified caller Thread or managed Task scope. The server resolves and persists that caller's automation ancestry; the client cannot supply a run ID. A queued input or a fork retry retains its original attribution even after the caller exits. Editing a queued input cannot remove existing automation ancestry. Unscoped operator operations are independent human inputs. Historical project selection uses the execution's stored work target, never a later Thread binding. For a Task, the actual launch cwd must be inside the recorded checkout to retain project attribution. Missing or historical unrecorded provenance is not inferred. These safeguards govern Nexus-managed execution; host administrators with unrestricted API/OS authority remain trusted.

A matching enabled definition reserves a run in the same transaction as a committed source transition. Idle definitions first persist a candidate for each latest eligible input. The runtime checks the current execution authority, accepted input identity, unsettled turns, reserved/uncertain dispatches, interactions, input queue, Tasks and Goals, and positively observes idle backend sessions (including compaction state). The quiet interval starts at the first valid observation; a changed history boundary or busy observation restarts it. The runtime samples due candidates at intervals of at most five seconds, subject to the scheduler tick and processing time. A newer input replaces or invalidates the candidate; only the unchanged boundary may enter the execution queue. A second check before dispatch prevents a stale idle observation from executing. Pending candidates survive a restart and their persisted quiet boundary is checked again before admission.

A definition never replays events from before its registration or enablement. A bounded FIFO queue (100 pending runs per definition) preserves distinct events; overflow is recorded as skipped. Idle observation candidates are separately bounded to 100 per definition. Edit, disable and removal invalidate pending runs and candidates. Deletion, archive, recovery-required state or irreversible closure of the source Thread prevents new source-dependent dispatch. Historical retired-context events cannot regain execution authority. Already dispatched actions remain independently observable. Event triggers do not block native tools or alter model requests.

The structured event includes exact workspace, source Thread, backend session and turn when present, accepted input or Task identity where applicable, history boundary, origin, model/effort when known and historical work target. A creation event can have no native session or turn. Unknown values remain null. It is supplied as data to the action. Manual execution of an Event trigger definition has no source event; it does not simulate or replay a historical event. Source-dependent actions cannot run manually without an event. Preview reports whether the action requires a source; concrete inherited settings and work targets are validated at execution.

### Agent action

Agent actions accept arbitrary multiline prompts, existing Thread targets (`kind: conversation`, `conversationId`), dedicated Threads, `new_each_run`, or a Nexus Bot (`kind: bot`, `botId`). A Bot target delivers the automation instruction (and any probe output, revisit metadata, or event payload as data) through the Bot's wake queue (`bot_wakes`) to its current Home Thread, preserving Home resets, Bot pause state, and `origin: "system"` loop prevention. While a Bot has three unread reports (replies to its own wakes), or nobody has looked at it for seven days, clock-only repeating runs without a due `revisitAt` are skipped (`bot_quiet`) and one notice says so; opening the Bot's Home ends the rest. Runs with a change condition, Event triggers, one-off schedules, manual runs, and an explicit due `revisitAt` bypass this rest.

For Bot targets, six automatic starts with an accepted wake or a recorded Decision result in the preceding 60 seconds pause that Automation on the next eligible start. Each run counts once. The guard applies to repeating schedules and Events before the probe. It records `skipped` with `bot_automation_burst`, skips remaining queued Events with `definition_paused`, and posts one system notice. Resume starts a fresh window. Manual runs and one-time schedules (`at`, with or without deletion) bypass the guard. A paused or deleted Bot still produces an explicit skip. An accepted Bot run records inbox admission. History shows queued delivery until the Home can take the wake. Bot settings PATCH rejects unknown keys with HTTP 400, including removed settings.

A Bot may register one kind of probe itself, `stdout_changed` (`nexus bot automation create --watch`, optionally with `--decision <prompt>` to add the [Decision filter](#decision-filter); both are set at creation); like any registered probe it runs unattended on the host, outside turn approvals. A Bot may also set, update, or clear a one-shot `revisitAt` timestamp (`revisitAtMs`, via `nexus bot automation create/update --revisit-at <iso-or-ms|clear>`) on any scheduled Automation: on the regular scheduled run at or after `revisitAt`, the run fires as an explicit re-evaluation even if the probe condition did not match, and `revisitAt` is atomically consumed (cleared to `null`) on acceptance to prevent loops. `revisitAt` stays within the Automation's existing schedule cadence, does not alter the definition revision hash, and cannot bypass `topic-key` deduplication, waiting-ask locks, 7-day dismissed-topic refusals, or operator pauses—separating work re-evaluation from notification repetition. A Bot run's history follows the wake to the Home turn that took it, with that turn's status and the number of reports it made (notices it raised, plus one for a reply that is not `<no_reply/>`). Bot targets use the Bot's own Home configuration and do not accept backend, model, reasoningEffort, or workTarget overrides.

For non-Bot Thread targets, specify backend, model and supported reasoningEffort to override normal provider selection. For an Event trigger, `backend: "inherit"` selects the backend recorded in the event; `model: "inherit"` and `reasoningEffort: "inherit"` select its recorded model and effort. Inheriting model or effort requires inheriting backend. Missing or unsupported inherited settings fail explicitly rather than substituting another model. Otherwise normal provider defaults apply.

For a new or dedicated Thread, optionally set `workTarget` to a registered project root and root-relative working directory. A new Thread per event-triggered run may use `workTarget: "source"` to select the event's recorded registered writable checkout. An existing Thread uses its own binding. A dedicated Thread cannot be silently moved to a different checkout. Backend configuration and native permission policy remain authoritative.

### Fork action

An Event trigger can run an agent in an isolated fork of the source Thread:

```json
{
  "name": "Review quiet conversation",
  "enabled": false,
  "trigger": {"kind": "event", "event": "thread.idle", "idleSeconds": 300},
  "action": {
    "kind": "agent",
    "target": {"kind": "fork"},
    "backend": "inherit",
    "model": "inherit",
    "prompt": "Review this conversation and identify useful improvements."
  }
}
```

A fork defaults to the source backend and owns the source Thread's work target; a conflicting target is rejected. The source must retain execution authority and its recorded target must still match. The existing Fork service uses the exact event history boundary, not the latest unrelated input. It uses native fork when the source session, boundary and backend capability permit and native idle is observed; otherwise it uses committed history with Context Handoff, including for Antigravity. Handoff is bounded and its fidelity is recorded on the child; it is not an exact native state copy. Idle events must still match the latest quiescent boundary. No action is appended to the source Thread. A native fork with unconfirmed outcome pauses the definition; it is not retried as a handoff. Run detail identifies the actual fork mode.

The configured prompt and structured event metadata are passed to the action. Event data is not an instruction to execute arbitrary source text.

### Command action

For a host shell action, replace the action with:

```json
{
  "kind": "command",
  "shell": "/bin/sh",
  "timeoutSec": 120,
  "workTarget": {"projectId": "<registered-project-id>", "rootId": "<registered-root-id>"},
  "script": "pnpm lint"
}
```

Discover roots with `nexusctl project worktrees` and the project API. The command target must resolve to a writable registered project root or authorized worktree. For Event triggers, `"workTarget": "source"` uses the historical work target recorded in the event. Missing, project-less, removed or non-writable source targets cannot start a source command; use an explicit registered target instead. The script executes in that directory with host OS authority using the existing Task runner; it is not contained by an agent sandbox. Execution metadata (automation ID, run ID, trigger and resolved work target) is JSON on stdin, not shell interpolation. The script and stdin are private run files. Task completion does not start an additional agent turn.

### Conditions

An optional filter can include `probe` (command, cwd, timeoutSec) and `condition` (`always`, `command_success`, `command_exit_code`, `stdout_contains`, `stdout_regex`, or `stdout_changed`). `stdout_changed` compares the SHA-256 hash of trimmed probe stdout against the last accepted run's hash and skips with zero model cost when unchanged, unless the scheduled Automation's `revisitAt` has been reached (`revisitAtMs <= now`). Probes execute before the action and can have side effects. A skipped condition does not launch the action. Event filters are available only for Event trigger definitions.

### Decision filter

`filter.decision` (`{"enabled": true, "prompt": "..."}`) adds one model judgment to a definition that has a probe: is this change worth starting the action? It is off by default, and it decides nothing else; notification, questions and follow-up stay with the action's agent.

Execution order:

1. The probe runs and the mechanical condition is evaluated. A mismatch skips the run and no model is called—unless a scheduled Automation's `revisitAt` is due (`revisitAtMs <= now`), in which case the run proceeds directly as an explicit re-evaluation without calling the Decision Model.
2. With the filter enabled and the Host's Decision Model configured, when the mechanical condition matched, the model receives the criterion, the previous and current probe stdout (at most 8 KiB together, keeping the start and end of long output) and the exit code. Probe output is passed as untrusted data, separate from the instructions, and no tools are offered. Without a registered API key or model, or with the Decision Model switched off, the mechanical condition alone decides.
3. `trigger: false` records `decisionStatus: "filtered"` and updates the baseline; it skips the run with `decision_filtered` unless `revisitAt` is also due, in which case the due revisit still wakes and consumes `revisitAt`. `trigger: true` starts the action with the returned reason and summary as data.

A configured call that fails (authentication, timeout, network, redirect, non-2xx, malformed answer or an unreadable settings file) starts nothing. The run is recorded as skipped with reason `decision_error` and a fixed error code in `decisionReason`, and any due `revisitAt` is left unconsumed. The change stays unjudged, so a recurring schedule judges it again at its ordinary cadence. A one-time schedule is disabled and an Event run is not retried. The `previous` output is the last one that was accepted or filtered. Each run records `decisionStatus` (`unconfigured`, `passed`, `filtered` or `error`) and `decisionReason`. `automation test` evaluates only the mechanical condition.

A rejected key (HTTP 401 or 403) would fail every run, so the Host switches that connection off and records `disabledReason: "auth_error"`. The rejected run itself is still `decision_error`; later runs use the mechanical condition alone. Saving a new API key or switching the model on again clears the reason, deleting the key returns to the no-key default, and switching to another connection uses that one. `test` never switches the model off. Some providers also answer 403 for a permission or policy refusal that a new key does not fix.

Failures are reported once, not per run: the switch-off once, and other errors when a definition starts failing (not again while its last judged run failed, or within six hours of a failure). A Bot definition raises a notice on that Bot, which carries its own push; any other definition sends an `automation.failed` push for the run, when Push is enrolled. Both cases write a `decision_model.auto_disabled` or `decision_model.call_failed` event log entry, and the switch-off also appears in system activity.

The Decision Model is a Host setting, shown under Providers in Desktop and Mobile:

| Route | Purpose |
| --- | --- |
| `GET /api/decision-model` | The active connection (`apiKeyConfigured`, a masked hint, `disabledReason`), `activeProfileId` and `profiles` |
| `PUT /api/decision-model` | Single-connection update of the active profile: `preset` (`openrouter`, `openai`, `gemini`, `custom`), optional `baseUrl`, `model`, `enabled`, optional `apiKey` |
| `POST /api/decision-model/profiles` | Add a connection: `preset`, optional `label`, `baseUrl`, `model`, `savedModels`, `apiKey` |
| `PATCH /api/decision-model/profiles/:id` | Change a connection; omitted fields are kept and `apiKey: null` removes the key |
| `DELETE /api/decision-model/profiles/:id` | Delete a connection. Deleting the active one leaves none active |
| `PUT /api/decision-model/active` | Switch with `profileId` and `model`, and/or turn the filter model on or off with `enabled` |
| `GET /api/decision-model/models` | List selectable model IDs for the active connection or `profileId` (`catalog` for Gemini Decisions API, `provider` via `GET {baseUrl}/models` for OpenAI-compatible endpoints) |
| `DELETE /api/decision-model/api-key` | Remove the active connection's key and return to mechanical filtering |
| `POST /api/decision-model/test` | One explicit call with a fixed sample; optional `profileId` |

The `gemini` preset targets the Gemini Decisions API (`https://generativelanguage.googleapis.com/v1beta/decisions`) using the `x-goog-api-key` header and `noul` scoring (`noul >= 0.5` triggers; its catalog is `gemini-decision-2` and `gemini-decision-1`). `openrouter`, `openai`, and other `custom` endpoints use OpenAI-compatible Chat Completions with JSON object responses. A `custom` URL pointing at the Gemini Decisions API endpoint uses the Decisions API contract. No default model is chosen; a model is required to register a key. Keys are stored only in `$NEXUS_HOME/secrets/decision-model.json` (mode `0600`), are never returned, and are stored or removed only over a direct loopback connection or a local HTTPS proxy. A file written by 0.1.x is read as one connection; once rewritten, a 0.1.x Host cannot read it. The provider URL must be HTTPS or loopback HTTP, redirects are refused, and changing the endpoint requires entering the key again. No environment variable overrides these settings. Model calls are billed by the provider, at most one per run that passes the mechanical condition.

## Agent/operator commands

```sh
nexusctl automation preview --json-file definition.json
nexusctl automation create --json-file definition.json
nexusctl automation list
nexusctl automation get <id>
nexusctl automation enable <id> --expected-revision <revision>
nexusctl automation update <id> --json-file definition.json --expected-revision <revision>
nexusctl automation test <id> --expected-revision <revision>
nexusctl automation run <id> --expected-revision <revision>
nexusctl automation runs --job-id <id>
nexusctl automation run-detail <run-id>
nexusctl automation disable <id> --expected-revision <revision>
nexusctl automation delete <id> --expected-revision <revision>
```

Use `--json-file -` to read the definition from stdin. Preview validates without running an agent or command. `test` runs a registered probe on a disabled definition; `run` executes the real action even if automatic dispatch is disabled. Both require the inspected revision. Creation and enablement of persistent automatic work require user authorization. Compact lists omit prompt/script bodies; explicitly requested detail includes them. Creating or editing arbitrary definitions, inspecting and operating Command definitions or Event triggers with shell probes, and reading full run snapshots require host administrator authority. Paired operators can inspect metadata for all definitions and use revision-checked lifecycle controls for registered Agent definitions that do not add new host-command authority. Existing ordinary schedules retain their restricted editing and registered-probe operations. The canonical definition response includes per-actor permissions; restricted bodies are omitted. In Mobile, Home → Automation lists Definitions with All / Schedule / Event filters, opens their detail and retained Runs, and links to the execution Thread or Task. Advanced authoring remains an agent/CLI operation. Do not place secrets in prompts, scripts or event output.

## Execution evidence

The run receipt distinguishes queued, preparation, skipped, accepted, failure and uncertain dispatch. An accepted dispatch does not mean the action succeeded: inspect `actionStatus`, the exact linked Thread turn, or the linked Task's logs/result. A definition cannot start another action while its linked Task or current Agent turn is running or unresolved. A retained run carries the exact definition revision and snapshot at reservation time. Administrator `run-detail` returns the snapshot and source event where present; shared activity views omit prompts, scripts and the full event envelope. Historical runs without a recorded snapshot return an unknown snapshot.

Task cancellation uses the existing runner ownership contract; timeouts terminate the owned process group on supported POSIX hosts. The terminal transaction settles the exact send or Task receipt first and derives the next occurrence and definition disposition from that settled outcome. A caller error after durable acceptance does not trigger a failure retry. Uncertain dispatch pauses the definition rather than automatically replaying side effects. A run survives removal of its definition. Existing schedule timing and IDs are preserved by migration. Before upgrading an installation that still has the former built-in review state, take a private, consistent SQLite backup (including committed WAL changes). The retirement migration removes the built-in definition and obsolete review-specific tables, retains ordinary Threads and run receipts, and does not create replacement automations. Existing user-authored Context files are not deleted. Keep the backup outside the product repository if historical review records are needed.
