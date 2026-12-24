---
name: nexus-bitwarden
description: Safely handles Nexus secret provider settings, choosing between native authentication and explicit secret use, diagnosing Bitwarden, and syncing existing project credentials.
---

# Nexus secrets

## Source of truth

`secrets.provider` (`local` or `bitwarden`) in `$NEXUS_HOME/config.jsonc` decides the source, with no implicit fallback between providers. The Bitwarden bootstrap credential itself is never passed to target commands. When a service has native login (OAuth, Git/SSH, OS keychain), prefer it; MCP bearer keys go from the private registry only to the target backend.

## Normal workflow

```bash
nexus secrets check SERVICE_TOKEN
nexus secrets run --env API_TOKEN=SERVICE_TOKEN -- service-cli status
```

1. Check the target account, project, env, and the key names the repository needs.
2. Separate `missing / ambiguous / unavailable` with `nexus secrets check KEY` (make duplicate keys unique on the management side).
3. Inject only the needed keys into the target process with `nexus secrets run --env ENV=KEY -- command ...` and read back results without showing values.

## Safety rules

Pass secrets limited to the needed permission and the lifetime of the target process. Never put secret values or raw parse errors into stdout, conversations, logs, or argv, and do not let ordinary commands inherit unneeded credentials. Run only trusted tools and code; do not confuse secret injection with an OS sandbox or complete leak prevention. Nexus only reads from Bitwarden: ask the user to add or change a secret in the Bitwarden web app, then confirm it with `nexus secrets check KEY`. Do not pass a secret value as a command argument to store it. Follow `references/bitwarden-ops.md` for projection diagnosis.

## Existing file-based credentials

Only when an existing project needs file-based credentials or a release env, use private `workspace-secrets.json` and `nexusctl bitwarden list-mappings|check|sync <repo>` (do not add new persistent env files for ordinary one-off commands).

## Completion

Report the target account, project, and environment, key names, availability (distinguishing unavailable from unregistered), execution result, and only when needed the projection path and permissions (after a daemon update, confirm the real path after restart).
