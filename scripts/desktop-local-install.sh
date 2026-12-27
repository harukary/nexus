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
command -v node >/dev/null 2>&1 || fail "Install Node.js first."
if ! (command -v pnpm >/dev/null 2>&1 && [[ "$(pnpm --version)" =~ ^([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 10 ))); then
  command -v npm >/dev/null 2>&1 || fail "Install pnpm >=10 or npm first."
fi
# Accept the manifest's minimum Node.js version when published, otherwise match its exact major version.
requirement="$(node "$script_dir/runtime-package.mjs" required-node-requirement)" || fail "Could not read the required Node.js version from the latest release."
if [[ "$requirement" == min:* ]]; then
  min_node="${requirement#min:}"
  node -e 'const parse=v=>v.replace(/^v/,"").split(".").slice(0,3).map(Number);const a=parse(process.argv[1]),b=parse(process.argv[2]);for(let i=0;i<3;i++){if(a[i]!==b[i])process.exit(a[i]>b[i]?0:1);}process.exit(0);' "$(node -v)" "$min_node" || fail "Node.js $min_node or later is required."
else
  required="${requirement#exact:}"
  [[ "$(node -p 'process.versions.node.split(".")[0]')" == "$required" ]] || fail "Node.js $required is required."
fi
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
