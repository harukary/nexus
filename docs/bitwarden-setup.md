# Secret configuration

Nexus supports native service login and one explicit secret provider per installation. Provider settings live in private `$NEXUS_HOME/config.jsonc`. Keys are resolved only when needed. Resolved values can be held in the memory of the running process; Nexus does not write them to a secret cache on disk, except that the credentials a gateway client needs are kept in an owner-only file under `$NEXUS_HOME`.

## Local provider

```json
{"secrets":{"provider":"local"}}
```

Supply required values through the process environment or `$NEXUS_HOME/.env.secret` (mode 0600). The environment takes precedence. Keep non-secret settings in the regular configuration. Existing local installations may still supply values through their legacy environment settings.

## Bitwarden provider

Create a Secrets Manager project and machine account with only the necessary project access. Install `bws`. Select exactly one bootstrap source:

```json
{
  "secrets": {
    "provider": "bitwarden",
    "projectId": "<project-id>",
    "accessToken": {
      "source": "keychain",
      "account": "<host-account>"
    }
  }
}
```

On macOS, store the machine account token in the keychain with `scripts/bitwarden-store-access-token.sh --account <host-account>`, which prompts without echoing it. The default keychain service is `nexus.bitwarden-secrets`. Alternatively specify `{"source":"environment"}` with `BWS_ACCESS_TOKEN`, or `{"source":"file","path":".bitwarden-access-token"}` with an owner-only regular file. Relative file paths resolve from the installation home. The optional `executable` defaults to `bws`. No automatic fallback between sources or providers occurs.

## Use

```sh
nexus secrets check SERVICE_TOKEN
nexus secrets run --env API_TOKEN=SERVICE_TOKEN -- service-cli status
nexusctl bitwarden doctor --json
```

Check returns 0 for all present, 1 for missing, and 2 for invalid, ambiguous or unavailable resolution. Run starts the target only after all requested keys resolve. It uses a restricted environment, preserves the caller's working directory and propagates the target exit status. Exact values in stdout/stderr are redacted, including across chunks. This is an accidental-disclosure guard, not isolation of arbitrary code or protection against encoded or transformed output. Never print secret values or put them in command arguments.

Use native login for OAuth, Git/SSH and other tools that support it. MCP bearer credentials reference exact secret names in the private MCP registry. Restart the daemon normally after changing credentials used by running processes.

### Adding and changing secrets

Nexus only reads from Bitwarden. Add or change secrets in the Bitwarden web app, in the configured project, then confirm the key with `nexus secrets check KEY`.

### Syncing into projects

`nexusctl bitwarden sync` runs each project's own projection script. The private mapping `user/config/workspace-secrets.json` names the directory that holds the projects in `workspaceRoot` (absolute or `~/`), and each entry's `repoPath` is relative to it.

## Existing installations

Run the one-time metadata migration from the Nexus repository before switching the runtime:

```sh
node scripts/migrate-secrets-config.mjs
```

It preserves the existing project, selects the previously used bootstrap source explicitly, and retains a private configuration backup. Review the reported provider and verify required keys before restart. Existing application release scripts may still depend on `.bitwarden.env` or private `workspace-secrets.json`; preserve them until those consumers have migrated. The normal resolver and CLI do not use the mapping or old host settings. Existing project projection and ASC file materialization remain explicit compatibility operations.
