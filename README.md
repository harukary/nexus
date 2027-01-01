# HARUKARY Nexus

<img src="branding/nexus-icon.svg" alt="Nexus" width="96" />

**A meta-harness for Codex, Claude Code, Antigravity, and OpenCode.**

[![CI](https://github.com/harukary/nexus/actions/workflows/ci.yml/badge.svg)](https://github.com/harukary/nexus/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/harukary/nexus?label=release)](https://github.com/harukary/nexus/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[日本語](README_ja.md) · [Website](https://nexus.harukary.com) · [Docs](docs/README.md) · [Releases](https://github.com/harukary/nexus/releases) · [Discussions](https://github.com/harukary/nexus/discussions) · HARUKARY Nexus ("Nexus" below)

Nexus does not replace your coding agents. It adds one operating layer outside them: conversations, shared instructions and Skills, tools, tasks, approvals, events, and logs, while each backend keeps its own way of running.

<table>
  <tr>
    <td align="center"><img src="docs/assets/screenshots/approval.png" alt="Approve or deny commands from your phone" width="240" /></td>
    <td align="center"><img src="docs/assets/screenshots/projects.png" alt="Projects and Threads across Claude Code and Codex in one place" width="240" /></td>
    <td align="center"><img src="docs/assets/screenshots/providers.png" alt="Remaining usage limits and reset times per provider" width="240" /></td>
  </tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-light.svg" alt="Nexus architecture: Desktop, Mobile, and CLI connect through Nexus (Sessions &amp; Context, Skills &amp; Tools, Tasks &amp; Approvals, Events &amp; Operations) and Backend adapters to Codex, Claude Code, Antigravity, and OpenCode." width="800" />
</picture>

Nexus does not provide any LLM. Model access, billing, authentication, and permissions follow the terms and settings of each backend.

Self-hosted use needs no Nexus account and is free. **Nexus Connect**, an optional paid cloud service for notifications, is available via the [App Store](https://apps.apple.com/app/id6842094244) and [Google Play](https://play.google.com/store/apps/details?id=com.harukary.nexus) (not offered in the EEA or the United Kingdom); see <https://nexus.harukary.com>.

## Why Nexus?

Most multi-agent clients focus on putting chat tabs side by side. Nexus focuses on the **operating layer outside the agents**:

- **Write Context and Skills once**: maintain common instructions and toggleable Skills in one place and publish them to Codex, Claude Code, Antigravity, and OpenCode.
- **State lives outside every CLI**: Threads, approvals, tasks, schedules, events, and logs are persisted in Nexus's SQLite database, independent of any single backend session.
- **Goals and background continuation**: persist an objective and keep moving automatically when background tasks finish (see the [backend harness contract](docs/backend-harness-contract.md)).
- **Optional guarded device tools**: give agents per-Thread browser sessions, macOS desktop control, and QA phone control — each individually toggleable.
- **Isolated authentication**: dedicated config directories under `~/.nexus/` keep your existing personal CLI setup untouched.

## Features

- **Backends**: run Codex, Claude Code, Antigravity, and OpenCode from one place.
- **Shared Context and Skills**: manage common instructions and Skills once and publish them to each backend. Each Skill can be enabled or disabled.
- **Conversations and tasks**: sessions, approvals, tasks, schedules, events, and logs are kept outside the backends.
- **Goals and delegation**: persist an objective and continue when background work finishes. Coverage differs by backend; see the [backend harness contract](docs/backend-harness-contract.md).
- **Clients**: Desktop, Mobile, and CLI work with the same daemon and Threads.
- **Optional tools**: browser, computer, and mobile-device control.
- **Self-management**: ask an agent to change Nexus settings or its source.

## Requirements

- Git, Node.js 22.13 or later, pnpm 10 or later. A release package runs only on the Node.js major version it was built with (currently 26) and does not need Git
- At least one supported backend CLI
- macOS for release packages (Apple Silicon) and the resident (launchd) service; macOS or Linux for running from source in the foreground
- GitHub CLI (`gh`) to verify a release installer

On first setup, installed CLIs are detected in the order Codex, Claude Code, OpenCode, Antigravity.

## Install

### Release package (macOS, Apple Silicon)

The easiest way is Nexus Desktop: download [the app](https://github.com/harukary/nexus/releases/latest), open Settings → Connections, and use **Set up this Mac**. It checks the requirements, installs the Host and connects to it.

To install from Terminal instead:

Download the installer (`runtime-package.mjs`) from the latest [release](https://github.com/harukary/nexus/releases/latest), then run it with a matching Node.js major version and pnpm. It downloads the Host and installs its dependencies from the npm registry, under their own licenses:

```bash
gh release download vX.Y.Z -R harukary/nexus -p runtime-package.mjs
gh release verify-asset vX.Y.Z runtime-package.mjs -R harukary/nexus
node runtime-package.mjs install "$HOME/.nexus" --start true
```

The first two commands (GitHub CLI) fetch the installer of a chosen release and verify its signed attestation; replace `vX.Y.Z` with that release. The installer itself installs the latest stable release.

A release installation can be updated from the Desktop and Mobile clients after you allow it on the Host machine with `nexusctl config set server.allowRemoteUpdate true` and restart. It is off by default.

### From source, as a service

```bash
git clone https://github.com/harukary/nexus.git ~/workspace/nexus
cd ~/workspace/nexus
bash scripts/install.sh --start true
```

The installer creates the configuration, a runtime release separate from your checkout, Context, and CLI links, then starts the launchd service. Remote updates are disabled for this method. Stop an existing resident service before updating or moving it locally. A running server does not mean a backend is authenticated.

### From source, in the foreground

```bash
git clone https://github.com/harukary/nexus.git
cd nexus
pnpm install --frozen-lockfile
pnpm run setup
```

`pnpm run setup` creates `~/.nexus/.env`, `~/.nexus/.env.secret`, and `~/.nexus/config.jsonc` on first run. Secrets stay in `.env.secret`; existing settings are not overwritten and secrets are not printed. Set `NEXUS_HOME` to use another location.

## Set up

### 1. Authenticate a backend

Log in with the authentication directory dedicated to Nexus. For the default backend, Codex:

```bash
CODEX_HOME="$HOME/.nexus/.codex" codex login
```

- Claude Code: `CLAUDE_CONFIG_DIR="$HOME/.nexus/.claude" claude auth login`
- OpenCode (`@opencode/cli` v2): `OPENCODE_CONFIG="$HOME/.nexus/.config/opencode/opencode.jsonc" opencode auth login`

Change the default with `./bin/nexusctl config set backends.default claude`. Enable another backend by setting `backends.<name>.enabled` to `true`. Set the default Codex or Claude model in the app (provider details, "Default model") or with `backends.<name>.model`; a per-Thread choice takes precedence.

On a running host, `nexusctl backends status` shows which CLIs are installed and enabled. Install a missing one with its official installer through `nexusctl backends install --backend claude --apply`, and enable it with `nexusctl backends enable --backend claude --apply`. Updates are delegated to each CLI's own update command.

Antigravity is disabled by default. Review its ACP permissions (`./bin/nexusctl backends permissions --backend antigravity`), run `./bin/nexusctl config set backends.antigravity.enabled true`, then authenticate on the host with `agy acp --gemini-dir "<nexusHome>/.gemini" --login`. MCP servers can be declared in `${NEXUS_CONTEXT_HOME}/user/config/antigravity/mcp_config.json`. Its terminal sandbox does not isolate file operations of every tool. See the [backend harness contract](docs/backend-harness-contract.md).

### 2. Start and connect a client

After the service installer, check `nexusctl status`. For a source setup, run in the foreground:

```bash
pnpm build
pnpm dev
```

- **Desktop**: install with `brew install --cask harukary/tap/nexus`, download the macOS Apple Silicon app from [Releases](https://github.com/harukary/nexus/releases/latest), or build from `apps/desktop/` (see [Nexus Desktop](apps/desktop/README.md)). Pair with the local Nexus CLI from Connections, or enter the QR payload from `nexusctl pair --json true` for another host.
- **Mobile**: install from the [App Store](https://apps.apple.com/app/id6842094244) or [Google Play](https://play.google.com/store/apps/details?id=com.harukary.nexus), or build from `apps/mobile/` (Expo / React Native). Connect the host and phone to the same Tailscale tailnet, run `nexusctl pair` on the host, approve the private HTTPS setup if asked, and scan the QR code in the app.

Pairing uses a one-time code; you never enter the daemon's admin token. Register any allowed directory as a Project with `nexusctl project add .`.

## Command-line interfaces

| Use | Entry point | Examples |
|---|---|---|
| You manage the host, connections, and status | `nexusctl help` | `nexusctl pair`, `nexusctl goal show`, `nexusctl skills list --all`, `nexusctl usage summary` |
| Agents run work and check results | `nexus help` | `nexus goal get`, `nexus task list`, `nexus browser snapshot -i` |

See the [CLI input and output contract](docs/cli-output-contract.md). To reinstall only the CLI links of an existing installation:

```bash
bash scripts/install-cli.sh "${NEXUS_HOME:-$HOME/.nexus}" true false
```

## Threads

All clients share the same Threads and history. Work accepted by the daemon continues after a client closes; use Stop to end it. Send and branch operations take a request ID chosen by the caller, edit and delete take the current revision, and recovery never resends unconfirmed input automatically.

```bash
nexus thread list
nexus thread create --title "New thread" --request-id create-1
nexus thread send <thread-id> "Hello" --request-id request-1
nexus thread receipt <thread-id> request-1
```

### Usage analytics

Inspect token load, prompt-cache efficiency, context growth, and Skill usage / catalog tax across Threads, Bots, Projects, Skills, and backends:

```bash
nexusctl usage summary --range 7d
nexusctl usage bots --range 7d
nexusctl usage threads --sort weighted --limit 20
nexusctl usage thread <thread-id>
nexusctl usage skills --range 30d
```

Pass `--json` or `--pretty` for raw JSON output. See [usage analytics design](docs/design/usage-analytics.md).

## Settings and Skills

The source of truth is `$NEXUS_HOME/config.jsonc`. Keep secrets out of Git.

```bash
nexusctl paths
nexusctl config show
nexusctl skills list --all
nexusctl skills set browser disabled
nexusctl skills install owner/repository --path skills --skill chosen-skill
```

Nexus bundles only its operational Skills and works without external ones. `auto` lets the model select a Skill, `manual` requires an explicit request, and `disabled` excludes it. To limit Skills at first setup:

```bash
node scripts/setup.mjs --list-skills
node scripts/setup.mjs --skills nexus-ops,subagents,browser
```

See [Skills](docs/skills.md).

### External services (optional)

Codex Apps and external MCP servers use each backend's own configuration and authentication. To enable Codex Apps, set `CODEX_HOME` to the Codex home shown by `nexusctl paths` and run `codex features enable apps`.

### Browser control (optional)

`nexus browser` uses a pinned agent-browser and keeps sessions and tabs per Thread. On macOS it uses one persistent Chrome profile, `nexus`; idle tabs close after one hour. Add `--anonymous true` to every command to avoid sharing signed-in state (required outside macOS). Sign in with `nexusctl browser login`. See [browser profiles](docs/browser-profiles.md).

### Computer control (optional)

Run `./bin/nexus computer install-driver`, grant macOS permissions with `cua-driver permissions grant`, start it with `open -n -g -a CuaDriver --args serve`, and confirm `ready:true` in `./bin/nexus computer status`.

### Mobile device control (optional)

iPhones are controlled with the standalone `roamrunctl` over Tailscale, iOS Simulators with simctl and Maestro, and Android with ADB.

```bash
./bin/nexus mobile doctor
./bin/nexus mobile list-devices
```

The device owner pairs an iPhone with `nexusctl mobile pair --to <tailscale-device> --as <alias>`. Pairing data stays on your machine.

Browser control is enabled by default; computer and mobile control are off. Turn them on at first setup with `pnpm run setup --enable computer,mobile`, or later with `nexusctl features enable computer` and `nexusctl features enable mobile` (`disable` turns a tool off).

**Upgrading:** computer and mobile control used to be on by default. If your `config.jsonc` does not set `features.computer` or `features.mobile`, updating turns that tool off; run the matching `nexusctl features enable` command to keep it.

## Development

```bash
pnpm lint
pnpm test
pnpm build
```

Tests live in `tests/unit/`, `tests/integration/`, `tests/contracts/`, and `tests/e2e/` (real backends and clients; end-to-end tests that call an external LLM run only when explicitly enabled).

| Path | Contents |
|---|---|
| `src/backends/` | backend adapters |
| `src/context/` | shared Context and Skill publication |
| `src/server/` | server and HTTP API |
| `src/conversations/`, `src/stream/` | Thread execution, history, output |
| `src/runtime/` | tasks and schedules |
| `src/storage/` | SQLite persistence |
| `global/` | shared instructions and Skills |

See [docs/README.md](docs/README.md) for architecture and specifications, [Releases](https://github.com/harukary/nexus/releases) for release notes, [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for contributing, and [SECURITY.md](SECURITY.md) for security reporting.

## License

Source code is MIT licensed ([LICENSE](LICENSE)). Third-party components keep their own terms ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). The license does not grant rights to the product names or icon; see [TRADEMARKS.md](TRADEMARKS.md).
