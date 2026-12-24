# nexus CLI input and output contract

## Summary

The default stdout of `nexus` is a compact form designed per command.
There is no shared output parser or post-processing wrapper. Each command selects only the identifiers, state, results, and failure information its use needs.

## Users and execution paths

Use `nexusctl <command>` for host settings, authentication, pairing, and operations. Execution tools for agents are grouped under `nexus <tool>`. A tool name grants no permission; both share the existing feature settings, Thread resolution, approvals, exit codes, and standard I/O contracts.

| Tool | For agents | For users |
|---|---|---|
| Goal | `nexus goal get/create/update` use the agent API. Updates are limited to complete / blocked | `nexusctl goal show/start/pause/resume/complete/block/cancel/tasks` |
| Tasks and delegation | `nexus task`, `nexus subagent` | saving and deleting definitions is `nexusctl subagents` |
| Operations | `nexus browser`, `nexus computer`, `nexus mobile` | profile management is `nexusctl browser`, QA device pairing `nexusctl mobile pair`, client connection `nexusctl pair` |

Execution tools are called only through `nexus`. Old forms are rejected with exit code 2. Managed child processes use the inherited pair of `NEXUS_HOME` and `NEXUS_REPO_ROOT`, so the target does not change even if the login shell picks another installation's PATH wrapper. Incomplete values or a combination with another installation's managed release are refused. A normal standalone call uses the wrapper's default installation. Static help needs no temporary file writes.

## Common rules

- Successful results go to stdout; diagnostics and errors to stderr.
- JSON defaults to one line without indentation. `--pretty` only formats the same JSON.
- High-volume reads limit count, characters, and depth by default. `--full` returns the original payload where supported.
- `--full` requests detail and can be combined with `--pretty`. Lightweight Thread and Project reads are projected on the server without fetching unneeded history bodies or Git state.
- Transport failures and unknown acceptance on the common HTTP transport return exit code 3 with a structured error on stderr. HTTP rejections and execution failures are 1. Local input errors detected for Thread, Project, Task, Goal, Automation, Subagent, Context definitions, Host, Provider, and Settings are 2, as are duplicate or invalid flags from the common argument parser. A generated request ID is printed to stderr before a side-effecting request is sent. Do not issue a new ID to recover the same request.
- Commands whose result is the body or stream itself, such as `logs`, `run`, `nexus subagent run --no-thread`, and `history render`, do not drop the body by default.
- Tools using the common `parseArgs` accept `--name value`, `--name=value`, and boolean flags without values. Hand-written paths such as `config`, `goal`, and `subagents` follow each command's usage.
- The meaning of positional arguments is fixed per command. There is no guessing of ambiguous values and no silent fallback.

## Per-command contract

### Daemon / core

| Command | Default stdout | Detail and exceptions |
| --- | --- | --- |
| `status`, `ensure`, `daemon-status` | one `key=value` line with installed/running/status/runtime | runtime detail is in `paths`, logs in `logs` |
| `daemon-install`, `daemon-uninstall`, `stop`, `daemon-stop` | one line of status and label/runtime | setup helper output is not leaked |
| `restart`, `restart-request` | a small approval request result | restart output is in `logs` |
| `compact` | one completion status line | SQLite processing stays in internal logs |
| `paths` | compact JSON of runtime/home/port/sqlite | paths are not abbreviated |
| `logs`, `daemon-logs` | log tail | the body is the result, so it is not compressed |
| `run` | development server stream | the stream is not converted to JSON |

### Config / settings / Skills

- `config show` prints a summary of version, server, security, backend, feature, Skill, and retention. The whole configuration is `config show --full`.
- `config effective` summarizes sources and enabled features and Skills. The full report is `--full`.
- `config features` and `config skills` print counts and enabled/disabled names by default. Registry records and Skill details are `--full`.
- `config get` prints the value at the path; `config set`, `feature-*`, and `skill-*` print only status, path, and the changed target.
- `settings` returns small settings as one line of JSON. `automation list` returns definition identifiers, triggers, action metadata, state, and run times. Instruction bodies and probe commands come from `automation get ID`.
- `settings set runtime` changes only model, web-search-mode, and cwd-policy. Change approval policy with `backends permissions --backend codex` with a revision and confirmation. `approvalPolicy` from `settings get runtime` is the saved value; use Provider permissions for the effective native value.
- `settings get codex-config` keeps effective settings by default while shortening deep arrays, huge strings, and environment values. Only environment variable names are printed. The complete Codex payload is `--full`.
- `settings diff` prints changed and the change list by default; the report with before/after/next is `--full`.
- `skills list`, `skills reload`, and `skills audit` summarize counts, origin/scope, unmanaged, shadowed, errors, and warnings. Structural audit detail is `--full`.
- `context shared` returns the managed catalog and revision from the common API. `skills set|enable|disable` returns the exact shared Skill's mode, revision, and saved/published/runtime. A failed runtime reload is not reported as success. `--full` is the whole API response. These mode changes are host-wide, not per cwd.
- `context prompts`/`prompt`/`prompt-save`/`prompt-delete` and `nexusctl subagents definitions`/`definition`/`definition-save`/`definition-delete` return the common Context API JSON. Scope and repository project/root IDs are explicit. Saving takes `--stdin` JSON with expectedRevision (null for new). Deleting requires revision and confirmation. Detail and save can include private bodies. When the result is unknown, refetch the source revision.
- `context publish`/`check`/`audit` print compact JSON with status, counts, composition, and failures. The line-by-line checks and child audit detail are `--full`.
- `context migrate` prints action and conflict counts with a bounded conflict summary. The complete report is `--full`.

### External integrations

- `notion` and `revenuecat` status/login print small state, authentication, and endpoint results.
- `list-tools`, search, and page/tool calls recursively shorten MCP results by default, with limits on strings, arrays, and deep objects. The complete MCP result is `--full`.
- Tool input is `--input-json <object>`. Input JSON is never summarized before sending.
- `bitwarden` prints short human-readable repo/mapping/check output. `--json` is structured, `--pretty` formats, and sync subprocess stdout/stderr appears only with `--verbose`. Secret values are never printed.

### Thread

`nexus thread` uses the gateway's common Thread API. Reads follow the API page size and cursor. All results are one line of JSON (`--pretty` formats). Targets are Nexus Thread IDs, not native session IDs. `current` as `<id>` targets the Thread resolved the same way as the `current` command.

- `current`: verifies an explicitly given Thread ID or a unique native session with the authenticated local gateway and returns the Nexus Thread ID on one line. `--json` returns `conversationId`, `title`, `attrRevision`, `projectId`. It shares the resolution contract with Task, Goal, and Browser. There is no cwd guessing, direct SQLite read, or fallback to unverified IDs.
- `list`: returns `conversationId`, `title`, `projectId`, `updatedAt`, `activity`, `attrRevision`, `pinned`, `archivedAt`, and `nextCursor`, excluding internal `system:*` Threads (API `includeSystem=false`). `--include-system` includes them; `--full` returns the API page as is.
- `rename <id> <title>`: reads the current `attrRevision` once and updates only the title. A mismatch from concurrent update is returned as the API conflict error and not retried.
- `show <id>` returns lightweight state, `snapshot <id>` a synchronous snapshot without bodies. `--full` adds detail. Get bodies with `messages <id> --last N` or `--after ID`. branches/interactions/interaction-history/settings use the matching read APIs.
- `create --title TITLE [--project ID] [--request-id ID]` creates a Thread; check acceptance with `create-receipt ID`. The same request does not recreate a Thread after deletion. Structured operations use `--input-json` or `--json-file PATH` (`-` is stdin). Updates and deletes pass the `expectedRevision` you read.
- `completions <id> --kind file|context|subagent [--query <text>]`: file, Skill/Prompt, and subagent candidates for the Thread's working location and backend. Pass a Context or subagent candidate's `reference` straight into the `invocations` array. A revision mismatch or disabled definition is refused before sending. A subagent is a named definition or an explicit model, sharing the managed launcher's pre-run checks. The parent agent decides the scope and calls `nexus subagent dispatch`, so send acceptance and worker acceptance and completion are separate states.
- `send|steer|enqueue <id> TEXT` or `--stdin` sends simple input. A request ID is generated, or set with `--request-id ID`. Structured input sets `clientRequestId`. Check a send with `receipt <id> ID` and a queue with `queue-request <id> ID`. Fork specifies a finalized boundary and intent.
- `abort <id> <turnId>`, `resolve <id> <interactionId> --input-json <object>`: operate on the exact turn or request.
- `fork <id> --input-json <object>` creates an independent Thread from finalized history. Use `intent:{kind:"fork"}` when unrecoverable. Use `create` for a new context. To archive and give up execution authority, `patch` with `archived:true,abandonExecution:true,expectedRevision`.
- `goal <id> --input-json <object>`: passes action, objective, and so on to the Goal API.

See `nexus thread --help`. After a failed send or branch, query state instead of rerunning with a new request ID.

### Project / Worktree

`nexusctl project list [--q QUERY] [--full]` returns registered Projects without inspecting Git state by default; `--full` includes it. `nexusctl project roots <projectId>` lists allowed roots and `nexusctl project worktrees <projectId>` checkout state, revision, and allowed operations. Thread creation and fork accept `target:{rootId,workingDirectory?}` in input JSON, with a working directory relative to the root. For No project creation and fork, an absolute path inside the host's allowed roots can be given as `cwd`; no Project is registered. A fork without a target inherits the original location.

- `worktree-create <projectId> --input-json <object>`: `requestId,folderName,branch,createBranch`. A new branch starts from the main checkout's HEAD.
- `worktree-remove <projectId> <rootId> --input-json <object>`: the `expectedRevision` you read, `requestId`, and explicit `confirm:true`.
- `worktree-receipt <projectId> <requestId>`: reads the acceptance record (running, succeeded, failed, interrupted). If you did not receive the result, query instead of rerunning with a new ID.

All requests go to the common API. The existing `list` / `add` print text by default and JSON with `--json`. Worktree operations and root queries return JSON. See `nexusctl project --help`.

### History / recall

- `history render --conversation-id <id>` prints Thread bodies in order: by default up to 200 messages with 240 characters each; `--full` up to 5,000 messages without truncation.
- `history search` prints hit time, logical Thread ID, kind, phase, and body: by default up to 100 hits with 240 characters; `--full` up to 1,000 hits without truncation.
- `history rollout` prints time and event type; `--full` adds the payload.
- `history jsonl-render` converts JSONL bodies to text: by default 200 lines with 240 characters; `--full` 10,000 lines without truncation.
- `recall import` prints source and chunk counts, changed and deleted source counts, and the database path. `recall search/recent/context` keep chunk id, body or excerpt, time, role, conversation/thread, and provenance, limiting bodies to 240 characters. Search results keep explicit annotations. The complete result is `--full`.

### Browser / mobile / computer

- `browser profile list|status|login|stop|remove` returns named Chrome profiles' `id`, `status`, `activeSessions`, and error codes as needed on one line. It prints no debugging endpoint, PID, storage location, or guess about login state. See [Browser profiles](browser-profiles.md).
- `browser status` returns owned session, profile, phase, owned Target IDs and count, and daemon state, without PIDs, endpoints, or authentication guesses.
- Page operations return `success`, `session`, and `data` on one line. `tab list` shows only owned targets, `snapshot` upstream refs and observations, `get` the requested observation, `batch` results per index. Failures are structured errors. URL query and fragment, echoed input values, and upstream launch information are omitted. Output size is limited.
- `screenshot` / `download` return the artifact path and bytes. `upload` returns the applied result, file count, and bytes, never file contents. `recover` observes the recorded binding and does not resend the previous operation. `doctor` checks only the pinned dependency.
- `mobile list-devices` returns backend, device ID, name, platform, type, state. A physical iPhone with standalone `roamrunctl` is `configured` from stored pairing; being online is not inferred. `mobile screenshot` returns the image path, size, and a short-lived `lookId`, never base64 on stdout. `mobile tap/swipe/type` on a physical iPhone require that `lookId`. `doctor` reports dependencies and the selected device's configuration without starting authentication or screen operations. `setup` prints an install plan; `--install true` installs missing tools. `slim` / `restore` change one Simulator's settings and return a verification result. `measure` and `doctor --slim true` are read-only. Apps are named with `--package`. Output is JSON except the owner's interactive `pair` and help; `--pretty true` formats it.
- `computer` keeps window pid/window id/title/bounds/focus, app bundle/name/path, element index/role/title/value/bounds. Up to 100 windows or apps and 120 elements. `--full` is the driver payload.
- Screenshot commands always keep the artifact path, bytes, and target/device. Image data is never embedded in stdout.

### Channel / task / goal

- `task run` uses the current Thread and caller cwd and returns acceptance with a Task ID equal to the request UUID. `--cwd` and `--request-id` can be given. A retained identical request is not rerun. `task list [--status STATUS]` and `task status ID` are the same safe state projection Mobile uses; administrator detail is `--full`. `task wait ID --timeout N` is an explicit wait; timing out does not request a stop. `task logs` prints the log.
- `automation list|get ID` returns definitions and revisions. `get ID --definition-only` is JSON for editing. Update, enable, disable, delete, test, and run take the revision you read. test runs the registered probe. run returns acceptance with a Run ID equal to the request UUID.
- `automation runs [--job-id ID] [--before-seq N] [--limit N]` and `automation run-detail RUN` show execution history. Automations manage schedule and event triggers together. Native Hooks are a separate Context feature. See [Scheduled executions](scheduled-executions.md).
- `host events` returns the authenticated host's event log as time, source, eventType, id, workspaceId only (default 50, max 500, filterable). No raw payload.
- `host status` / `host devices` read the connected host's running revision, maintenance state, power state, and devices. Update check, update to an explicit SHA, normal and forced restart, revisioned power settings, and confirmed revocation use the common Host API. Acceptance and completion are distinct. The local-only `host recovery-status` returns selection, recovery, and retention state even when HTTP is down. `host recover retry|rollback --confirm true` targets only a stopped registered host, verifies the database and ownership, and returns the selection result. Confirm startup separately with `nexusctl ensure`. See [Host management](host-management.md).
- When the Thread owner check of `task run` fails, stderr shows `error`, `stage: "thread_preflight"`, `submission: "not_sent"`, the request ID, and the stop reason, and the create API is not called. `HOST_UNAVAILABLE` is exit code 3; other owner check refusals are 1. This says nothing about acceptance of earlier calls. Transport failures after sending are distinct, as `request_delivery_unconfirmed`.
- `task inspect <task-id>` returns the same safe execution information as Mobile. `task cancel <task-id>` accepts a stop request to the runner and does not treat it as finished. There is no operation that takes a stored PID or an arbitrary signal. See [Task execution](task-execution.md).
- `nexusctl goal` and `nexus goal` keep status, conversation and goal id, goal state, objective, budget, and error. Explanatory messages are limited to 2,000 characters; the whole response is `--full`.
- `nexus subagent models` prints machine-readable TSV; `resolve` and `doctor` key=value. The result of `nexus subagent run` is the worker's body or task acceptance, so worker output is not compressed again.
- `nexusctl subagents definitions --scope shared|repo`, `definition <name> --scope common|user|repo` (`--projectId` and `--rootId` required for repository scope) return the management API JSON. `nexus subagent dispatch <thread-id|current> --agent NAME --scope SCOPE --prompt TEXT` or `--model BACKEND:MODEL --prompt TEXT` (structured input with `--json-file` / `--input-json`), and `receipt <thread-id> <task-id>` return the management API JSON. dispatch takes a UUID, the definition's scope and revision or explicit model settings, and an objective. Acceptance and completion are distinct; the same UUID is only for checking the receipt of the same request.

## Usage

```sh
# default: short one-line JSON
nexusctl config show
nexus browser snapshot -i -c

# formatting only
nexusctl settings get codex-config --pretty

# without truncation
nexusctl config show --full --pretty
nexus notion get-page --page-id <id> --full
nexusctl context check --full

# bodies and streams keep their own format
nexus history render --conversation-id <id>
nexus task logs <task-id> --tail 120
```

## Audit decisions

- Removing indentation alone saves few tokens, so Skills, history, MCP, DOM/AX trees, and device, window, and message payloads have per-use projections and limits.
- id, status, role, time, target, artifact path, error, and provenance are needed for follow-up, rerun, and diagnosis and are not removed.
- HTML, raw driver state, deep MCP descriptions, and duplicated subprocess output are excluded by default.
- Each implementation handles `--full` and `--pretty` itself. Without a shared output parser, different meanings such as Browser nodes and History bodies are not forced into one compression rule.
