#!/usr/bin/env bash
# Fresh macOS installation only. Existing installations are adopted by pairing.
set -euo pipefail

fail() { printf 'Nexus local setup: %s\n' "$*" >&2; exit 1; }
[[ "$(uname -s)" == Darwin ]] || fail "macOS is required."
[[ "${1:-}" == "--check" || "${1:-}" == "--yes" || $# == 0 ]] || fail "Usage: bash desktop-local-install.sh [--check|--yes]"
[[ $# -le 1 ]] || fail "Unexpected arguments."
[[ -n "${HOME:-}" ]] || fail "HOME is required."

home="$HOME/.nexus"
repo="$HOME/Library/Application Support/Nexus Daemon/source"
script_dir="$(cd "$(dirname "$0")" && pwd -P)"
[[ -f "$script_dir/runtime-package.mjs" ]] || fail "Bundled installer is missing."
export PATH="${PATH:-}:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# Do not migrate, replace or start another installation. A custom installation
# should be connected using its existing CLI instead.
[[ -z "${NEXUS_HOME:-}" && -z "${NEXUS_CONTEXT_HOME:-}" ]] || fail "Custom Nexus environment detected. Connect the existing CLI."
for entry in "$home" "$repo" "$HOME/workspace/nexus" "$HOME/.local/bin/nexus" "$HOME/.local/bin/nexusctl" "$HOME/Library/LaunchAgents/com.nexus.gateway.plist"; do
  [[ ! -e "$entry" && ! -L "$entry" ]] || fail "Existing Nexus files or service detected. Connect the existing installation."
done
if command -v nexusctl >/dev/null 2>&1 || command -v nexus >/dev/null 2>&1 || launchctl print "gui/$(id -u)/com.nexus.gateway" >/dev/null 2>&1; then
  fail "Existing Nexus CLI or service detected."
fi
if lsof -nP -iTCP:18889 -sTCP:LISTEN >/dev/null 2>&1; then
  fail "The default Nexus port is already in use."
fi
for dependency in node pnpm; do
  command -v "$dependency" >/dev/null 2>&1 || fail "Install $dependency first."
done
# The published Host package runs only on the Node.js major version it was built with.
required="$(node "$script_dir/runtime-package.mjs" required-node)" || fail "Could not read the required Node.js version from the latest release."
[[ "$(node -p 'process.versions.node.split(".")[0]')" == "$required" ]] || fail "Node.js $required is required."
[[ "$(pnpm --version)" =~ ^([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 10 )) || fail "pnpm >=10 is required."
found=false
for backend in codex claude agy opencode; do
  if command -v "$backend" >/dev/null 2>&1; then found=true; break; fi
done
[[ "$found" == true ]] || fail "Install at least one supported backend CLI first."
if [[ "${1:-}" == "--check" ]]; then
  printf 'Ready for fresh installation.\n'
  exit 0
fi
# --yes is used by Nexus Desktop after its own confirmation dialog.
if [[ "${1:-}" != "--yes" ]]; then
  printf 'Install the latest published Nexus Host into %s, then start its per-user launchd service? [y/N] ' "$home"
  IFS= read -r answer
  [[ "$answer" == y || "$answer" == Y ]] || exit 0
fi
# The official installer remains the only implementation of setup and startup.
# Do not inherit an unrelated auth token, remote, ref or custom service label.
exec env -u GATEWAY_AUTH_TOKEN -u NEXUS_REPO_URL -u NEXUS_REF -u LAUNCHD_LABEL \
  node "$script_dir/runtime-package.mjs" install "$home" \
  --start true --link-local-bin false --link-common-bin false --write-shellrc false
