# MCP connection management (Host-local OAuth Gateway)

Nexus uses a **Host-local OAuth Gateway** architecture inspired by T3 Code's Labs MCP gateway:

1. **Single sign-in per service/account**: Users sign in once on the Host instead of running separate logins per backend CLI.
2. **Works across all 4 backends (including Antigravity)**: Because agents only talk to the Host loopback endpoint `http://127.0.0.1:<port>/mcp/up/<id>` with a dedicated loopback-only Bearer credential (`NEXUS_MCP_GATEWAY_TOKEN`), backends without a native `mcp login` CLI (such as `antigravity`) work identically alongside `codex`, `claude`, and `opencode`.
3. **Zero external callback domain**: OAuth 2.1 + PKCE uses a random unreachable loopback URI (`http://127.0.0.1:<port>/callback`). Users approve in any browser (phone or desktop) and paste the resulting address bar URL back into Mobile or Desktop. No `nexus-web` App Links or central OAuth relay server are needed.
4. **Host-local secret ownership**: Upstream OAuth grants live solely in the Host OS Keychain (`KeychainMcpOAuthVault` via `scripts/macos-keychain-write.swift`). Pending attempts live only in memory for 10 minutes.

## Modules

- `src/context/mcp-gateway-config.ts`: manages `<nexusHome>/runtime/mcp-gateway.json` (`port`, dedicated `token`, mode `0o600`, preserved across restarts).
- `src/context/mcp-gateway-vault.ts`: `McpOAuthVault`, `KeychainMcpOAuthVault`, and `InMemoryMcpOAuthVault`.
- `src/context/mcp-gateway-oauth.ts`: `McpGatewayOAuthService` (RFC 9728 PRM, RFC 8414/OIDC discovery, DCR, pre-registered client + `clientSecretEnv`, Google `access_type=offline&prompt=consent`, paste-back validation, single-flight refresh, `invalid_grant` cleanup, `signOut`).
- `src/server/http/routes/mcp-gateway-relay.ts`: Fastify `/mcp/up/:id` verbatim JSON/SSE relay (loopback-only, rejects `Origin`, dedicated token check, `redirect: "manual"`, 8 MiB limit, allowlisted MCP headers, single `401` refresh retry).
- `src/context/shared-mcp.ts` & `src/context/mcp-presets.ts`: `auth: { kind: "oauth", ... }` schema, projection, and presets (default `mode: "oauth"`).
- `apps/mobile/src/features/skills/NativeMcpControls.tsx` & `HostSharedContextPane.tsx`: Mobile service add sheet (with optional/required OAuth client fields), shared status pill, paste-back sign-in sheet, and sign-out action.
- `apps/desktop/src/renderer/NativeMcpControls.tsx` & `ContextPane.tsx`: matching Desktop add dialog, paste-back modal, and sign-out control.

Legacy `auth: { kind: "native" }` connections remain supported for backward compatibility during migration.

See [MCP connections](mcp.md) for registry schema and endpoint details.
