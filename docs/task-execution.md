# Background and Subagent execution management

Background commands and managed Subagents share the existing Task record, detached runner and reconciliation path. An accepted Task is not a completed parent Thread or Goal.

The host's operator projection exposes the retained Task ID, observed status, timestamps and terminal duration, exit code, safe failure code, existing parent Thread and Goal link, and (for managed Subagents) exact selected definition/model/settings, recorded parent generation and project. It does not return raw command arguments, absolute work paths, request hashes, worker instructions or native stderr. Generic background tasks do not claim a historical project binding from the current Thread. Scheduled definitions and scheduled runs have separate lifetimes.

Ordinary Task creation accepts a client-owned UUID as clientRequestId and reserves that Task ID before spawning. The retained request hash binds the request to its actor and input. Repeating the exact retained request returns its receipt; changed input is a conflict. A missing receipt after retention is not proof of non-execution. The CLI sends the caller's cwd unless overridden; the API resolves an omitted cwd from the Thread target for identified requests. Legacy requests without an ID retain the old fallback.

The activity endpoint lists active and recent Tasks, scoped to the operator workspace. GET /api/system/activity/tasks provides bounded history (limit 1–100, exclusive beforeCreatedAt and beforeId cursor pair), ordered by creation time and ID. The Mobile history opens the same detail and log sheet. Task results are the normalized exit/status/timestamps and bounded managed log; arbitrary files created by a command are not registered Task artifacts. Links to logical Thread results use the existing authorized Thread viewer and exact task-finished receipt anchor when available; do not attribute every attachment or arbitrary cwd file to a Task. Both detail and bounded log access use the same Task execution service. Raw logs are loaded only by explicit request. The managed log must match the Task's exact filename in the configured anchored log root, and must be a regular, single-link file; symlinks, hardlinks and special files are rejected. Reads are limited to 1 MiB and the requested recent lines. Responses are no-store. Mobile keeps revealed raw logs only in transient sheet state, aborts outstanding requests and clears content on hide, close, background, unavailable status or host change; no automatic log polling or query/persistent cache. The existing administrator-only raw Task routes remain for legacy CLI use; log reads share the same managed path validation.

## Authorization boundary

An ordinary background Task runs under the Host OS account, not inside the caller's provider sandbox. The local Gateway authentication and Thread ownership check identify the request target; they do not establish that a native provider granted permission for the detached command. Native network permission is not authorization for arbitrary Host execution. An agent must not use Tasks as an alternative route for an operation denied by its provider or the operator. Missing permission is a blocker, not a reason to change sandbox settings or select another backend.

The supported agent CLI submits new Tasks to the capability-checked agent creation route. It admits only an exact, current running native turn observed with unrestricted execution and no approval requirement (see the conditions per provider below). A changed working target or requested privilege increase cannot establish authority. Native-controlled, unverified, unresolved/denied approval and nested execution contexts do not admit new detached Tasks; the same retained request and fingerprint may still replay its existing receipt. A refusal returns `task_delegation_unavailable` with the mode and a message naming the settings an operator would have to change. Use the provider's native tools within their granted permissions instead. No native approval is converted into a detached Task grant.

| Provider | `direct` for the exact active turn | `native_controlled` |
|---|---|---|
| Codex | effective `dangerFullAccess` and approvals `never` | any other effective policy |
| Claude Code | its own top-level init/status event reports `bypassPermissions`, and no user, project or managed settings file enables the shell sandbox | a restrictive permission mode, a permission request, or an enabled shell sandbox |
| Antigravity | the live ACP process was launched with `--dangerously-skip-permissions` and without `--sandbox` | a sandboxed launch or a native permission request |
| OpenCode | the permissions OpenCode itself resolved for the session's agent and directory allow `shell`, `edit` and `external_directory` for every resource, with no later exception for those actions | a root `permission.asked` event |

Everything else is `unverified`, including unreadable settings or an unanswered permission query. Restrictive evidence lasts for the whole turn: an answered prompt or a later mode change does not lift it. The evidence describes the turn's general policy, not each command. Individual Claude deny and ask rules, and OpenCode rules for other actions such as reading `.env` files, apply to the provider's own tools and are not enforced inside a detached Task.

The administrator Task interface is still trusted Host administration. It does not provide a separate per-command approval receipt or isolate callers holding the same administrator credential. A provider-independent isolation guarantee would require a separate authenticated execution identity and an operator decision bound to the exact command, working target, request and Thread. Existing operator-owned Automation definitions and managed worker policies have distinct authorization contracts. Do not switch execution routes after a denial.

Before submission the CLI verifies the current Thread against the local Gateway. A failure reports `thread_preflight` and `not_sent`, which means this invocation did not send a creation request; it says nothing about any earlier invocation using that request ID. A later transport failure after the POST remains delivery-uncertain. Do not automatically resubmit or bypass either failure. If a blocked Goal cannot be updated through its authorized route, report the reason and request an operator pause.

## Cancellation

New POSIX runners create a dedicated child process group and publish a ready marker in their private run directory. The operator can request cancellation only for an active Task with that protocol and no observed result. The host writes one exclusive marker; it never sends signals to a stored PID and accepts no caller-supplied PID, signal or command. Repeating the request returns the original durable marker, including after completion. A legacy runner without the protocol cannot be cancelled via this API.

The runner observes the request and sends SIGTERM once to its own child group while the child has no observed exit. It does not escalate to SIGKILL. The result is terminal only when the owned command closes or existing reconciliation observes runner failure. A matching observed SIGTERM after successful signalling yields `task_cancelled` (the existing persisted failed Task status with a distinct safe outcome code); a natural success or other failure remains its actual outcome. A request may remain pending when the process ignores the signal or the runner becomes unavailable. Cancellation is not a guarantee of termination of every descendant (in particular processes that escape the owned group). The operator request does not pause or cancel the parent Thread or Goal; existing completion notifications explicitly tell the parent not to automatically retry cancelled work. The marker and retained result survive daemon restart and are removed by ordinary Task retention.

## Operations

| Operation | HTTP | CLI |
| --- | --- | --- |
| List executions | GET /api/system/activity/tasks?status=STATUS | nexus task list --status STATUS |
| Inspect execution | GET /api/system/activity/tasks/:id | nexus task status ID |
| Explicit bounded wait | Repeated GET of the same status | nexus task wait ID --timeout N |
| Read log | GET /api/system/activity/tasks/:id/logs?tail=N (1–500) | nexus task logs ID --tail N (administrator, up to 2000 lines) |
| Request cancellation | POST /api/system/activity/tasks/:id/cancel with {} | nexus task cancel ID |

The cancellation response is HTTP 202 and `{status:"requested",task:...}`; the task's observed status, failure code and cancellation timestamp distinguish request from termination. A missing Task returns 404, unsupported cancellation returns 409. Mobile presents a confirmation before requesting cancellation and rereads the host's current state; it does not optimistically mark the task finished. Host and device scope are kept in all detail query keys.
