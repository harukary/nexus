#!/usr/bin/env bash
set -euo pipefail

HOME_DIR="${1:-}"
if [[ -z "$HOME_DIR" ]]; then
  echo "Usage: run-gateway-launchd.sh <nexus-home> [repo-dir] [launchd-label]" >&2
  exit 2
fi

HOME_DIR="${HOME_DIR%/}"
REPO_DIR="${2:-${NEXUS_REPO_DIR:-}}"
export LAUNCHD_LABEL="${3:-${LAUNCHD_LABEL:-com.nexus.gateway}}"

USER_HOME="${HOME:-/Users/$(whoami)}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"

# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib/launchd-common.sh"

# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib/bitwarden-secrets.sh"

launchd_select_installation_env "$HOME_DIR"
launchd_init_runtime_env "$HOME_DIR"
nvm_root="$(launchd_resolve_nvm_root)"
launchd_prepend_nvm_bin "$nvm_root" >/dev/null 2>&1 || true

if ! launchd_resolve_node_bin "$nvm_root" >/dev/null; then
  echo "run-gateway-launchd: node executable not found" >&2
  echo "PATH=$PATH" >&2
  exit 127
fi

bitwarden_load_runtime_env_files "$HOME_DIR"

# Resolve every backend once for this daemon lifetime. This keeps launchd from
# selecting a different global CLI than the interactive shell happens to use.
launchd_export_optional_tool_command CODEX_COMMAND codex "$nvm_root"
launchd_export_optional_tool_command OPENCODE_COMMAND opencode "$nvm_root"
launchd_export_optional_tool_command CLAUDE_COMMAND claude "$nvm_root"

GATEWAY_PORT="${GATEWAY_PORT:-18889}"

if ! REPO_DIR="$(launchd_resolve_repo_dir "$HOME_DIR" "$REPO_DIR")"; then
  echo "run-gateway-launchd: repo directory is not configured" >&2
  exit 2
fi

# Do not mix a launcher from one generation with a newly selected checkout.
if [[ "$REPO_DIR" != "$(cd "$SCRIPT_DIR/.." && pwd -P)" ]]; then
  echo "run-gateway-launchd: release changed during startup" >&2
  exit 2
fi

if [[ "${NEXUS_EXPECT_FRESH_START:-0}" != "1" && "${NEXUS_EXPECT_FRESH_START:-false}" != "true" ]] && command -v curl >/dev/null 2>&1; then
  if curl -sS --max-time 1 "http://127.0.0.1:${GATEWAY_PORT}/health" 2>/dev/null | grep -q '"ok":true'; then
    # Already running and healthy; avoid duplicate bind in race/overlap conditions.
    exit 0
  fi
fi

exec bash "${REPO_DIR}/scripts/run-supervised-server.sh" "${REPO_DIR}" --launchd-supervised
