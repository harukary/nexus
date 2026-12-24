# nexus-ops failure catalog

## An automated run is `task_complete` but `last_agent_message:null`
- Treat it as an unresponsive end of the backend or session, not success. Follow `event_log` `cron` / `backend_forward` / `task_complete` / provider events and session history in time order and locate where it broke: acceptance, session start, tool execution, or final response.

## The continuation turn does not proceed after a task completes
- Compare the Thread snapshot, task status and log, goal state (held while `paused`), `conversation_backend_sessions`, and native turn events. Do not automatically resend input whose acceptance is unknown.

## Answers or attachments do not appear in a client
- Separate SQLite message ID, revision, and artifact references from the client sync cursor and authorization errors (if not stored in SQLite, check backend events and the projector).

## Typical OpenCode session symptoms
- **Stuck retrying `Free usage exceeded` / `subscribe to Go`**: check the Thread's current model setting (for example `opencode-go/...`) separately from the retry state of OpenCode `/session/status` left on the existing `backendSessionId`. If history must be kept, prefer recovering the same session over dropping the binding.
- **Duplicated past assistant output, missing child sessions, or pseudo tool text such as `<bash>`**: do not switch the Thread's configured OpenCode backend to another on your own. Use `opencode_backend_events` (`mode`, child `parentID`, presence of `permission.asked` / tool parts) and a minimal `opencode run` reproduction in a temporary directory to separate a CLI problem from a Nexus adapter contract problem.

## Principle for session and binding recovery
In failures involving conversation history, session binding, or an active goal or task, do not call a session reset or binding removal a "root fix"; distinguish it clearly, as a workaround that discards state, from recovering the same session.
