# Native lifecycle Hook packages

Hooks are Context packages invoked by a native agent harness. Automation Definitions and Runs are asynchronous Nexus-owned records and cannot intercept native tool execution. No additional agent loop or synchronous Host HTTP request is used to execute a Hook.

## Source and package format

- Common: the product repository's `global/hooks/<name>/`.
- User: `${NEXUS_CONTEXT_HOME}/user/hooks/<name>/`.
- Project: the authorized registered Git checkout's `.agents/hooks/<name>/`.

The package directory is the identity within its scope. Project identity additionally binds the registered project, checkout path and physical directory identity. A replaced checkout (including same-path recreation) requires new approval; existing path-only Project approvals cannot authorize it. A package contains `hook.json` and local scripts/resources.

```json
{
  "name": "check-tool",
  "description": "Check a tool invocation",
  "event": "PreToolUse",
  "command": "node",
  "args": ["./check.mjs"],
  "backends": ["codex", "claude"],
  "timeoutSeconds": 5
}
```

The source schema permits PreToolUse and PostToolUse, node/sh/bash and a required package-local script as the first argument. Arguments are literal, not shell expressions. Package inspection does not execute scripts or install dependencies. Symbolic links, hardlinks, special files, sensitive resource paths, invalid manifests and oversized packages are rejected. The digest covers every resource name and exact bytes.

## Review, approval, enablement and publication

Approval binds the exact package ID, resource digest and selected backends in a Host-private registry. It starts disabled. Backend enablement creates a fresh activation token; publication is a separate explicit operation. Disabling or revoking invalidates existing cached commands immediately for new admissions. A changed or missing source cannot execute under its old digest. An already-admitted process is not rolled back.

```sh
nexusctl hooks list --pretty
nexusctl hooks check --pretty
nexusctl hooks list --projectId PROJECT --rootId ROOT --pretty
nexusctl hooks show ID --pretty
nexusctl hooks source ID --pretty
nexusctl hooks approve ID --expected-revision REV --expected-digest DIGEST --backends codex,claude --confirm true
nexusctl hooks enable ID --backend claude --expected-revision REV --confirm true
nexusctl hooks publish --expected-revision REV --confirm true
nexusctl hooks disable ID --backend claude --expected-revision REV --confirm true
nexusctl hooks revoke ID --expected-revision REV --confirm true
```

Use the current revision returned by the catalog or mutation. For Project scope, supply both registered project and checkout IDs to list, show, source, approve, enable/disable and publish. Revocation works even if the source is removed. Publish the selected scope to reconcile old registrations, including removal of owned entries on a disabled backend; it does not enable or modify other scopes. The administrator-only read-only `hooks check` command detects source validation errors, configuration drift, and obsolete registrations even after source deletion. It reports configuration evidence only and returns a nonzero exit status if reconciliation is needed. A partial publish failure also returns a nonzero exit status. Ordinary Context startup/publication does not automatically publish executable Hook registrations. The explicit `nexusctl context publish --hooks --expected-revision REV --confirm true` and `nexusctl context check --hooks` select the Hook surface and delegate to the same authenticated scoped Host operations as `nexusctl hooks publish|check`. Hook publication and check also enforce common-source Git cleanliness. Existing native hooks and unrelated settings remain unmanaged and are preserved. A changed managed registration results in a conflict, not automatic adoption.

Desktop and Mobile **Publish all** reconcile every Hook in Home (Common and User) or the selected Project checkout, even from a package detail. After a partial failure, compatible Hosts offer an explicit retry of only the failed backends within that same scope. A retry still reconciles **all** packages on those backends, using current sources, approvals and activations. It never replays old source, grants approval, or falls back to publishing every backend. A changed source needs fresh review; a stale cached registration cannot run while its source differs. Publish all separately to remove obsolete registrations on other backends. Registration does not confirm native trust, reload or execution; use a new session if required.

Review every resource before approving. Hooks are trusted code that may run with Host OS privileges, not necessarily the agent tool sandbox. Do not embed credentials in package source. The administrator can inspect source and manage approval, enablement and publication through the Host API/CLI. Desktop and Mobile Context > Hooks show metadata and backend state by default. A paired operator can request temporary management access for the selected Host and Context. The Host administrator inspects the requesting device and scope using `nexusctl hooks access-list --pretty`, then explicitly approves the request with `nexusctl hooks access-approve REQUEST_ID --confirm true`. Pending requests and granted access each expire after five minutes. The administrator can revoke access with `nexusctl hooks access-revoke REQUEST_ID --confirm true`; the operator can lock management from the client. Grants are in-memory, bound to the authenticated device and scope, and do not change its pairing role or authorize other API routes.

While management access is granted, clients can create a User or Project package and inspect or edit existing UTF-8 resources. The initial package contains a manifest and local Node.js script; other interpreter/argument settings can be changed in the manifest. Common source is read-only. Editing uses guarded filesystem operations, a root token, the package digest and a file revision; conflicting writes are rejected. Creation and editing never approve, enable, execute or publish a Hook. Source changes invalidate prior executable approval. The user must inspect the new digest, explicitly approve the intended backends, enable and publish separately.

## Native publication and capability

| Backend | Projection | Portable events implemented | Native execution evidence |
| --- | --- | --- | --- |
| Codex | Nexus-owned CODEX_HOME/hooks.json | PreToolUse, PostToolUse (including unsuccessful commands) | Native CLI/local model fixture |
| Claude Code | Nexus-owned CLAUDE_CONFIG_DIR/settings.json hooks section | PreToolUse, success-only PostToolUse | Native CLI/local model fixture: allow and deny |
| Antigravity | Host-owned named group in `<nexusHome>/.gemini/config/hooks.json` | PreToolUse, PostToolUse (native outcome) | Actual Nexus ACP adapter and headless CLI/local model fixtures; unmarked and wrong-host launches skipped |
| OpenCode v2 | Nexus-owned OPENCODE_HOME/plugins/nexus-native-hooks.js | PreToolUse, success-only PostToolUse | Native CLI/local model fixture: allow and deny |

The projections require a supported macOS/Linux Host. Each backend uses an isolated configuration directory under Nexus home. Antigravity writes only its Host-specific named group. For a Host with an existing group in the legacy directory, follow the [offline migration](backend-harness-contract.md#migrating-an-existing-antigravity-host). Its generated commands run the Nexus package only when the process has the matching Nexus launch marker. Nexus passes that marker to its ACP session launcher and managed headless worker launcher; ordinary unmarked launches and other Hosts return no opinion without running the package. This marker is launch routing, not a security boundary against the same OS user or descendants of a marked process. Native authentication, unmanaged hooks and the existing Skills/MCP plugin are not changed. OpenCode uses the v2 execute.before and execute.after events, accepts completed tool executions only for PostToolUse, and resolves the actual native session directory rather than the plugin instance directory. Codex emits PostToolUse after supported tools produce output, including commands that exit nonzero. It does not guarantee a uniform structured success indicator for all tools. The implementation does not change the native trust records, sandbox, feature flags or approval policy. Native registration read-back and snapshot verification produce a published state; runtime remains unverified. Native sessions may need to reload their own configuration or start a new session. No automatic Host restart or runtime reload occurs.

Publication creates a private byte snapshot and native command registration for each enabled, digest-approved binding. The registration is reconciled against a private ownership ledger. Atomic replacement and the pending publication record distinguish the old and new configuration after an interrupted write. Publication cannot overwrite an unrecognized owned entry. A registered command points to its exact activation token and snapshot.

Every invocation validates the current approval and source digest, the committed publication ledger, the snapshot and the native event payload. During journaled publication only bindings present on both sides remain executable; removing a binding fences cached commands even if the approval remains. Approval and publication use private SQLite transaction locks released by process exit, including a killed publisher. All writers sharing the native Antigravity file must use the same lock protocol. Project execution requires a still-registered writable Git checkout and an actual event cwd belonging to that exact Git root; nested repositories and other worktrees do not inherit project hooks. The package runs with its snapshot directory as working directory. The native cwd is supplied as input. The child receives a restricted environment with system PATH and the pinned Node interpreter location, not inherited provider/MCP/daemon credentials. Input and output are bounded; timeout terminates the child process group. No sensitive event payload is written by Nexus to the approval ledger or diagnostics.

## Portable result contract

The normalized JSON input includes backend, hook_event_name, session_id, cwd, tool_name, tool_use_id, tool_input and tool_response when supplied by the native event. Missing native fields are not fabricated. Tool names and payloads are backend-native. PostToolUse means a native post-execution event, not universal successful execution. `tool_outcome` is `success` for Claude Code and OpenCode success events and `unknown` for Codex, where arbitrary tool output is not a reliable outcome contract. For Antigravity, the native `error` field supplies `failure` (nonempty string), `success` (empty string), or `unknown` (absent); a nonempty error is also exposed as `tool_error`. This does not expand existing Claude Code/OpenCode event coverage; enabling a previously unsupported Codex binding requires explicit enablement.

Empty output or an empty JSON object means no opinion. PreToolUse may return:

```json
{"decision":"deny","reason":"The requested operation is not allowed."}
```

This is translated to the backend's native deny decision. PostToolUse observes a completed native tool event and cannot roll back the action. Use the documented backend-specific emission semantics and outcome field rather than assuming success. Allow/approval bypass, input/output rewriting and context injection are not implemented. Errors, timeout and invalid output are failures, not approvals or explicit denials. Native failure handling is authoritative; do not rely on Hooks as a guaranteed fail-closed OS security boundary.

## Verification and current limits

Isolated fixtures exercise native JSON projection, preservation of unmanaged settings, idempotent publication, the exact generated shell command, explicit deny translation, revocation and stale activation, source changes, snapshot corruption, restricted child environment and exact registered checkout isolation. Opt-in native fixtures (`REAL_CODEX_HOOK_E2E=1`, `REAL_CLAUDE_HOOK_E2E=1`, `REAL_OPENCODE_HOOK_E2E=1`, `REAL_ANTIGRAVITY_HOOK_E2E=1`; corresponding `tests/e2e/real-*-hooks.test.ts`) exercise installed native executables in disposable homes with local model endpoints, including tool execution and denial. Codex additionally tests that Nexus approval without native trust does not execute the hook; the fixture-only trust bypass is used to exercise explicitly approved test packages without changing real native trust records. Codex nonzero shell exit also emits PostToolUse. Antigravity 1.5.30 tests the actual Nexus ACP adapter, unmarked and wrong-Host native ACP launches, and a marked headless CLI launch against the same global Hook configuration contract. No actual user native configuration, account, subscription or model endpoint is required. Native IDE execution, interactive Codex trust review, live deployment and full device QA remain separate acceptance boundaries. Do not infer that native execution succeeded from the catalog or a source-level test.
