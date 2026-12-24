# MCP connections

Nexus manages external MCP connections per Host. For remote OAuth MCP servers, Nexus provides a **Host-local OAuth Gateway** (similar to T3 Code's Labs MCP Gateway): you sign in **once per service/account** using a paste-back OAuth 2.1 + PKCE flow, tokens stay inside the Host Keychain, and all 4 backends (`codex`, `claude`, `opencode`, `antigravity`) share the authenticated connection through the loopback-only `/mcp/up/:id` verbatim relay.

No external OAuth callback domain, App Links, or central OAuth server is used. See [MCP connection management](mcp-connection-management.md) for the architecture summary.

## Registry

The private source is `${NEXUS_CONTEXT_HOME}/user/config/mcp.json` (normally `~/.nexus/user/config/mcp.json`). Keep this file private.

Supported target/auth modes:

- **Host OAuth Gateway** (`kind: "http"`, `auth: { kind: "oauth", clientId?, clientSecretEnv?, scopes? }`): **primary mode**. One connection holds one OAuth grant in the Host Keychain (`KeychainMcpOAuthVault` via `scripts/macos-keychain-write.swift`) and can bind to any subset of `codex`, `claude`, `opencode`, and `antigravity`.
  - When `clientId` is omitted, Nexus performs RFC 7591 Dynamic Client Registration (DCR) when advertised by the authorization server.
  - For providers without DCR (such as Google Gmail MCP), set `clientId` (a Desktop OAuth client ID) and optionally `clientSecretEnv` (the name of a Host secret/env var — never the value) and `scopes`.
  - Projected to `http://127.0.0.1:<port>/mcp/up/<connectionId>` with a loopback-only credential derived for each backend. The Gateway keeps the root credential in `<nexusHome>/runtime/mcp-gateway.json` (`0o600`) and checks the calling backend's binding on every request. Codex, Claude, and OpenCode receive their credential through `NEXUS_MCP_GATEWAY_TOKEN`. Antigravity receives its credential through the managed `mcp_config.json` (`0o600`), which also supplies HTTP connections to new Nexus ACP sessions.
- **Bearer** (`kind: "http"`, `auth: { kind: "bearer", secretEnv }`): references an environment variable / secret name only (never the value).
  Antigravity uses the loopback Gateway for these connections. The Gateway resolves the upstream secret on the host and requires an enabled Antigravity binding.
- **Native OAuth** (`kind: "http"`, `auth: { kind: "native" }`): legacy per-backend CLI OAuth (one binding per connection, `codex`/`claude`/`opencode` only).
- **Local stdio** (`kind: "stdio"`, `command`, optional `args`, optional `envVars`): runs a local command with secret environment variable names only.

## Approved presets

`MCP_NATIVE_PRESETS` (`src/context/mcp-presets.ts`) provides reviewed official HTTPS endpoints:

- `stripe` (`https://mcp.stripe.com`)
- `cloudflare` (`https://mcp.cloudflare.com/mcp`)
- `neon` (`https://mcp.neon.tech/mcp`)
- `revenuecat` (`https://mcp.revenuecat.ai/mcp`)
- `resend` (`https://mcp.resend.com/mcp`)

`POST /api/mcp/connections/from-preset` defaults to `mode: "oauth"`, creating **one** shared connection across all selected backends (including `antigravity`). Pass `mode: "native"` only for legacy per-backend CLI registrations. Gmail setup uses the provider’s own integration.

Use `nexusctl mcp share` to preview adding missing backend bindings to enabled, shareable connections and check for name conflicts. `nexusctl mcp share --apply` saves the bindings, and `nexusctl mcp publish` distributes them. Existing bindings, including explicit disables, are preserved. The command skips Google Workspace services and per-backend native OAuth connections. Check `nexusctl mcp list` and open a new Antigravity session to verify the published tools.

## Host API routes

### Host-local OAuth Gateway

- `GET /api/mcp/oauth/status` — batch status for all `oauth` connections (`signed_in`, `needs_sign_in`, `expired`, `vault_unavailable`, `pending`, `expiresAt`).
- `GET /api/mcp/oauth/:id/status` — single connection status.
- `POST /api/mcp/oauth/:id/start` — runs RFC 9728 PRM + RFC 8414/OIDC discovery (and DCR if needed), creates an in-memory PKCE S256 attempt with random loopback `http://127.0.0.1:<port>/callback`, and returns `{ connectionId, authorizationUrl, expiresAt }`.
- `POST /api/mcp/oauth/:id/complete` — validates the pasted redirect URL (accepts omitted `http://` prefix, checks origin/path/constant-time `state`, single-use against replay), exchanges `code` + `code_verifier` with `redirect: "manual"`, and stores the grant in the Host Keychain.
- `POST /api/mcp/oauth/:id/cancel` — discards the active in-memory attempt.
- `POST /api/mcp/oauth/:id/sign-out` — invalidates pending attempts and deletes the Keychain grant.
- `GET|POST|DELETE /mcp/up/:id` — loopback-only verbatim relay for agent sessions. Rejects non-loopback sockets and requests carrying an `Origin` header (`403`), requires `Authorization: Bearer <NEXUS_MCP_GATEWAY_TOKEN>` (never accepts admin `GATEWAY_AUTH_TOKEN`), caps request bodies at 8 MiB, forwards only allowlisted MCP headers, refuses upstream redirects, refreshes tokens single-flight (with one retry on upstream `401`), streams SSE verbatim, and returns `401 mcp_sign_in_required` when unauthenticated.

### Legacy Native CLI routes

- `POST /api/mcp/native/login`, `GET /api/mcp/native/login/:id`, `POST /api/mcp/native/login/:id/callback`, `POST /api/mcp/native/login/:id/cancel`, `GET /api/mcp/native/status`.

## Security invariants

- Upstream OAuth tokens, refresh tokens, client secrets, authorization codes, and pasted callback URLs are never written to `mcp.json`, SQLite, logs, or agent configs.
- All outgoing OAuth and relay requests use `redirect: "manual"`.
- Pending paste-back attempts exist only in Host memory with a 10-minute TTL and are consumed before token exchange.
- `NEXUS_MCP_GATEWAY_TOKEN` grants access exclusively to `/mcp/up/:id` on loopback, never to Nexus admin APIs.

## Google Workspace in the MCP settings

Mobile and Desktop group Gmail, Google Drive and Google Calendar by stable service ID.
The selected backend owns login, credentials, tool discovery and execution. Nexus does
not register Google clients, exchange tokens, relay another provider's calls or
infer a common Google account. Existing shared MCP connections keep their own
activation and OAuth lifecycle. The service panel links to matching managed IDs.
When adding a preset, an observed available app, connected connector or enabled
plugin on a selected backend triggers a confirmation. Names are hints only.
The user can keep both routes for separate accounts. Execution then depends on
the backend's tool choice. Disable unwanted routes in the corresponding settings.

GET /api/mcp/native/status adds an optional workspace array per backend.
Each entry contains only service and state. Missing inventory means unknown
(including older Hosts), an empty array means no recognized names in the snapshot.
The client refreshes on return to the active MCP screen and on manual request.
Errors must never be interpreted as logout.

| Source | Observation | Management |
| --- | --- | --- |
| Codex app/list | Enabled and accessible separately, stop once all three services are observed, up to ten pages of 500 within 38 seconds, mark missing entries unknown on partial results | ChatGPT settings |
| Claude mcp list | Only claude.ai prefixed rows, connected or needs authentication when explicit | Claude settings |
| Antigravity plugin list --json | Individual plugin name and enabled flag only | Marketplace instructions |
| OpenCode | No built-in Workspace probe | Existing MCP management |

Settings links are fixed client constants. Never forward raw URLs, plugin paths,
account identifiers or CLI logs from discovery. None of these observations proves
a tool is callable in a particular thread. Verify with a read-only request in
each signed-in backend before relying on it. Keep unknown accounts separate.

The directory groups legacy gmail- and gmail_ service IDs for display only.
Every edit, login and removal retains the original connection ID. Backend rows
are separate from shared accounts. A missing probe never enables installation.
POST /api/mcp/workspace/setup requires a configured backend and explicit
confirmation. Codex enables features.apps for the whole Host, including other
connected apps. Antigravity installs only gmail@antigravity-plugins-official.
Both actions recheck state and clients refresh even after a timeout. Consent
and sign-in remain with providers. Use a new session to verify actual tools.

### Mobile sign-in

Providers → Management and Context → Services share Host-scoped provider and
connector observations. The provider account identifies the CLI login only.
Provider reauthentication can change that account for other sessions on the
Host. A missing observation is not evidence of logout. Refresh after returning
from web settings. Detection does not test mailbox access.

For an enabled native Codex or Claude binding, open the specific shared
connection and choose the phone action. The Host starts a relay job. Open
the HTTPS link, approve the intended account and paste the complete loopback
return URL into the masked field even if the browser cannot load that address.
Do not share this URL. The phone sends it only to the selected Host's job.
After an uncertain response refresh the job instead of resubmitting automatically.
OpenCode native login still uses the Host browser. Shared Host OAuth has its
own reconnect flow. None of these operations reuses a provider's login token
for another backend.

### Codex Apps activation and overlap

Mobile exposes the Host-wide Apps setting in Providers → Management and in
Workspace service details. Desktop can also request activation from a service.
A confirmed Codex setup request with action `when_idle` can return
`{verified:false,queued:true}`. The Host holds one request in memory for up to
30 minutes. It checks for idle every three seconds, rechecks configuration,
writes once and reads it back. Cancel with action `cancel` while waiting.
Restart clears the request. A failed or ambiguous write is never replayed.
Older clients without an action still require immediate verification.

A possible duplicate means two Codex paths may reference the same service.
Check the signed-in Google accounts and required operations, then verify the
preferred route in a new thread. For equivalent accounts, keep the preferred
route and disable only the redundant Codex binding in the connection details.
For distinct accounts retain both and specify the desired account. Nexus
does not infer account equality or force the model to choose a particular tool.
