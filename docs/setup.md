# Setup

The shortest path is in the [README](../README.md): install Nexus Desktop, use **Set up this Mac**, log in from Providers, and pair your phone. This page covers the other ways to install, and what can also be done from the command line.

## Requirements

- Node.js 22.13 or later, and pnpm 10 or later. A release package also accepts npm when pnpm is not installed.
- Git, to install from source
- macOS on Apple Silicon for release packages; macOS for the resident (launchd) service; macOS or Linux to run from source in the foreground
- GitHub CLI (`gh`), to verify a release installer

No agent CLI is needed to install the Host. One of Codex, Claude Code, Antigravity or OpenCode is needed to run work. Initial configuration enables the first one found in the order Claude Code, Codex, OpenCode, Antigravity, and Claude Code when none is found.

## Install from Terminal

### Release package (macOS, Apple Silicon)

Download the installer (`runtime-package.mjs`) from a [release](https://github.com/harukary/nexus/releases/latest) and run it. It downloads the latest stable Host and installs its dependencies from the npm registry, under their own licenses.

```bash
gh release download vX.Y.Z -R harukary/nexus -p runtime-package.mjs
gh release verify-asset vX.Y.Z runtime-package.mjs -R harukary/nexus
node runtime-package.mjs install "$HOME/.nexus" --start true
```

The first two commands fetch the installer of a chosen release and verify its signed attestation; replace `vX.Y.Z` with that release.

A release installation can be updated from the Desktop and Mobile clients after you run `nexusctl config set server.allowRemoteUpdate true` on the Host machine and restart. It is off by default.

### From source, as a service (macOS)

```bash
git clone https://github.com/harukary/nexus.git ~/workspace/nexus
cd ~/workspace/nexus
bash scripts/install.sh --start true
```

The installer creates the configuration, a runtime release separate from your checkout, Context, and CLI links, then starts the launchd service. Remote updates are disabled for this method. Stop an existing resident service before updating or moving it locally.

### From source, in the foreground

```bash
git clone https://github.com/harukary/nexus.git
cd nexus
pnpm install --frozen-lockfile
pnpm run setup
pnpm build
pnpm dev
```

`pnpm run setup` creates `~/.nexus/.env`, `~/.nexus/.env.secret`, and `~/.nexus/config.jsonc` on first run. Secrets stay in `.env.secret`; existing settings are not overwritten and secrets are not printed. Set `NEXUS_HOME` to use another location.

## Connect a client

Check a service installation with `nexusctl status`. Without the CLI links (Set up this Mac does not add them), use `~/.nexus/bin/nexusctl`; in a source checkout, `./bin/nexusctl`.

- **Desktop**: install with `brew install --cask harukary/tap/nexus`, download it from [Releases](https://github.com/harukary/nexus/releases/latest), or build from `apps/desktop/` (see [Nexus Desktop](../apps/desktop/README.md)). In Settings → Hosts, connect the local Nexus CLI, or paste the payload from `nexusctl pair --json true` run on another host.
- **Mobile**: install from the [App Store](https://apps.apple.com/app/id6842094244) or [Google Play](https://play.google.com/store/apps/details?id=com.harukary.nexus), or build from `apps/mobile/` (Expo / React Native). Put the host and the phone on the same Tailscale tailnet, run `nexusctl pair` on the host, and scan the QR code.

Register a directory as a Project from the app, or with `nexusctl project add .`.

## Backends and authentication

Use **Providers** in Desktop or Mobile to install or enable a CLI and to log in. The login runs on the host with the authentication directory dedicated to Nexus, so your personal CLI setup is untouched. For Codex and Claude Code you open the login page on the device in your hand; a running Host does not mean a backend is authenticated.

Install or enable takes effect after the Host restarts.

### Command line

The same can be done on the host:

```bash
nexusctl backends status
nexusctl backends install --backend claude --apply
nexusctl backends enable --backend claude --apply
nexusctl config set backends.default claude
```

To sign in with a CLI's own command, point it at the Nexus directory:

- Codex: `CODEX_HOME="$HOME/.nexus/.codex" codex login`
- Claude Code: `CLAUDE_CONFIG_DIR="$HOME/.nexus/.claude" claude auth login`
- OpenCode (`@opencode/cli` v2): `OPENCODE_CONFIG="$HOME/.nexus/.config/opencode/opencode.jsonc" opencode auth login`

Installing a CLI does not change the default backend. Set the default Codex or Claude model in the app (provider details, "Default model") or with `backends.<name>.model`; a per-Thread choice takes precedence. CLI updates are delegated to each CLI's own update command.

### Antigravity

Antigravity is disabled by default. Review its ACP permissions (`nexusctl backends permissions --backend antigravity`), run `nexusctl config set backends.antigravity.enabled true`, then authenticate on the host with `agy acp --gemini-dir "$HOME/.nexus/.gemini" --login`. Its browser login completes on the host, not on a phone. MCP servers can be declared in `${NEXUS_CONTEXT_HOME}/user/config/antigravity/mcp_config.json`. Its terminal sandbox does not isolate file operations of every tool. See the [backend harness contract](backend-harness-contract.md).
