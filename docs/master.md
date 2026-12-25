# Nexus architecture and product contract

Nexus orchestrates Codex, Claude Code, Antigravity, and OpenCode without replacing their agent loops. Desktop, Mobile and CLI share host-local conversations and operations.

## Architecture

- **Backend contracts** (`src/backends/contract.ts`, `src/backends/port.ts`): required conversation operations and optional native session, runtime, and provider capabilities. The shared contract does not depend on any specific backend SDK.
- **Backend adapters and model selection** (`src/backends/adapters/`, `src/backends/composite.ts`, `src/backends/model-resolution.ts`): translate backend-specific operations, resolve model catalogs and defaults, and route calls to Codex, Claude Code, Antigravity, or OpenCode. The native backend owns its agent loop.
- **Logical conversations** (`src/conversations/`, `src/projects/`): durable conversation identities, idempotent sends, backend session bindings, working directories, and backend-event projection. `ConversationService` owns runtime and user sends, execution interruption, and generation changes. `backend-policy.ts` owns effective settings, backend resolution, and settings validation. `interactions.ts` owns durable approval and question forwarding. A logical conversation is not a backend thread.
- **Client boundaries** (`apps/desktop/`, `apps/mobile/`, `apps/packages/client/`, `src/server/http/routes/conversation-routes.ts`): authenticated REST/SSE and native clients. Clients share conversation state and operations.
- **Output projection** (`src/stream/`, `src/conversations/`): normalize assistant content and references, and persist user-visible conversation output.
- **Execution and goals** (`src/runtime/task-reconciler.ts`, `src/runtime/log-retention.ts`, `src/runtime/`, `src/execution/`, `src/goals/`): reconcile detached task results, deliver durable notifications, enforce storage and file retention, dispatch Schedule- and Event-triggered automations, and continue goals. HTTP owns authenticated routes and validation. The process bootstrap composes runtime dependencies; the host lifecycle owner controls scheduler start and drain. Durable state transitions stay in their repositories.
- **State** (`src/storage/`): SQLite as the durable source of truth; repositories own task notifications, monitoring, automation definitions and runs, conversations, and other persisted domains. `SqliteStore` owns the database connection, migrations, transaction/retry behavior, and repository composition. The Thread directory reads the same SQLite data for history/navigation lists and summaries; it does not own send receipts or execution writes.
- **Server composition** (`src/server/index.ts`, `src/server/host-runtime.ts`, `src/server/backend-monitoring-recorder.ts`, `src/server/http/`): wire services, backend event projections and monitoring, then bind the listener. `HostRuntime` starts and stops host-owned participants. Constructing an HTTP application does not start scheduler or Task polling; requests are gated while the runtime is not accepting.
- **Providers** (`src/server/provider-management.ts`, `provider-permissions.ts`, `src/server/http/routes/usage-routes.ts`): provider install, enable, update, authentication, revision-checked permission changes and quota observations. Native provider lifecycle operations remain internal; clients do not restart individual native processes directly.
- **Host** (`src/runtime/host-restart.ts`, `host-power.ts`, `host-maintenance.ts`, `src/storage/host-repository.ts`): admission, drain, restart, update, health observation, power leases, and durable maintenance state with a single deadline decision. The supervisor replaces the process; it does not send conversation inputs.
- **Context** (`src/context/`, `global/`): compose common, user-private, and project-local instructions, Skills, and prompts into backend-specific runtime surfaces. Native lifecycle [Hooks](hooks.md) use an independently approved canonical package and explicit native publication; they are not Automation Event triggers. `publication.ts` coordinates sync and catalog refresh; `scope.ts` resolves Context working directories.

The `README.md` is the installation entrypoint. Detailed contracts live in the relevant `docs/` files and executable tests.

### Dependency and extensibility rules

Desktop, Mobile and CLI share **data and operations**, not visual components. Client-specific rendering remains with the client.

Conversation and execution logic must not infer permissions or behavior from identifier formats. The authenticated boundary resolves the actor and project; the shared service uses the validated identity and conversation state. Backend capabilities are explicit, and an unsupported optional operation produces an observable error rather than an invented fallback.

Keep a modular monolith until an actual deployment requirement calls for another process or host. Avoid duplicating state machines, adding a common agent loop, or introducing interfaces for unimplemented clients. Existing persistent data and externally consumed API contracts are preserved; obsolete internal compatibility paths are not.

## Product behavior

### Backend execution

Each backend retains its own model execution, session management, native tools, interruption, steer, and compaction behavior. Nexus routes requests, manages permissions and approvals, and observes the backend event stream. A request is not accepted until the backend confirms acceptance.

### Conversations and projects

Logical conversations survive backend session changes. Each new conversation has an opaque Nexus ID; project bindings select authorized working directories and backend-session mappings select native execution contexts. Execution ownership is immutable. New Thread begins independent work; Fork creates a distinct owner from committed history; Archive can explicitly abandon unrecoverable execution without restoring authority on unarchive. A send is idempotent and serialized for acceptance, not for the full model response.

See `docs/multi-client-interface-architecture.md`.

### Events and persistence

Backend events update the common turn/message state through the conversation event projector. SQLite retains conversation messages, turn progress, interactions, and an ordered event cursor that native clients can resume. Backend completion and persisted output are distinct facts; failures and interruptions remain visible. Monitoring records are filtered and stored by backend-specific event policies, including context measurements.

See `docs/multi-client-interface-architecture.md`.

### Context ownership

- Shared product instructions, Skills, and prompts: `global/`
- User-private Context: `$NEXUS_CONTEXT_HOME/user/`
- Project instructions: the project's `AGENTS.md` and `.agents/`
- Runtime history, memory, credentials, and authentication: local state outside the public source

Backend context copies are generated by the publication workflow. A source edit or publication does not prove a running backend has reloaded the material.

See `docs/context-management.md` and `docs/skills.md`.

### Settings, permissions, and secrets

Settings and feature enablement are explicit. External integrations are disabled until configured where required. Administrative and credentialed operations require authenticated callers. Per-conversation AI settings use numeric revisions and validate available backend, model and reasoning effort. Native approval decisions are routed to the owning backend. Provider permission changes go through the revision-checked Provider permissions operation, not the runtime settings writer. Local administrator edits to product configuration are desired configuration, not proof of native application. The runtime settings writer owns model, web-search mode and cwd policy only; its reported approval policy is a stored runtime value, not a verified native policy. Codex-specific read-only configuration and MCP status/reload remain available for native diagnosis; there is no raw native config writer, bidirectional web-search sync, standalone native restart or duplicate quota endpoint.

Do not commit host-specific values, access tokens, private configurations, or credential material. `env.sample` and `templates/config.jsonc` define portable setup defaults.

### Tasks, goals, and scheduling

Task and cron acceptance are distinct from completion. Persist state, identifiers, and errors so operations can be observed and recovered. A completed backend turn is not equivalent to a completed detached task. Goal continuation is governed by its own runtime state and usage conditions.

See `docs/task-run-lifecycle.md` and `docs/nexus-goal-design.md`.

## Reliability and retention

- Preserve active sessions, in-flight tasks, pending approvals, and committed conversation state during retries and restarts.
- Fail visibly if credentials, authorization, session identity, or an external service are unavailable.
- Keep SQLite migrations needed by existing installations and protect existing persisted records.
- Retain user-visible session messages independently of diagnostic event-log age and row limits; log retention does not expire conversation history.
- Do not persist raw secrets in monitoring or error logs; enforce trust boundaries before passing data to services.
- Distinguish source changes, compiled artifacts, running services, and user-visible results.

## Verification

Use `pnpm lint`, focused tests, `pnpm test`, `pnpm build`, and `pnpm context:audit:public` according to the affected behavior. Source-only checks do not prove the live mobile, browser, or authenticated backend flow. A commit or push does not restart a daemon or publish Context.
