# OpenCode Config Isolation

Last updated: 2026-11-07
Status: Current

## Purpose

Separate the Nexus OpenCode runtime configuration from the user's own OpenCode configuration and from credentials such as those of `gh`.

The target CLI is `@opencode/cli` v2. API compatibility with `opencode-ai` v1 is not provided.
Separating configuration is not the same as separating the native database. If the same native database is shared with your regular OpenCode, keep the CLI versions aligned.

## Specification

- The Nexus OpenCode configuration root is `$OPENCODE_HOME`.
- The default is `$NEXUS_HOME/.config/opencode`.
- Nexus passes the following environment to OpenCode:
  - `OPENCODE_HOME=$OPENCODE_HOME`
  - `OPENCODE_CONFIG=$OPENCODE_HOME/opencode.jsonc` (or `opencode.json` if absent)
  - `OPENCODE_CONFIG_DIR=$OPENCODE_HOME`
- Nexus does not override `XDG_CONFIG_HOME` to isolate OpenCode.
- `XDG_CONFIG_HOME` also affects other tools such as `gh`, so it is excluded from the Nexus runtime environment.
- The shared `AGENTS.md` and Skills are synchronized to `$OPENCODE_HOME/AGENTS.md` and `$OPENCODE_HOME/skills/...`.

## Full isolation

Even with `OPENCODE_CONFIG` and `OPENCODE_CONFIG_DIR` set, OpenCode still merges the global `~/.config/opencode`.

For full isolation, move the user's global config directory out of OpenCode's implicit merge path.

```bash
nexusctl opencode isolate-global --apply
```

The default is a dry run.

```bash
nexusctl opencode isolate-global
```

The default backup location has this form:

```text
~/.config/opencode.user-backup-YYYYMMDDHHMMSS
```

## CLI

```bash
nexusctl opencode status
nexusctl opencode isolate-global [--apply] [--global-dir <path>] [--backup-dir <path>]
```

- `status` only shows the current Nexus OpenCode environment and changes no files.
- `isolate-global` moves nothing without `--apply`.
- `--global-dir` names the directory to move.
- `--backup-dir` names the destination.
- The command refuses if `--global-dir` equals `$OPENCODE_HOME`.
- The command refuses if the backup directory already exists.

## When to use it

- Setting `OPENCODE_CONFIG` and `OPENCODE_CONFIG_DIR` is enough for normal operation.
- Move the global config directory only if mixing Nexus and regular `opencode` settings causes a problem.
- To keep using the old global config with the regular `opencode` CLI, create a wrapper that points `OPENCODE_CONFIG` and `OPENCODE_CONFIG_DIR` at the backup.

## Verification

```bash
nexusctl opencode status
test ! -e "$HOME/.config/opencode"
env OPENCODE_CONFIG="$HOME/.nexus/.config/opencode/opencode.jsonc" \
  OPENCODE_CONFIG_DIR="$HOME/.nexus/.config/opencode" \
  opencode debug config
```

It succeeded if the configuration sources of `opencode debug config` include the `$OPENCODE_HOME` settings.
