# Settings, Shared MCP, Context Drift Read-back, And Repo Audit

The `context-management` Skill is the source of truth for Context ownership, publish and reload, and lock serialization.

## Runtime settings (`nexusctl settings`)
- Handle runtime, automation, and heartbeat settings with `nexusctl settings get|set|diff|options|schema <surface>` and always read back with `get` after a change. Changeable runtime fields are model, web-search-mode, and cwd-policy. Use `nexusctl backends permissions --backend codex` to change Codex permissions and check effective values. `settings get codex-config` and `settings get web-search-mode` are diagnostics only. There is no generic write or sync of native settings. For feature, backend, and Skill settings in `config.jsonc`, use `nexusctl config` / `nexusctl features` / `nexusctl skills`.

## Shared External MCP (`nexusctl mcp`)
- Check shared MCP registrations on the host with `nexusctl mcp list`. Register with `nexusctl mcp add NAME URL [--bearer-token-env KEY]` or `nexusctl mcp add-local NAME --env-vars KEY -- /abs/exec`; never put literal secrets in URLs or arguments.
- After changing registrations, confirm with `nexusctl mcp publish` and `nexusctl context check` (matching settings do not mean OAuth is complete).
- For native OAuth on an enabled, published registration use `nexusctl mcp login codex|claude|opencode NAME` (Antigravity uses its native UI). Check with `nexusctl mcp status [BACKEND]`; reload the Codex catalog with `nexusctl mcp reload`. Prefer disable for a temporary stop; for removal, `nexusctl mcp remove NAME --confirm true` then publish and check (external OAuth tokens themselves are not revoked).

## Read-only Context drift investigation and application check
- **Investigation only**: do not run `publish`, `reload`, or `skills audit`, since they update generated surfaces. Compare existing generated files, manifests, and `.nexus-context-origins.json` directly with the source, report mismatches, missing files, `unmanaged`, and project shadows (both paths), and stop.
- **After applying or changing through the API**: for Skill changes run `nexusctl skills reload --cwd <repo>` once from a clean common source (it includes publish). For Prompt-only changes run `nexusctl context publish` then `nexusctl context check`, and read back generated files and `runtimeReloaded` / `originCounts`.

## Repository and worktree audit
For each repository and worktree report `branch / upstream / dirty / ahead-behind`, the separation of tracked source from private environment state, `.agents/{skills,commands}`, and the `nexusctl context check` result on the target host.
